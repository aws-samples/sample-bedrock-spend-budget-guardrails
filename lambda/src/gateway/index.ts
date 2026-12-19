import {
  BedrockAgentRuntimeClient,
  InvokeAgentCommand,
} from '@aws-sdk/client-bedrock-agent-runtime';
import {
  BedrockRuntimeClient,
  ConverseCommand,
  InvokeModelCommand,
} from '@aws-sdk/client-bedrock-runtime';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { json, parseBody } from '../shared/api.js';
import { logger } from '../shared/powertools.js';

const INVOKE_ROLE_ARN = process.env.INVOKE_ROLE_ARN!;
const sts = new STSClient({});

interface InvokeRequest {
  modelId?: string;
  prompt?: string;
  agentId?: string;
  agentAliasId?: string;
  sessionId?: string;
}

type Claims = Record<string, unknown>;

interface Caller {
  sub: string;
  email: string;
  team: string;
}

/**
 * The caller the gateway acts for, or the reason it refuses the call.
 *
 * SECURITY: a per-user deny is keyed on the SourceIdentity and session tags
 * set below, so the caller must not be able to choose them. Only an ID token
 * carries the email (an access token has none, and would otherwise land on
 * defaults the deny does not match); the team comes from `bbg:team`, which
 * the trigger adds to every ID token, since a scope-limited one leaves out
 * custom:team. Only a verified
 * email is the user's: the app client cannot write `email`, and the users API
 * keeps an admin-set email verified. Anything else is refused; there is no
 * fallback to `sub`, so a spend deny fails closed. API Gateway's JWT authorizer
 * has already checked the signature, the issuer (this user pool) and the
 * audience (this app client); see infra/lib/gateway-stack.ts.
 * email_verified arrives as the string 'true' (see callerActivityKeys in
 * shared/api.ts); the boolean is accepted too.
 */
const callerFrom = (claims: Claims): Caller | { refuse: string } => {
  if (claims.token_use !== 'id') {
    return { refuse: 'Call the gateway with your ID token, not an access token.' };
  }
  const { sub, email } = claims;
  const verified = claims.email_verified === true || claims.email_verified === 'true';
  if (typeof sub !== 'string' || !sub || typeof email !== 'string' || !email || !verified) {
    return { refuse: 'Your email is not verified. Ask an administrator to confirm it.' };
  }
  // From the pre-token-generation trigger, on every ID token whatever its
  // scopes; custom:team itself is missing from a scope-limited ID token.
  const team = claims['bbg:team'];
  if (typeof team !== 'string' || !team) {
    return { refuse: 'Your sign-in token is missing your team. Sign in again.' };
  }
  return { sub, email, team };
};

const assumedClients = async (caller: Caller) => {
  const tags = [
    { Key: 'principal', Value: caller.sub },
    { Key: 'email', Value: caller.email },
    { Key: 'team', Value: caller.team },
  ];
  const r = await sts.send(
    new AssumeRoleCommand({
      RoleArn: INVOKE_ROLE_ARN,
      RoleSessionName: `bbg-${caller.sub.slice(0, 32)}`,
      DurationSeconds: 900,
      Tags: tags,
      TransitiveTagKeys: tags.map((t) => t.Key),
      SourceIdentity: caller.email,
    }),
  );
  if (!r.Credentials) throw new Error('AssumeRole returned no credentials');
  const creds = {
    accessKeyId: r.Credentials.AccessKeyId!,
    secretAccessKey: r.Credentials.SecretAccessKey!,
    sessionToken: r.Credentials.SessionToken!,
  };
  return {
    bedrock: new BedrockRuntimeClient({ credentials: creds }),
    agent: new BedrockAgentRuntimeClient({ credentials: creds }),
  };
};

export const handler = async (
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
): Promise<APIGatewayProxyResultV2> => {
  const caller = callerFrom(event.requestContext.authorizer.jwt.claims as Claims);
  if ('refuse' in caller) return json(403, { error: caller.refuse });
  const body = parseBody<InvokeRequest>(event);
  if (!body) return json(400, { error: 'Invalid body' });

  const { bedrock, agent } = await assumedClients(caller);
  const route = event.routeKey;

  try {
    if (route === 'POST /gateway/invoke') {
      if (!body.modelId || !body.prompt) {
        return json(400, { error: 'modelId and prompt required' });
      }
      // Prefer Converse for portability.
      const r = await bedrock.send(
        new ConverseCommand({
          modelId: body.modelId,
          messages: [{ role: 'user', content: [{ text: body.prompt }] }],
          inferenceConfig: { maxTokens: 256, temperature: 0.2 },
        }),
      );
      return json(200, {
        response: r.output?.message?.content?.[0]?.text ?? null,
        usage: r.usage,
      });
    }

    if (route === 'POST /gateway/agents/{agentId}') {
      const agentId = event.pathParameters?.agentId;
      if (!agentId || !body.agentAliasId || !body.sessionId || !body.prompt) {
        return json(400, { error: 'agentId, agentAliasId, sessionId, prompt required' });
      }
      const r = await agent.send(
        new InvokeAgentCommand({
          agentId,
          agentAliasId: body.agentAliasId,
          sessionId: body.sessionId,
          inputText: body.prompt,
        }),
      );

      // Consume the streaming completion. Bedrock Agents emits a
      // sequence of events; the `chunk.bytes` events carry the text
      // deltas. Other event types (trace, returnControl) we just
      // record-count for the response so callers can debug.
      let assembled = '';
      let chunkCount = 0;
      const traces: unknown[] = [];
      if (r.completion) {
        for await (const ev of r.completion) {
          if (ev.chunk?.bytes) {
            assembled += new TextDecoder().decode(ev.chunk.bytes);
            chunkCount++;
          }
          if (ev.trace) traces.push(ev.trace);
          if (ev.internalServerException) {
            throw new Error(`Bedrock Agent error: ${ev.internalServerException.message ?? 'unknown'}`);
          }
          if (ev.modelNotReadyException) {
            throw new Error('Bedrock Agent model not ready (still preparing); retry in a few seconds.');
          }
        }
      }

      return json(200, {
        sessionId: r.sessionId,
        contentType: r.contentType,
        response: assembled,
        chunks: chunkCount,
        // Trace events are large; only return the count by default.
        // Pass `?trace=1` if you want to inspect them in the response.
        traceEventCount: traces.length,
        traces:
          event.queryStringParameters?.trace === '1' ? traces : undefined,
      });
    }

    return json(404, { error: `Unknown route: ${route}` });
  } catch (err) {
    logger.error('gateway invocation failed', { err: (err as Error).message });
    if (
      (err as { name?: string }).name === 'AccessDeniedException' &&
      /explicit deny/i.test((err as Error).message ?? '')
    ) {
      return json(429, { error: 'Bedrock budget exceeded — deny policy active.', detail: (err as Error).message });
    }
    return json(500, { error: 'Internal error', detail: (err as Error).message });
  }
};

// InvokeModelCommand is currently unused (Converse is preferred). Kept in
// imports for future raw-invoke flows; suppress unused warning.
void InvokeModelCommand;
