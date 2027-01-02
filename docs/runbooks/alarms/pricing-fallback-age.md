# Runbook: PricingFallbackAge

## Signal

A live website fallback, manual override, or catalog row with reviewed context/service-tier metadata has not been reviewed for 30 days. This is separate from the daily refresher's execution health. A new `fetchedAt` does not renew `verifiedAt`.

An operator override is re-verified automatically when the live Price List prices its model at exactly the override's rates (base, region, routing and context tiers) on a refresh. That run sets only `verifiedAt` and `verifiedAgainst: aws-price-list`; it never changes the override's rates and never deletes it. An override whose rates differ from the Price List, or whose model the Price List does not price, keeps aging until an operator reviews it.

## Resolution

1. Inspect `source`, `sourceUrl`, `verifiedAt`, `verifiedAgainst`, and `fetchedAt` on the affected pricing rows.
2. Check current AWS documentation and commercial Price List SKUs for all billed dimensions, regions, routing modes, and context tiers.
3. Update reviewed fallback data or the operator override. Advance the review date only after checking the source. An override that differs from the Price List is either stale (remove it, so the refresher prices the model from the catalog) or deliberate (re-save it, which records a new review).
4. Run the refresher and verify the stage-specific metric.

Do not rewrite review dates merely to clear the alarm. See [pricing accuracy](../../pricing-accuracy.md).
