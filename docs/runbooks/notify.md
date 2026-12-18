# Runbook: `notify`

## Purpose

DynamoDB-stream consumer on `RunningSpend` (separate event source mapping from enforcement) that sends SES emails to the Cognito user mapped to a breached IAM principal at the 50%/80%/100% spend thresholds and on enforcement-just-fired events. Threshold cadence is tracked on the spend row via `lastNotifiedThreshold` (atomic CAS) so retries don't re-send. Admins-group users with `custom:notify_admin_watch=true` receive a fan-out copy of every enforcement event. Deployed alongside enforcement in `<stage>-bbg-notify`.

Recipient resolution (three channels):

- **User-self.** The Cognito user whose `custom:iam_principal` matches the breached principal. adds a secondary email index so an SSO/identity-lens row (`principal#sso-user#<email>`) resolves to that person by their SSO email even though they have no `custom:iam_principal` ARN mapping; those lens rows drive only the user-self channel (the admin-watch copy is suppressed for lens rows since the primary role row already sent it).
- **Admin-watch.** Enforcement-only fan-out to Admins-group users with `custom:notify_admin_watch=true`.
- **Ops-fallback.** When `bbg:notifyOpsFallbackAddress` is configured, a principal that maps to NO Cognito human (an IAM role, or an IAM user with no operator account) still generates both its threshold and enforcement emails — routed to the ops mailbox instead of being silent. Skipped for identity-lens rows and when the ops address was already emailed via another channel. Unset ⇒ legacy behavior (unmapped principals surface only via admin-watch on enforcement).

## Symptoms

- Users report not receiving 50%/80%/100% threshold emails despite breaching budgets — or the inverse, getting duplicate emails for the same threshold.
- Lambda logs `NOTIFY_SENDER_ADDRESS not set; skipping email` — sender address operator-config is missing or empty.
- Lambda logs `no Cognito user matches principal; user-self email skipped` (`NotifyUnmappedPrincipal` metric) — the IAM principal that breached doesn't have a Cognito user with `custom:iam_principal=<that ARN>`.
- SES `MessageRejected` errors in the logs (sender not verified, recipient on suppression list, account in sandbox mode).
- Admin-watch fan-out is silent — no admins receive enforcement copies despite enforcement firing.
- Stream iterator age climbs on the notify event source mapping but enforcement runs cleanly (the two share the table but have independent mappings).
- CloudWatch alarm `<stage>-bbg-notify-dlq-not-empty` firing: a batch was skipped after its retries. See [Notify DLQ not empty](#notify-dlq-not-empty).

## Likely causes (in order)

1. **`NOTIFY_SENDER_ADDRESS` env var empty.** Sourced from `bbg:notifySenderAddress` operator-config; if the operator hasn't set it (or set it to an unverified SES identity), every send-attempt logs and exits cleanly without sending.
2. **SES sender identity not verified in deploy region.** The SES role policy is wide (`ses:SendEmail` on `*`), but SES itself rejects sends from unverified senders.
3. **SES sandbox mode.** Fresh accounts can only send to verified recipients. All sends to unverified addresses fail with `MessageRejected`.
4. **No Cognito user maps to the breached principal.** Self-channel emails are skipped (logged + `NotifyUnmappedPrincipal` metric). Common when a service role or unmapped IAM user invokes Bedrock. **Mitigation:** set `bbg:notifyOpsFallbackAddress` so these still reach an ops mailbox (`NotifyOpsFallback` metric); without it they surface only via admin-watch on enforcement, and never on threshold-only crossings.
5. **User opted out of the relevant threshold.** Cognito custom attrs `custom:notify_50pct`, `custom:notify_80pct`, `custom:notify_100pct`, `custom:notify_enforcement` (default opt-in: missing → enabled) and `custom:notify_admin_watch` (default opt-out: missing → disabled). Logged as `user opted out of threshold email` / `user opted out of enforcement emails`.
6. **Cache stale.** In-memory cache (5-min TTL) per warm execution context. If a user updates `custom:iam_principal` and a Lambda container is still warm, the old mapping persists for up to 5 minutes.
7. **Event source mapping disabled** (same recovery as ledger-writer). Notify and enforcement are independent mappings, so a notify-only outage doesn't affect enforcement.
8. **Cognito `ListUsers` paginated past throttle.** Pools with thousands of users hit `ListUsers` rate limits during cache rebuild. The function uses `Limit: 60` per page, so a 5000-user pool needs ~84 calls per refresh.
9. **`Admins` group doesn't exist.** Fresh deploy hasn't created the group yet. Code handles `ResourceNotFoundException` by treating as no admins; admin-watch fan-out goes silent.

## Investigation

```bash
# Recent notify activity.
aws logs tail /aws/lambda/dev-bbg-notify --since 1h --region us-west-2

# Notify-specific metrics.
for m in NotifyEmailsSent NotifyThreshold NotifyEnforcement NotifyAdminWatch \
         NotifyOptedOut NotifyUnmappedPrincipal NotifyOpsFallback; do
  echo "=== $m ==="
  aws cloudwatch get-metric-statistics --namespace bbg --metric-name $m \
    --start-time "$(date -u -v-1d +%Y-%m-%dT%H:%M:%S)" \
    --end-time "$(date -u +%Y-%m-%dT%H:%M:%S)" \
    --period 3600 --statistics Sum --region us-west-2 \
    --query 'Datapoints[].[Timestamp,Sum]' --output table
done

# Sender address + verification.
SENDER=$(aws lambda get-function-configuration \
  --function-name dev-bbg-notify --region us-west-2 \
  --query 'Environment.Variables.NOTIFY_SENDER_ADDRESS' --output text)
echo "Sender: $SENDER"
aws sesv2 get-email-identity --email-identity "$SENDER" --region us-west-2 \
  --query '{Verified:VerifiedForSendingStatus, Status:VerificationStatus}'

# SES sandbox state.
aws sesv2 get-account --region us-west-2 \
  --query '{Sandbox:ProductionAccessEnabled, SendingPaused:SendingEnabled}'

# Per-user prefs (replace USERNAME).
USER_POOL=$(aws lambda get-function-configuration \
  --function-name dev-bbg-notify --region us-west-2 \
  --query 'Environment.Variables.USER_POOL_ID' --output text)
aws cognito-idp admin-get-user --user-pool-id $USER_POOL --username <user> \
  --region us-west-2 \
  --query 'UserAttributes[?starts_with(Name,`custom:notify`) || Name==`custom:iam_principal`]'

# How many admin-watch subscribers?
aws cognito-idp list-users-in-group --user-pool-id $USER_POOL --group-name Admins \
  --region us-west-2 --query 'Users[].Attributes[?Name==`email` || Name==`custom:notify_admin_watch`]'

# Inspect the spend row's threshold tracking.
aws dynamodb get-item --table-name dev-bbg-running-spend --region us-west-2 \
  --key '{"principal":{"S":"principal#arn:aws:iam::123:role/foo"},"sk":{"S":"2026-05#model#anthropic.claude-sonnet-4-6"}}'
# Look at lastNotifiedThreshold / enforcementPolicyArn.
```

## Remediation

### Cause 1 — `NOTIFY_SENDER_ADDRESS` empty

Set the operator-config and redeploy `EnforcementStack` (the env var is captured at synth):

```bash
# Update operator-config (it's a JSON SSM parameter).
aws ssm put-parameter --name /bbg/operator-config --type String --overwrite \
  --value "$(aws ssm get-parameter --name /bbg/operator-config \
              --query 'Parameter.Value' --output text \
            | jq '. + {"bbg:notifySenderAddress": "alerts@bbg.example.com"}')"

# Redeploy the stack (the Lambda env var only updates on stack deploy).
BBG_LOCAL=1 npx cdk deploy 'DevAppStage/Enforcement-us-west-2'
```

### Cause 2 — Sender not verified

```bash
aws sesv2 create-email-identity --email-identity alerts@bbg.example.com --region us-west-2
# Either reply to the verification email (mailbox-style identity) or set up
# the DKIM CNAMEs from get-email-identity output (domain-style identity).
```

### Cause 3 — SES sandbox

Request production access from the SES console or:

```bash
aws sesv2 put-account-details --region us-west-2 \
  --mail-type TRANSACTIONAL \
  --website-url https://your-app.example.com \
  --use-case-description "BBG transactional alerts to internal Bedrock users" \
  --production-access-enabled
```

Approval is manual and takes ~24h. Until then, verify recipient identities individually.

### Cause 4 — Unmapped IAM principal

Map the user via the admin Users page (`/admin/users/{username}` PUT with `iamPrincipal: "arn:..."`), or via API:

```bash
curl -X PUT https://<api-url>/admin/users/<username> \
  -H "Authorization: Bearer $JWT" \
  -d '{"iamPrincipal": "arn:aws:iam::123:role/foo"}'
```

The cache refreshes within 5 minutes.

### Cause 5 — User opted out

Confirm intent. If the user wants the email back, toggle on via the My Profile page in the SPA, or admin-set:

```bash
curl -X PUT https://<api-url>/admin/users/<username> \
  -H "Authorization: Bearer $JWT" \
  -d '{"notify50pct": true, "notify80pct": true, "notify100pct": true, "notifyEnforcement": true}'
```

Note: the api/users handler stores these as Cognito custom attrs (`custom:notify_50pct`, etc.) as `'true'`/`'false'` strings.

### Cause 6 — Stale cache

The cache rebuilds every 5 minutes. To force a refresh now, bump the function's environment to invalidate the warm container:

```bash
aws lambda update-function-configuration \
  --function-name dev-bbg-notify --region us-west-2 \
  --environment "Variables={...existing...,CACHE_BUMP=$(date +%s)}"
```

(Or just wait 5 minutes — much simpler.)

### Cause 7 — Mapping disabled

```bash
UUID=$(aws lambda list-event-source-mappings \
  --function-name dev-bbg-notify --region us-west-2 \
  --query 'EventSourceMappings[0].UUID' --output text)
aws lambda update-event-source-mapping --uuid $UUID --enabled --region us-west-2
```

### Cause 8 — `ListUsers` throttled

Throttle errors propagate (the cache rebuild has no retry layer). If the pool is large, increase `Limit` from 60 to 200 in `refreshPrincipalEmailMap` (Cognito's documented max). Long-term, replace the in-memory cache with a dedicated DDB GSI on `custom:iam_principal` populated by the `api/users` handler — the comment block at the top of `lambda/src/notify/index.ts` flags this as the upgrade path.

### Cause 9 — Admins group missing

```bash
aws cognito-idp create-group --user-pool-id $USER_POOL --group-name Admins \
  --description "BBG admin users" --region us-west-2
aws cognito-idp admin-add-user-to-group --user-pool-id $USER_POOL \
  --username <admin-user> --group-name Admins --region us-west-2
```

## Idempotency / safety notes

- **`lastNotifiedThreshold` CAS protects against re-sending.** After it looks up the recipient and before it sends a threshold email, the handler claims the threshold with `ConditionExpression: 'attribute_not_exists(lastNotifiedThreshold) OR lastNotifiedThreshold < :t'`. A record whose claim fails (`ConditionalCheckFailedException`) sends nothing, so stream retries, replays and several records carrying the same older image send the email once. If handling the record fails after the claim (the send, or anything else), the handler gives the claim back: it sets `lastNotifiedThreshold` to the value the claim replaced, conditional on it still being the claimed threshold, so the row's next spend update tries again. An email SES rejects for good (`MessageRejected` and similar) keeps its claim and is not retried. If the release fails, the handler logs `could not release the threshold claim after a failure` and that threshold's email is not retried. A Lambda timeout or crash between the claim and the send also loses that threshold's email.
- **Rate alert email for alert budgets.** When an `action: alert` budget's `rpm` or `tpm` limit is reached, enforcement attaches no deny and writes `rateAlertReason` and `rateAlertMetric` on the spend row, once per row (rows are per period). notify then claims `rateAlertNotified` on the row and sends one email: "Bedrock rate limit reached (alert only)" (or "token rate" for `tpm`), with the measured value, the limit and the window. It goes to the mapped user if their threshold floor is 100 or lower (a user who turned off all budget-warning emails gets none), or to the ops-fallback mailbox for a principal with no mapped user (not for identity-lens rows). Admin-watch gets no copy. A row with a deny on it (in the record's image, or on the live row the claim returns) takes the claim and sends no alert, so the alert is dropped for that row and period rather than sent after the deny is released; the "access blocked" email covers it. A send a retry can fix gives the claim back, so the row's next metered write tries again; a failure here is logged (`rate alert email failed`), counted in `NotifyError`, and does not fail the invocation. An address SES rejects for good keeps its claim. The sent email counts in `NotifyThreshold` (user) or `NotifyOpsFallback` (ops). The marker is per spend row, so a wildcard alert budget sends one email per model or profile it covers. The email is lost for good when the Lambda times out or crashes between the claim and the send, when giving the claim back fails (`could not release the rate alert claim after a failure`), or when the row's marker write fails and no later write of that row breaches the rate again.
- **notify skips its own writes.** A stream record that changes nothing but `lastNotifiedThreshold`, `rateAlertNotified`, `enforcementNotifiedTo` or `enforcementNotifiedSeq` is notify's own write (a claim, its release, an enforcement-email record) and is skipped, so a released claim is retried by the next metered write, not by its own stream record.
- **Which budget a row is reported against.** The handler reads the exact-target budget and its `<dimension>#*` wildcard. It uses the exact one when it is enabled with `limitUsd > 0`, else the wildcard when it is. When both have a dollar limit and the wildcard is the one that fired the deny, the email still cites the exact budget's limit. A rate-only budget (`limitUsd` 0) has no dollar thresholds; for an rpm or tpm deny it is used too, so that deny is announced.
- **Disabled budgets.** A disabled budget is skipped. Disabling the exact budget stops its emails on the next stream event; an enabled `<dimension>#*` wildcard with a dollar limit then takes over, the same as in enforcement.
- **No threshold warning on a denied row.** A record whose old and new images both carry `enforcementPolicyArn` is skipped before any budget read, so it sends no threshold email, because the "access blocked" email already went out (an rpm or tpm deny can stamp a row below the warn thresholds).
- **No enforcement email at the period end.** A stamp whose period had ended, or ended within the enforcement Lambda's timeout (`ENFORCEMENT_TIMEOUT_SECONDS`, 30 s, plus 1 s for the stream timestamp's rounding) of the stamp, is not announced and logs `deny stamped at the period end; not announcing it`: enforcement takes such a stamp back without attaching, or the rollover releases it. The 30 seconds are counted from the stream record's creation time, not from when notify reads it. If an enforcement invocation times out after its stamp and its retry then finds the period closed, that retry leaves the stamp unattached for the rollover, and notify has already announced it.
- **Enforcement-just-fired emails are de-duped per stamp record and recipient.** Detection is based on `prevEnforcementPolicyArn` not present + `enforcementPolicyArn` present in the new image. After each enforcement copy goes out, the handler adds `<stream SequenceNumber>|<recipient hash>` (the first 16 hex characters of the SHA-256 of the lowercased address, so no address is stored) to the row's `enforcementNotifiedTo` set; once all have gone, it writes the sequence number as `enforcementNotifiedSeq`. Both writes are conditional on `enforcementPolicyArn` still being the stamped ARN. A retried or bisected batch re-delivers that record with the same sequence number: the handler reads the row consistently first, sends nothing if `enforcementNotifiedSeq` is this record's or a later one (a release and re-stamp in one batch), and otherwise sends only to the recipients not yet reached. The same read runs on the first delivery: a stamp whose deny is no longer on the row (released by an admin, the rollover or enforcement before notify got to it) is not announced to anyone, admin watchers included. A later enforcement of the same row is a new stamp record with a new sequence number, so it is emailed as usual. Once all copies have gone, this stamp's entries are removed (`DELETE`) in the same write that sets `enforcementNotifiedSeq`; another stamp's entries on the row (a release and re-stamp in one batch) stay. A crash or a failed record write between a send and its record can still produce one duplicate for that recipient; we accept that because a duplicate is preferable to a missed one. An entry that is not a recipient hash is ignored, so that recipient is sent one copy. The sequence-number compare assumes one stream: if the `RunningSpend` stream is ever disabled and re-enabled, remove `enforcementNotifiedSeq` from the current period's rows, or a new stamp on a row that holds a higher number from the old stream is not announced.
- **Send-to-self dedupe.** Within a single event, the function tracks `sentTo` (lowercased emails) to avoid an admin-watch user who is also the offending-principal user from receiving both copies.
- **Don't email admin-watch on threshold crossings.** Threshold emails go to the user only — admin-watch is enforcement-only by design (threshold pings would be noise at org scale). The check is `if (enforcementJustFired && !row.identityLens) { ... admin fan-out ... }` (the `!row.identityLens` guard is an earlier change: lens rows would double-send the admin copy the primary role row already sent). **Exception:** the ops-fallback channel DOES send on threshold crossings, but only for a single configured mailbox and only for principals with no mapped human — it's a targeted backstop, not an org-scale fan-out.
- **The Lambda logs the unhandled exception via `logger.error('notify failed', ...)`, emits `NotifyError`, and continues to the next record.** A single bad row doesn't poison the batch. **Exception:** when handling a stamp record fails (an enforcement email that failed for a reason a retry can fix, such as throttling or a server error, or a Cognito or DynamoDB error), the handler still handles the rest of the batch, then fails the invocation so the stream mapping retries the batch (`retryAttempts: 3`, with `bisectBatchOnError` splitting it). The redelivery skips the recipients already reached; the other records are idempotent through the threshold claim and the per-stamp markers. An enforcement email SES rejects for good (`MessageRejected`, `MailFromDomainNotVerifiedException`, `ConfigurationSetDoesNotExistException`) is logged as `enforcement email rejected by SES; not retrying`, counted in `NotifyError`, and not retried. A batch that still fails after its stream retries (an enforcement email that keeps failing with a retryable error, or the 30 s timeout, where no `NotifyError` is flushed) lands on `<stage>-bbg-notify-dlq` and fires the `<stage>-bbg-notify-dlq-not-empty` alarm.

## Notify DLQ not empty

The `<stage>-bbg-notify-dlq-not-empty` alarm fires when the notify stream mapping skipped a `RunningSpend` batch after its retries. Each message is a failure record, not the spend rows: it names the stream shard and the sequence-number range that was skipped. Some emails for those records were not sent: the enforcement copies that kept failing, or, after a timeout, any record the last attempt did not reach.

```bash
# Read the failure records (does not delete them).
QURL=$(aws sqs get-queue-url --queue-name dev-bbg-notify-dlq --region us-west-2 --query QueueUrl --output text)
aws sqs receive-message --queue-url "$QURL" --max-number-of-messages 10 \
  --visibility-timeout 0 --region us-west-2

# Why the batch failed: notify errors and timeouts around the record's time.
aws logs tail /aws/lambda/dev-bbg-notify --since 2h --region us-west-2 \
  --filter-pattern '?"notify failed" ?"Task timed out"'
```

Fix the cause (SES throttling or sending limits, Cognito throttling; see the causes above). The DynamoDB stream keeps records for 24 hours, so the skipped records cannot be replayed into notify after that. To find denies whose enforcement emails did not all go out, list the stamped rows with no `enforcementNotifiedSeq`, then send the missing notices by hand:

```bash
aws dynamodb scan --table-name dev-bbg-running-spend --region us-west-2 \
  --filter-expression 'attribute_exists(enforcementPolicyArn) AND attribute_not_exists(enforcementNotifiedSeq)' \
  --projection-expression 'principal,sk,enforcementPolicyArn,lastUpdated'
```

The list also holds stamps notify did not announce on purpose: rows stamped before this release, stamps at the period end, stamps with no matching enabled budget (deleted or disabled), and stamps whose deny was released before notify handled them. Compare with the time on the failure record. A stamp whose copy SES rejected for good still gets `enforcementNotifiedSeq`, so it is not in the list; find those in the logs (`enforcement email rejected by SES; not retrying`). Messages stay on the queue for 14 days; delete them once handled.

## Related runbooks

- [`pricing-refresher.md`](pricing-refresher.md) — sibling daily; not directly related but shares operator-config patterns.
- See `infra/lib/enforcement-stack.ts` for the deploy-time wiring (notify shares the stack with enforcement and period-rollover).
- See `lambda/src/api/users/index.ts` for the management surface that sets the `custom:notify_*` attrs.
