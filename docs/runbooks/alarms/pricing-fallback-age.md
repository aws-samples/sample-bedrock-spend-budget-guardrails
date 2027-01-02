# Runbook: PricingFallbackAge

## Signal

A price of a listed model that the AWS Price List does not fully carry has not been confirmed at its official source for 30 days. That covers reviewed website rates, reviewed long-context boundaries and service-tier multipliers in `published-pricing.ts`, and operator overrides. This is separate from the daily refresher's execution health. A new `fetchedAt` does not renew `verifiedAt`.

The refresher confirms these prices itself on every daily run, so the age stays near one day while each source can be read:

- **Reviewed website rates.** Each entry is read back from its `sourceUrl` (a Bedrock model card, or a table or tab on the Bedrock pricing page). When every number still matches, `verifiedAt` advances and `verifiedAgainst` is `aws-website`. When the page shows a different price, the refresher bills the new price from that run and logs `Price changed at its official source` with the old price, new price, source and time (metric `PricingRecheckChanged`). A price that falls to below 60% of the last good price is held: the higher price keeps billing until a second scheduled read, at least 12 hours later, shows the same new price (`Price fell past the guard`, metric `PricingRecheckHeld`). The row's `reviewedFacts` holds the numbers it bills and `pendingFacts` any held price.
- **Operator overrides.** When the live Price List prices the model at exactly the override's rates (base, region, routing and context tiers), only `verifiedAt` and `verifiedAgainst: aws-price-list` change. When it prices the model differently, the override takes the Price List's rates (same guard), keeps `source: override`, its name and its notes, and records `lastPriceChange`. When the Price List cannot check it, the override is compared the same way with its model's reviewed AWS page (`verifiedAgainst: aws-website`). An override is never deleted.

So this alarm now means a source could not be read, or could not confirm the price, for 30 days in a row:

- a page could not be fetched, or its table changed shape so a number could not be found (`Price could not be read at its official source`, metric `PricingRecheckUnreadable`). The last good price keeps billing meanwhile;
- a held price kept changing, so no second read agreed;
- an override neither the Price List nor an AWS page can check: a model with no reviewed page in `published-pricing.ts`, a regional rate that differs from its base rate, a routing mode other than Global, more than one context tier, a price type the page reader does not know, or video variants (`cannot be checked against the Price List or its AWS page` in the log).

## Resolution

1. Find the row: inspect `source`, `sourceUrl`, `verifiedAt`, `verifiedAgainst`, `reviewedFacts`, `pendingFacts`, `lastPriceChange` and `fetchedAt` on the affected pricing rows, and search the refresher log for the model ID and the messages above.
2. Open the source. If the page moved or its layout changed, update the entry in `published-pricing.ts` (source URL, numbers, review date) with a test, or fix the reader in `price-recheck.ts` with a fixture from the new page.
3. For an override nothing can check: either remove it (the refresher then prices the model from the catalog or the reviewed card) or re-save it after checking the source, which records a new review.
4. Run the refresher and verify the stage-specific metric.

Do not rewrite review dates merely to clear the alarm. See [pricing accuracy](../../pricing-accuracy.md).
