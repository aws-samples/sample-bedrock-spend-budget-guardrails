import Badge from '@cloudscape-design/components/badge';
import SpaceBetween from '@cloudscape-design/components/space-between';
import { canonicalProvider } from './providerName';

/**
 * A Bedrock model id has a `<provider>.<model>` shape and every resource
 * identifier is an ARN. A bare name with neither (e.g. `my-chatbot`) is the
 * model alias of an Amazon Bedrock gateway, never a model. Mirrors
 * `isBedrockModelId` in lambda/src/shared/gateway-aliases.ts.
 */
export const isBedrockModelId = (id: string): boolean =>
  id === '*' || id.startsWith('arn:') || id.includes('.');

/**
 * Parses a `model#<id>` or `profile#<arn>` target into a short display name.
 * `kind` is the row's grain: a `model#` row counts in model totals even when
 * its key is a gateway alias the meter could not resolve (`alias: true`),
 * because no other row holds that spend.
 */
export const parseTarget = (
  target: string,
): { display: string; kind: 'model' | 'profile' | 'unknown'; alias?: boolean } => {
  if (target === 'model#*') return { display: 'all models', kind: 'model' };
  if (target === 'profile#*') return { display: 'all inference profiles', kind: 'profile' };
  if (target.startsWith('model#')) {
    const display = target.slice('model#'.length);
    return isBedrockModelId(display) ? { display, kind: 'model' } : { display, kind: 'model', alias: true };
  }
  if (target.startsWith('profile#')) {
    const tail = target.slice('profile#'.length).split('/').slice(-1)[0];
    return { display: tail, kind: 'profile' };
  }
  return { display: target, kind: 'unknown' };
};

/**
 * Drops the regional CRIS prefix and provider segment from a Bedrock model
 * id for compact UI display.
 *   anthropic.claude-sonnet-4-6 → "Claude Sonnet 4.6"
 *   us.anthropic.claude-haiku-4-5-20251001-v1:0 → "Claude Haiku 4.5"
 */
export const friendlyModelName = (modelId: string): string => {
  // A gateway alias is a name, not a model: say so rather than title-case it.
  if (!isBedrockModelId(modelId)) return `${modelId} (gateway alias)`;
  const stripped = modelId.replace(/^(us-gov|us|eu|apac|ap|in|ca|au|jp|global)\./, '');
  const segments = stripped.split('.');
  const provider = segments[0] ?? '';
  const rest = segments.slice(1).join('.');
  const tail = rest
    .replace(/-(?:\d{8})-v\d+:\d+$/, '') // -20251001-v1:0
    .replace(/-v\d+:\d+$/, '') // -v1:0
    .split('-')
    .map((p) => (p.length <= 2 ? p : p.charAt(0).toUpperCase() + p.slice(1)))
    .join(' ');
  if (!tail) return modelId;
  // Anthropic/Amazon are the house models — drop the vendor prefix for a
  // cleaner label ("Claude Sonnet 4.6", "Nova 2 Lite"). For everyone else,
  // prefix the canonical vendor name so it reads "OpenAI Gpt Oss 120B", not
  // the ad-hoc title-cased "Openai …".
  if (provider === 'anthropic' || provider === 'amazon') return tail;
  return `${canonicalProvider(undefined, stripped)} ${tail}`;
};

/**
 * "Claude Haiku 4.5 (via my-chatbot)" when callers reached the model through
 * Bedrock gateway aliases, else the plain model name.
 */
export const modelWithAliases = (modelId: string, gatewayAliases?: string[]): string => {
  const name = friendlyModelName(modelId);
  return gatewayAliases?.length ? `${name} (via ${gatewayAliases.join(', ')})` : name;
};

export const ModelCell = ({ target, gatewayAliases }: { target: string; gatewayAliases?: string[] }) => {
  const t = parseTarget(target);
  if (t.alias) {
    // Spend metered before the meter resolved gateway aliases, or under an
    // alias no gateway in the account defines any more: the model that
    // served it was not recorded.
    return (
      <SpaceBetween size="xs" direction="horizontal">
        <Badge color="grey">gateway alias</Badge>
        <span title={`${target}: a Bedrock gateway model alias, not a model. The model that served it was not recorded.`}>
          {t.display} (model not recorded)
        </span>
      </SpaceBetween>
    );
  }
  if (t.kind === 'model') {
    return (
      <SpaceBetween size="xs" direction="horizontal">
        <Badge>model</Badge>
        <span title={target}>{modelWithAliases(t.display, gatewayAliases)}</span>
      </SpaceBetween>
    );
  }
  return (
    <SpaceBetween size="xs" direction="horizontal">
      <Badge color="green">profile</Badge>
      <span title={target}>{t.display}</span>
    </SpaceBetween>
  );
};
