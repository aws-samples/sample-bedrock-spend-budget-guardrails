# Pricing coverage and historical corrections

BBG prefers AWS Price List data. When commercial SKUs are absent, the refresher uses reviewed AWS website rates in `lambda/src/pricing-refresher/published-pricing.ts`. Each fallback carries a source URL and `verifiedAt`. Each daily refresh reads every fallback back from its source URL: the same numbers advance `verifiedAt`, a different price bills from that run (a fall below 60% of the last good price waits for a second scheduled read), and an unreadable page keeps the last good price without advancing `verifiedAt`. Operator overrides are re-checked the same way against the live Price List, or against their model's reviewed AWS page when the Price List cannot check them, and are never deleted. A multiplier the code sets by date always comes from the code. See the [PricingFallbackAge runbook](runbooks/alarms/pricing-fallback-age.md).

## Rates and usage

- OpenAI prices include the dimensions the specific model supports; unsupported explicit cache writes are not assigned a zero rate. Supported Global routing has separate rates.
- `contextTiers` selects the rate for the whole request when input plus cache-read plus cache-write tokens reaches `minInputTokens`. For current OpenAI tiers, long-context rates start at 272,001 input tokens.
- The Price List names long-context SKUs but not the boundary that turns them on. The refresher uses a long-context SKU only when `published-pricing.ts` carries a reviewed boundary for that model (a full card entry, or a boundary-only entry such as Claude Haiku 5.5 at 100,001 tokens). Otherwise it skips the SKU and logs it, so a long request bills at the short-context rate.
- Model-card service-tier multipliers can carry a published change date (GPT-6.2 Astra Ultrafast: 3x through 2027-02-28, then 6x). The daily refresh writes the multiplier in force that day.
- Explicit service-tier multipliers apply only where supported. An unsupported tier is flagged as unpriced instead of silently using Standard.
- Any missing rate for an observed dimension makes an invocation partially unpriced; known dimensions still contribute spend.
- Known single-image Stability APIs use one generation for successful synchronous invocation metadata with an output content type when counters are absent. Explicit zero counters and errors never trigger this fallback. Other records with no supported counters emit `MeterUsageMissing`; explicit failures without usage are excluded. Error records with nonzero counters still enter metering.
- Foundation-model and inference-profile ARNs are normalized before pricing lookup.
- Nova Reel's US Price List entries label the unit `video`, but their descriptions explicitly bill per second. That specific documented form is normalized to seconds; arbitrary video-count units are not converted.
- Ray v2 preserves both Standard and HD SKUs under `videoOutputPricing`. Generation settings select the resolution and requested five- or nine-second duration. For metadata-only logs, the verified 1024×1024, 24fps, 4.75-second completed output maps to a five-second HD charge. Other incomplete signatures remain unpriced. The usage counter retains the observed media duration; `videoBilling` in the ledger records the billing interpretation. This rule applies only to Ray v2.

The pricing page shows base rates and identifies rows with routing/context variants. Editing base rates preserves existing routing, context, and video variants. The base video rate alone does not describe every resolution.

## Monitoring

Application metrics use `service=bbg, stage=<stage>`. Update custom dashboards that previously queried only the service dimension.

| Metric | Meaning |
|---|---|
| `PricingGapCount` | One daily gauge, including zero, for models unresolved by API or reviewed website fallback |
| `PricingRefreshAge` | Age of the oldest live automatically refreshed row |
| `PricingFallbackAge` | Age of the oldest live website price, manual override, or reviewed catalog-tier metadata since its source last confirmed it; alarm after 30 days. Each refresh re-checks them, so the alarm means a source could not be read or confirm the price for 30 days |
| `PricingRecheckChanged`, `PricingRecheckHeld`, `PricingRecheckUnreadable` | Per refresh: reviewed prices or overrides that took a new price, that hold a fall past the guard, or whose source could not be read |
| `UnpricedInvocations` | Committed primary invocations with wholly or partially missing rates; profile/lens updates do not duplicate the count |
| `MeterUsageMissing` | Invocation metadata with no supported counters; explicit failures without usage and zero streaming-start records are excluded |
| `ReconciliationUnattributedSpend` | CUR dollars without caller identity, including models whose account-level totals reconcile |

## Historical repair

Adding a price does not reprice previously accumulated usage. Replaying the original request encounters the request-ID guard: a `MeterDedup` marker per spend row and request, kept for 35 days. Do not delete those markers.

The ledger preserves usage/cost maps, request IDs, routing, service tiers, discounts, effective timestamps, and the unpriced count of each delta, which identifies the requests to reprice. Spend rows no longer carry `processedRequestIds` or `unpricedRequestIds` sets; the meter removes them when it next writes a row. A correction's `alreadyProcessed` check reads that legacy set, so it passes only on rows the meter has not written since (closed periods) and fails closed otherwise.

For historical data, prepare a reviewed JSON plan using the `SpendCorrection` schema and `correctionIdFor()` in `lambda/src/shared/spend-corrections.ts`. The plan specifies the account, region, stage, discovered ledger bucket, pricing basis, and corrections.

1. Establish the original missing amount from invocation metadata and ledger evidence. Do not infer that a model was free because its CUR rows are absent.
2. Include matching profile and identity-lens accumulators in the same correction, but include only primary model dollars in the ledger.
3. For existing usage, change dollars and outstanding unpriced counts without adding tokens again. A legacy zero-dollar ARN row can be moved atomically to its canonical target with an exact source-state condition. So can a zero-dollar Amazon Bedrock gateway alias row (`model#<alias>`, booked before the meter resolved aliases): take each request's model from the gateway's own request records (`bedrock.model.served`), move the usage to `model#<model>` with `gatewayAliases: [<alias>]`, and give the alias row `requestIds: []`. Emit, per request, a ledger row for the model and a negating usage row (`unpricedInvocations: -1`) for the alias, because the ledger writer ignores the deleted row. A gateway request that the meter parked with no caller (a token-authorized gateway, before the meter booked those at once) can be booked the same way: put it under `principal#unattributed#<account>#gateway/<gateway id>` and list its request ID in `deletePending`, which removes the PendingMeter row in the same transaction. The runner writes each added request's MeterDedup markers, so a redrive of the request is not counted again.
4. Review the dry-run summary:

   ```bash
   npx tsx scripts/apply-spend-repairs.ts /path/to/reviewed-plan.json
   ```

5. Apply the same immutable plan:

   ```bash
   npx tsx scripts/apply-spend-repairs.ts /path/to/reviewed-plan.json --apply
   ```

The runner verifies the credential account, writes the plan to the existing encrypted ledger bucket, and applies conditional DynamoDB transactions. It emits deterministic ledger objects with original effective dates. Rerunning the same plan recovers from an interrupted ledger write without applying money twice.

Reconciliation compares `coalesce(effectiveat, recordedat)` with the billing watermark. Legacy records still use their original ingestion time. Keep unmatched billing estimates visible: changing estimates to zero or raising the alarm threshold does not repair missing billing data.

Distinguish missing billing records from quantity-bearing records rated at zero.
BBG's list-price estimate can differ from an account's effective billed cost.
Check the applicable billing treatment and time period before classifying that
difference as a metering defect or changing the estimate; a zero-cost row alone
does not establish a permanent waiver for every model or future period.
