# Changelog

All notable changes to this project are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Going forward, every `feat:`/`fix:` commit that ships a user-visible change should add an `[Unreleased]` bullet.

A sample's public surface is broader than its code: it includes the CDK context keys, the operator-config schema, the DynamoDB item shapes, the metric/alarm names, and the HTTP routes. **MAJOR** = a deployed install cannot take the update without operator action (a renamed/removed `bbg:*` key, a changed DynamoDB key schema, a removed route or metric). **MINOR** = new backwards-compatible capability. **PATCH** = bug fix, docs, or dependency bump with no behaviour change an operator would notice.

## [Unreleased]

## [2.7.1] - 2027-01-02

A patch release, by the definitions at the top of this file: dependency security updates. No `bbg:*` key, key schema, route, metric or alarm is added, renamed or removed. Installs that run the project's own `npx cdk` need no operator action; a globally installed `cdk` must be 2.1153.0 or later.

### Security

- Updated the AWS CDK library (`aws-cdk-lib`) to 2.280.1, which bundles `minimatch` 11.0.22, to resolve a moderate advisory in `minimatch`'s pattern cache, where one short crafted pattern could hold about 50 MB of memory and exhaust the Node.js heap. The CDK uses `minimatch` only while it synthesizes and packages a deployment; it is not part of the deployed application. Two other moderate `minimatch` advisories stay open until a CDK release bundles `minimatch` 11.0.25 or later. This CDK library needs CDK CLI 2.1153.0 or later, so the project's `aws-cdk` CLI moves to 2.1153.0; `npx cdk`, as the docs and installer use it, picks that up. If you run a globally installed `cdk` instead, upgrade it to 2.1153.0 or later. No configuration change is needed.
- Updated `ws` to 8.23.4 to resolve high-severity denial-of-service advisories in its WebSocket frame parsing (an uncaught error, event-loop blocking, retained buffers and unbounded decompression). `ws` comes only from `jsdom`, which the web app's unit tests use; it is not part of a build or a deployment. No configuration or operator action is needed.

## [2.7.0] - 2027-01-02

A minor release, by the definitions at the top of this file: prices that do not come from the AWS Price List now re-check and heal themselves on every daily pricing refresh, with three new metrics (`PricingRecheckChanged`, `PricingRecheckHeld`, `PricingRecheckUnreadable`) and new `reviewedFacts`, `reviewedBaseline`, `pendingFacts` and `lastPriceChange` fields on pricing rows. No operator action is needed.

### Added

- Pricing: prices that do not come from the AWS Price List now keep themselves current. Each daily refresh reads every reviewed website price (model-card and Bedrock pricing-page rates, long-context boundaries and service-tier multipliers) back from its AWS page. When the page shows the same numbers, the review date advances, so `PricingFallbackAge` no longer alarms just because 30 days passed. When it shows a different price, the refresh bills the new price from that run and logs the old price, new price, source and time. A price that falls to below 60% of the last good price keeps billing at the higher price until a second scheduled read, at least 12 hours later, shows the same new price, so one misread page cannot hide spend; every other fall in that read waits with it, its rises bill at once, and a $0 on a page counts as a misread. When a page cannot be read, the last good price keeps billing and its review date does not move; `PricingFallbackAge` alarms only after 30 days of that. A multiplier the code sets by date (GPT-6.2 Astra Ultrafast: 3x through February 28, 2027, 6x from March 1) always comes from the code, since a page can lag the date it announces. When a code review changes a reviewed price, the code's new price replaces the row's last read. New metrics: `PricingRecheckChanged`, `PricingRecheckHeld`, `PricingRecheckUnreadable`. Pricing rows gain `reviewedFacts` (the numbers they bill), `reviewedBaseline` (the code's numbers they were read against) and, while a fall is held, `pendingFacts`. The refresher Lambda now makes HTTPS requests to `docs.aws.amazon.com` and `aws.amazon.com`.

### Changed

- Pricing: an operator override whose rates differ from the live AWS Price List now takes the Price List's rates, with the same 60% guard, instead of aging until someone re-saves it. The row stays `source: override` and keeps its name, provider and `notes`; `lastPriceChange` records the old and new rates. An override the Price List cannot check (a model or region it does not price, service-tier multipliers) is checked the same way against its model's reviewed AWS page, when it has one and every rate it bills is one the page prints. Only an override with no official page, or with rates no page prints (a regional rate that differs from its base rate, a routing mode other than Global, more than one context tier, video variants), still ages. So an override can no longer hold a rate that its official source prices differently; use a pricing discount for negotiated rates.

## [2.6.1] - 2027-01-01

A patch release, by the definitions at the top of this file: pricing fixes. Kimi K3.2 Flash is priced, GPT-5.4 and GPT-5.5 are priced from the AWS Price List, and the daily pricing refresh now re-checks operator overrides against the Price List. Override rows the Price List confirms gain a `verifiedAgainst` field. No `bbg:*` key, key schema, route, metric or alarm is added, renamed or removed, and no install needs operator action to upgrade.

### Fixed

- Pricing: the `PricingFallbackAge` alarm no longer stays red for operator overrides the Price List already confirms. An override was never re-checked, so its age only grew and no code release could clear the alarm. Each refresh now compares every override with the live Price List; when the Price List prices that model at exactly the override's rates (base, region, routing and context tiers), the refresh sets the override's `verifiedAt` and `verifiedAgainst: aws-price-list`. It never changes an override's rates and never deletes one. An override that differs from the Price List, or whose model the Price List does not price, keeps aging so the alarm still catches a stale price.
- Pricing: GPT-5.4 and GPT-5.5 are priced from the commercial Price List. Bedrock lists them as "GPT 5.4" and "GPT 5.5", the Price List as "OpenAI GPT-5.4" and "OpenAI GPT-5.5", so the refresher used the website fallback; new aliases join them. GPT-5.5's cache-read SKUs are named `cached_input_tokens`, which the classifier read as input tokens; they are now cache reads.
- Pricing: every reviewed website rate, context boundary and service-tier multiplier in `published-pricing.ts` was re-checked against its AWS model card or the Bedrock pricing page (and, for the Stability AI image services, the Price List) on 2026-12-31. No rate changed; the review date moves from 2026-10-11 and 2026-11-28 to 2026-12-31.
- Pricing: Kimi K3.2 Flash (`moonshotai.kimi-k3.2-flash`, launched 2026-12-30) is now priced. It is not in the AWS Price List yet, so the daily refresh reported it as a gap and `PricingGapCount` alarmed. The refresher now uses the reviewed model-card rates: US CRIS $0.396 input, $1.584 output, $0.00792 cache read and $0.594 cache write per 1M tokens; Global CRIS $0.36, $1.44, $0.0072 and $0.54; Priority at 1.75x and Flex at 0.5x. Kimi K3's Price List rates are not borrowed.

## [2.6.0] - 2026-12-28

A minor release, by the definitions at the top of this file: requests sent through an Amazon Bedrock gateway (preview) are now metered and priced under the model they reach, with two new meter metrics (`MeterGatewayAliasReadFailed`, `MeterGatewayCallerUnknown`) and a new `gatewayAliases` field on `/admin/spend` and `/me/spend` rows. The meter role gains two read-only Bedrock permissions, which the deploy adds. No `bbg:*` key, key schema, route or metric is renamed or removed, and no install needs operator action to upgrade. Gateway spend, booked at $0 before, now counts toward budgets.

### Fixed

- Requests sent through an Amazon Bedrock gateway (preview) are now metered under the model that served them. Such a request logs the gateway's model alias (for example `my-chatbot`) as its model ID; BBG used to book it under that alias, could not price it, and listed the alias as a model. The meter now reads the gateways' active policies in the account (`bedrock:ListGateways`, `bedrock:GetGatewayPolicyVersion`, read-only) and prices the request at the aliased model's rate. The console shows such rows as the model with the alias, e.g. "Claude Haiku 4.5 (via my-chatbot)". Gateway requests were previously booked at $0, so their spend now counts toward budgets.
- Requests through an Amazon Bedrock gateway that authorizes callers with a token (`CUSTOM_JWT`) are now booked. Their invocation log names no caller and no CloudTrail event follows, so the meter used to park them in PendingMeter until they expired, and their spend never counted. They are now booked at once under `principal#unattributed#<account>#gateway/<gateway id>`, shown as "unknown caller (via gateway <id>)", at the model the alias stands for. A request that names a model and no caller is still parked for the CloudTrail join. New metric `MeterGatewayCallerUnknown`.
- Historical repair: the runner now writes, for every request it books or moves, the MeterDedup markers the meter would have written, so a later metering-DLQ redrive of that request is not counted again. Rerunning an already applied plan adds any missing markers. A plan can also book parked PendingMeter payloads (`deletePending`).
- Historical repair (`scripts/apply-spend-repairs.ts`): a plan can now move a zero-dollar gateway alias row to the model that served it, the same way as a legacy foundation-model ARN row. See `docs/pricing-accuracy.md`.
- Web: spend booked under a gateway alias before this release, or under an alias no gateway in the account defines, is shown with a "gateway alias" badge and "(model not recorded)" instead of as a model. Its spend and token totals are unchanged.

## [2.5.0] - 2026-12-23

A minor release, by the definitions at the top of this file: `bbg:createManagementEventsTrail` gains a per-stage form, the management-events trail's log bucket is now kept, and there are security and correctness fixes for admin scope, the activity and identities API, cross-account IAM and the web app. No `bbg:*` key, key schema, route or metric is renamed or removed. An install that turns off a non-prod stage's trail should follow the two-deploy order under Changed.

### Added

- Operator config: `bbg:createManagementEventsTrail` also takes a per-stage map (same shape as `bbg:domainNames`), so one stage can rely on another stage's management-events trail in the same account and use one CloudTrail trail slot instead of two. A plain boolean still applies to every stage, and the default is unchanged: BBG creates its own trail.

### Changed

- The management-events trail's S3 bucket (`<stage>-bbg-mgmt-trail-<account>-<region>`) is now kept in every stage when its trail is turned off or the stage is removed, and its objects are no longer auto-deleted. Its 7-day expiry still applies, so kept logs age out on their own. To delete it by hand: `aws s3 rb s3://<stage>-bbg-mgmt-trail-<account>-<region> --force`.
- Upgrading an install that already runs BBG's trail in a non-prod stage: deploy this version first, then turn that stage's trail off in a second deploy. Doing both in one deploy still empties and deletes the stage's bucket, because the old auto-delete runs when the bucket leaves the stack.

### Security

- Admin scope for tokens without `bbg:scope`: the comma-separated form of `cognito:groups` now grants no scope at all, since any name in it may be part of a comma-named group (before, it still granted `BBG-Admin-<account>`). A lone bracketed name such as `[BBG-Admin-Wildcard]` no longer grants the wildcard, since it may be one group named that way. Tokens from BBG's own sign-in carry `bbg:scope` and are not affected.
- Admin scope: a `bbg:scope` claim in the authorizer's bracketed form (`[111122223333 222233334444]`) is now honoured instead of falling back to `cognito:groups`.
- Web, sign-in: a sign-in that completes after the user has moved on to "Forgot password?" is signed out again. Before, its session stayed behind the form, and the next sign-in entered the app as that user whatever credentials were typed.
- Updated `jsdom` from 25 to 27.4, which updates `parse5` to 8.1.1 to resolve a denial-of-service advisory in its HTML parser. Both are used only by the web app's unit tests and are not part of the deployed app. No configuration or operator action is needed.

### Fixed

- `GET /admin/activity`: a cursor keeps the `type` filter of the page that issued it; a cursor dated after today is ignored; a page that ends on the last row of the window no longer returns a cursor to an empty page; and a cursor from before `days` was carried reports the days it walks.
- `GET /admin/identities`: a cursor whose floor is later than its window allows is ignored, and a real cursor no longer expires an hour after the first page.
- `GET /admin/principal-activity` cuts a page at 5 MB and returns a `cursor` to the rest, instead of failing on very large rows.
- `GET /me/activity`: a `user#` row that names another user is never returned, and a legacy `user#<email>` partition full of another user's rows is read in at most 10 Queries.
- Cross-account IAM: a failed early credential refresh is not retried on every call; the cached credentials are served while the refresh runs and only while at least a minute of validity remains. A deny policy's entities are listed in one page (up to 1,000) instead of merging pages read at different times, so a concurrent detach cannot hide an attached entity and a bad `Marker` cannot loop.
- Web, Users: after a create, the dialog stays open on its confirmation, so a generated temporary password is shown. The Create and Edit dialogs cannot be closed mid-save. An edit sends only the attributes changed in the form, and the list reloads when the attributes were saved but the group change failed, so a later edit no longer reverts them. An older list no longer replaces a newer one. A failed reload after a row action shows its error instead of the success notice, and a later success no longer hides another action's error.
- Web, Pricing: Edit opens a row as last loaded, and Edit and Delete turn off once the row is deleted. A blank price is refused instead of saved as $0. Editing an override keeps its notes. The editor cannot be closed mid-save and shows its errors inside the dialog. Delete is off while a delete or a save is pending. An Edit dialog for a row being deleted cannot save and closes when the delete succeeds, and saving an Edit of a row that is gone no longer re-creates it. An older list no longer replaces a newer one.
- Web, Audit log: changing the window clears the previous window's events, so a failed query no longer leaves them under the new window's label. A superseded query no longer changes the rows, the error or the loading state.
- Web, sign-in: a new password sent just before the form times out signs the user in when Cognito accepts it; if it is refused, the form returns to sign-in with the expiry notice. The app shows the account that signed in, not an address edited while sign-in was pending. The reset form's New password and Reset code start empty, and Cancel clears them.

## [2.4.0] - 2026-12-21

A minor release, by the definitions at the top of this file: security and correctness fixes for the identities and activity API, cross-account IAM and the web app. `GET /admin/principal-activity` gains a 400 response, `limit=0` now means 1 on two more routes, and `GET /admin/identities` sorts rows newest-first within each page rather than across the whole walk. No `bbg:*` key, key schema, route or metric changes, and no install needs operator action to upgrade.

### Security

- Admin scope: a `bbg:scope` claim that reaches the API as a real array is now honoured. Before, it was ignored and the admin got the wider access their `BBG-Admin-*` groups give (up to every account).
- Admin scope for tokens without `bbg:scope`: in the comma-separated form of `cognito:groups`, a group named like `Team,BBG-Admin-Wildcard` no longer counts as `BBG-Admin-Wildcard`. In the bracketed form (`[a b]`) group names are split on spaces only, since a Cognito group name may contain commas.

### Changed

- `GET /admin/identities` walks PrincipalsSeen in the table's own order and reads at most 30 Scan pages per request, so a large table returns a page and a `cursor` instead of timing out. A walk keeps the first page's `periodHours` window, and no longer skips or repeats an identity whose activity changes while the client pages. Each page is sorted newest-first; across pages, sort the merged list (the Identities page does). A cursor from an earlier version starts the walk again, and the Identities page drops repeated rows.
- `GET /admin/principal-activity` and `GET /me/activity` treat `limit=0` as 1, as `GET /admin/activity` does.
- `GET /admin/principal-activity` returns 400 for a `principal` longer than DynamoDB's 2048-byte key limit, and checks `principal` and the caller's scope before anything else.

### Fixed

- `GET /admin/identities` no longer fails when a stored row holds a number above 2^53.
- `GET /admin/activity` treats an oversized cursor as no cursor instead of failing, and accepts every cursor it issues, so a walk no longer restarts early.
- `GET /me/activity` lists an event stored under two of the caller's keys once; counts only the caller's own rows from the old `user#<email>` key toward `limit`; stops reading the caller's other keys once one read has failed; and reports `mappedPrincipal` from the caller's token when no activity table is configured.
- Cross-account IAM: a failed early credential refresh keeps using the cached credentials while they are still valid, and a deny policy attached to more than one page of entities is listed in full before release.
- Web, Activity: Load more adds the next page below the rows shown instead of replacing them, and retries after a failed page. A late response for another lookback window no longer replaces the rows, cursor or error of the selected one.
- Web, per-principal activity: the timeline shows every event, not just the newest 50 (up to 1,000, with a note when older events are left out).
- Web, Identities: changing the lookback window clears the previous window's rows and count, also when the new window fails to load. An abandoned load stops paging. A list cut off at the page budget shows "(N+)" and a warning.
- Web, Budgets: a deleted budget no longer comes back from an older refresh. An Edit dialog open on a budget that gets deleted closes. The dialog cannot be closed mid-save. An unchanged Save no longer fails on a stored rate limit of 0, on thresholds a new entry could not have, or on rate limits hidden by Unlimited.
- Web, Reports: a failed start or first status check shows its error. Changing the preset releases Run query and drops the old preset's SQL and rows, also when the old query was still starting.
- Web, sign-in: a live session resumes after a reload even when the ID token has no `email` claim, and a sign-in refused because a session still exists enters the app with it. The passkey button follows `webAuthnEnabled`. Only the reset-complete notice shows as success. The new-password screen has a way back and returns to sign-in before its Cognito session lapses. A late sign-in or reset answer no longer overrides the screen the user moved to. A dismissed passkey prompt shows the cancel message.

## [2.3.0] - 2026-12-20

A minor release, by the definitions at the top of this file: security and correctness fixes for the identities and activity API. `GET /admin/identities` gains a `cursor` and `GET /admin/activity` a new 400 response. No `bbg:*` key, key schema, route or metric changes, and no install needs operator action to upgrade. Per-account admins see fewer rows in the Identities list (see Changed).

### Security

- Identities and activity API: a per-account admin could see a principal outside their scope when the principal's key held text that looked like an ARN in their account (for example a session-tag value). An account is now read only from a bare IAM/STS ARN or a `principal#<arn>` key; any other key belongs to no account, so only wildcard admins see it. This applies everywhere the API checks an admin's scope.
- `GET /me/activity`: an allowlisted detail field that held an object could carry fields the self-service view hides; such values are now dropped. Rows in the old `user#<email>` key are returned only when they name the caller, since that key used the address an admin typed and could hold another user's row.

### Changed

- `GET /admin/identities` stops a page before Lambda's 6 MB response limit and returns a `cursor` for the rest (pass it back as `?cursor=`); the Identities page follows it. Before, a large install got an error instead of a list.
- `GET /admin/identities` shows a per-account admin only rows whose key is in their scope, the same check the per-principal timeline applies, so every listed row can be opened. Rows that only a wildcard admin can open (`sso-user#`, `sourceIdentity#` keys) no longer show for per-account admins. Callers with no admin scope get 403.
- `GET /admin/activity` returns 400 for a `type` longer than 64 characters (before, it dropped the filter and returned every type), and `limit=0` or `days=0` now mean 1, not the defaults. A resumed page reports the `days` of the page that issued its cursor.
- `GET /me/activity` fails (5xx) when one of the caller's reads fails, instead of returning a partial timeline as complete.

### Fixed

- `GET /me/activity` no longer drops newer rows when a read stops at DynamoDB's 1 MB page limit, returns DynamoDB set fields as lists instead of `{}`, and returns numbers above 2^53 as strings instead of failing.
- `GET /admin/identities` no longer hides an in-scope row whose stored `principalArn` is empty.
- `bbg:scope` entries that are not 12-digit account IDs are ignored, as they already were for `BBG-Admin-<account>` groups.
- `GET /admin/principal-activity` treats an oversized cursor as no cursor instead of failing.
- Concurrent first calls for one member account share one AssumeRole.
- The web app reads a principal's account with the same rule as the API (a bare IAM/STS ARN or a `principal#<arn>` key only), so the Identities and Budgets pages never show an account the API would not grant.

## [2.2.1] - 2026-12-19

A patch release, by the definitions at the top of this file: a docs fix. No code, configuration or behaviour changes.

### Fixed

- Docs: the gateway runbook (`docs/runbooks/gateway.md`) said it was not known whether a user can delete their own `custom:team` and so make `bbg:team` fall back to `default`. It was tested: with this sample's app client, which can't write `custom:team`, Cognito refuses `DeleteUserAttributes` for it with `NotAuthorizedException`. Team-keyed denies are not affected. Keep `custom:team` out of the write attributes of any app client you add yourself.

## [2.2.0] - 2026-12-19

A minor release, by the definitions at the top of this file: a security fix for the optional gateway. Users can no longer change their own email, and the gateway refuses calls it can't pin to the user's own identity. No `bbg:*` key, key schema, route or metric changes. If you deployed the gateway, read the upgrade note below before you upgrade.

### Security

- Gateway (`bbg:enableGateway`): a user could get out from under their own per-user deny by changing the identity the gateway keys on: changing their own email (left unverified, or verified at a second address), sending their access token instead of their ID token, or asking managed login for a scope-limited ID token without their team. Users can no longer change their own email (the app client can't write it; an admin changes it, and the users API keeps an admin-set email verified). The gateway accepts only an ID token with a verified email and a `bbg:team` claim, which the pre-token-generation trigger now adds to every token, and returns 403 otherwise; it no longer falls back to `sub`. All releases from v1.0.0 are affected, on installs that have deployed the gateway stack.
- Upgrade note: after the upgrade the gateway refuses users whose `email_verified` is not true, including anyone whose email an admin changed in an earlier release, and any caller that sends an access token. Before upgrading, list users whose email is not verified, check each address is the one an admin set, then confirm it; also check users who changed their own email and verified it before the upgrade, since the gateway now trusts that address (`docs/runbooks/gateway.md`). The Profile page shows the email read-only. Any app client you added to the user pool yourself must not be able to write `email`. An install that turned the gateway off still runs the old gateway stack: re-enable and deploy it, or delete it. ID tokens issued before the upgrade lack `bbg:team`, so gateway callers must get a new ID token (ID tokens last 60 minutes).

## [2.1.0] - 2026-12-18

A minor release, by the definitions at the top of this file: it adds the `WildcardSpendReadFailed` metric and the `enforcementStampId` and `enforcementAttachedArn` attributes on spend rows, widens the `<stage>-bbg-enforcement-errors` alarm, and changes when all-models and all-profiles budgets deny. No install needs operator action to upgrade; read the upgrade notes below.

### Changed

- An all-models (`model#*`) or all-profiles (`profile#*`) budget is now compared with the principal's spend in the period summed over every model (or profile) row, not with the one model whose spend just changed. Before, a principal who used several models could spend up to that many times the limit with no deny. If the read of the sum fails, the row's own spend is used and the new `WildcardSpendReadFailed` metric counts it. The "access blocked" email and the admin-watch and ops copies of a wildcard deny name all models (or all inference profiles) and show the summed spend. Known limits: a model whose own exact budget uses another window is booked under that window and is not in the sum; threshold warnings are still computed per model row, so a principal who spreads spend over several models can be denied with no earlier warning; and a wildcard deny that is stamped on several model rows sends one "access blocked" email per row.
- Upgrade note: a principal whose summed spend on an all-models or all-profiles deny budget is already past its block threshold is denied on its next request after the upgrade, mid-period.
- The `<stage>-bbg-enforcement-errors` alarm also counts enforcement invocations that died (the 30 s timeout or a crash), from the function's `AWS/Lambda` `Errors` metric, and a stamp write that fails now counts in `EnforcementErrors`. Either can leave a spend row stamped with no deny attached.
- A deny stamp now carries `enforcementStampId`, the id of the enforcement call that wrote it, so a call can tell its own write, whose response was lost, from an older stamp of the same policy. Once the deny is attached, enforcement records `enforcementAttachedArn` on the row.
- Parked invocations (`PendingMeter` rows, waiting for their CloudTrail identity) now keep for 15 days instead of 1 hour, so a redrive of the metering DLQ within its 14-day retention still books their spend. A failed read of a parked row during its drain also keeps it for 15 days, as a failed commit already did. A log whose CloudTrail event never arrives now stays parked for 15 days.

### Fixed

- A spend row stamped with a deny that is not attached (an invocation died between the stamp and the attach, or its retry failed) gets the deny attached on its next metered update, while that row's budget is still over its block threshold in an open, unpaused period: one attach, after which `enforcementAttachedArn` records it and later updates make no IAM call. Before, a stamped row was never evaluated again, so the principal kept spending until the period ended, and the runbook's "write a small update to the row" re-trigger did nothing. If the stamped policy no longer exists, enforcement logs `Stamped deny cannot be attached` and raises `EnforcementAttachStuck`; releasing the budget clears the stamp.
- `POST /admin/budget/release` (of one model, or of the all-models budget itself) also clears the deleted deny's stamp from the principal's other rows of that period that carry it, so their over-limit spend is denied again. Before, those rows kept naming the deleted policy and were never denied again that period. A release whose deny is stamped on several rows releases the policy once and answers `released: true`.
- A release that overlapped enforcement of an older record of the same spend row no longer leaves a deny attached that no spend row records (only a manual IAM detach could clear it).
- A stamp write that was refused or failed, when reading the row back also fails, now raises `EnforcementAttachStuck` and `EnforcementErrors` instead of only a log line.
- A deny budget whose principal has no IAM user or role to attach to (for example a `principal#sessionTag/...` budget with a `condition`) now raises `EnforcementUnattachable` instead of creating a deny policy attached to nothing and reporting the principal as denied. Upgrade note: a row an earlier version stamped that way stays shown as denied until the period rolls over or the budget is released.

## [2.0.0] - 2026-12-18

A major release, by the definitions at the top of this file: the `bbg:enableBudgetsAction` context key no longer turns on what it named, and the `BudgetsActionSyncFailures` metric is no longer emitted. Both are listed under Breaking. No install needs operator action to upgrade; read the upgrade note below. It also fixes a period-rollover bug that kept every home-account deny in place after its period closed.

### Breaking

- `bbg:enableBudgetsAction` (CDK context and operator-config key) no longer turns the CUR + AWS Budgets Action channel (`BudgetsActionStack`, `budgets-action-sync`) on: the channel is turned off in every install. While the key is `true`, it only keeps `<stage>-bbg-budgets-action` deployed (or creates it) with the sync's stream mapping disabled, and synth prints a warning. The channel doesn't block spend yet: its AWS Budgets filtered on a cost-allocation tag `user:iamPrincipal$<principal>`, but AWS's IAM-principal cost-allocation tags are `iamPrincipal/<IAM tag key>`, copied from the principal's own IAM tags, so no billed spend ever matched and its deny could never attach. The guard's own meter still enforces every budget. The code stays for a redesign that ships once a live test shows a real deny. The Budgets page shows the backstop as off, in one greyed line.
- The `BudgetsActionSyncFailures` metric is no longer emitted, because the sync no longer runs.
- Upgrade note, for an install that had `bbg:enableBudgetsAction` on. What you see: synth prints the warning above; the pipeline updates `<stage>-bbg-budgets-action` in place and disables the sync's stream mapping, so nothing more is mirrored to AWS Budgets; every other stack deploys as usual. What you do: nothing, for the upgrade itself. The stack is kept, not dropped, because CDK never deletes a stack it stops building (its old sync would keep running), and because `<stage>-bbg-data` exports the Budgets stream ARN to it, which CloudFormation refuses to remove while the stack imports it. To remove the channel completely, afterwards: delete the stack first, then turn the key off and deploy, then remove the AWS Budgets, Budget Actions and `bbg-deny-cur-*` policies it made, which are not in CloudFormation. None of them could have denied anyone, but AWS Budgets bills $0.10 a day for each action-enabled budget after the first two. `docs/parallel-enforcement.md` has the commands, which match only the guard's own `bbg-<16 hex>-` budget names and `bbg-deny-cur-` policies (in an account that holds dev and prod, both stages' objects). An install that never had the key on sees no change from this item.
- Upgrade note, for every install (recommended, after the upgrade): a deny that an earlier period rollover failed to release (the Fixed item below) is still attached, and no scheduled run revisits a closed period. List the attached `bbg-deny-*` policies with `` aws iam list-policies --scope Local --query 'Policies[?starts_with(PolicyName, `bbg-deny-`) && AttachmentCount > `0`].PolicyName' `` in the home account (member-account denies were released as before). A name ends with its period (`-2026-11`, `-daily-2026-12-17`, `-5h-2026-12-18T15`); for each one of a closed period, press Release on its budget in the Budgets page (it releases every stamped period of that budget), or run `period-rollover` with `{"period": "<period>"}`.

### Changed

- The channel now mirrors monthly budget rows only. A daily, weekly or 5h row gets no AWS Budget, and a mirror an earlier sync made for one (the row was monthly before) is removed, by its guard-made name only, never any other budget in the account. AWS Budgets data is updated up to three times a day, 8-12 hours apart, longer than those windows, and the CUR deny is named and released per month, so a daily breach would have denied until the month ended. (Takes effect only once the channel is back on.)

### Fixed

- Period rollover now releases denies in the home account. Its Lambda had no `AWS_ACCOUNT_ID`, which Lambda does not set by itself, so every home-account deny went to an `sts:AssumeRole` of `bbg-enforcement` in the home account, a role only enrolled member accounts have. The call failed, the deny stayed attached into the next period with its stamp kept, and `PeriodRolloverDetachFailure` fired. `POST /admin/budget/release` was not affected. Denies that earlier rollovers left attached stay until an operator releases them; see the upgrade note above.

These are in the turned-off CUR + Budgets channel; they take effect when its redesign ships. Found by an automated code scan.

- A failed Budgets-table stream record now fails the sync invocation, so the event source retries it and finally sends the failed batch's details (shard and sequence range) to the sync DLQ, now wired as the mapping's on-failure destination; the record itself stays readable in the stream for 24 hours. Before, the handler swallowed the error and the batch checkpointed past it.
- A path-qualified IAM role or user (SSO reserved roles, `user/engineering/alice`) is named in the Budgets Action by its bare name, as IAM requires; a principal in another account, or one AWS Budgets cannot attach to, gets no action.
- The AWS Budget's tag filter value no longer carries the Budgets table's `principal#` key prefix.
- A budget edit within the month (for example its condition) now reaches the `bbg-deny-cur-*` policy: a changed document is written as a new default version, staying within IAM's five-version limit. A new inference profile for the model reaches it at the row's next edit.
- A row synced again in a later month updates its one Budgets Action to the new month's policy instead of adding a second action; extra actions from earlier versions are deleted.
- A deny budget that becomes alert-only (action `alert` or warn-only thresholds) loses its Budgets Action.
- No `bbg-deny-cur-*` policy is created for a principal AWS Budgets cannot attach to.
- The monthly period rollover detaches and deletes the closed month's `bbg-deny-cur-*` policies, found by name, since AWS Budgets attaches them without stamping a spend row. The open month's stay.
- `POST /admin/budget/release` also detaches the budget's `bbg-deny-cur-*` deny for this month and last month, and reports it released, instead of "No active enforcement found" while it was attached.

### Known limits

- The turned-off channel's code still has gaps that must be closed before it is turned back on; they are listed in `docs/parallel-enforcement.md` under "Before it is turned back on".

## [1.9.0] - 2026-12-18

A minor release: rate limits on identity-lens budgets now trigger, so SSO users and source identities with an `rpm` or `tpm` budget (including default budgets materialized with the defaults' rate limits) can now be rate-denied, and the spend API rows gain an `enforcementTarget` field. It also fixes the release of wildcard denies, the Manifest page export and three Budgets page and notify issues. No configuration is needed to upgrade; read the upgrade note under Changed.

### Changed

- Rate limits (`rpm`, `tpm`) on identity-lens budgets (`principal#sso-user#<email>`, `principal#sourceIdentity#<value>`) now trigger. The meter adds each request to `RateCounters` under the lens principal too, when that principal's budget (exact model target, `model#*`, or a default budget materialized with the defaults' rpm/tpm; lens rows exist only for model targets) has a rate limit, so enforcement sees the identity's own request and token counts. A lens request is counted once its CloudTrail identity is joined. A lens budget with `action: deny` is then denied when its rate limit is reached, with the deny attached to the issuer role and scoped to that one identity, like its dollar deny. An `action: alert` lens budget records the breach; the alert email goes to the BBG user the identity maps to (an SSO user's email), and to no one for a source-identity lens or an unmapped identity, since lens rows have no ops-fallback copy. Before this release such limits never triggered (the 1.8.0 Known limits). The role's own budget and bucket are unchanged. Each rate-limited lens adds one more bucket transaction per request (a `MeterDedup` marker and the `ADD`, about 4 write units).
- A request metered more than a minute after it ran (its CloudTrail join or identity came late) is now counted in the current minute's `RateCounters` bucket instead of its own, so a rate window read after the delay still sees it. An event more than an hour old keeps its own minute. This applies to role and lens buckets.
- `GET /admin/spend` and `GET /me/spend` rows gain an `enforcementTarget` field: the budget whose deny is on the row, either the row's own target or its `model#*`/`profile#*` wildcard. It is absent when the row has no deny.
- Upgrade note: default budgets that an earlier version materialized for lens principals already carry the defaults' `rpm`/`tpm`. After this upgrade those identities can be rate-denied with no operator action, also where the role's own budget has no rate limit. To keep a lens identity off rate limits, clear `rpm`/`tpm` on its budget (`PUT /admin/budget` with `"rpm": null, "tpm": null`).

### Fixed

- A wildcard budget's deny (`model#*`, `profile#*`) can be released. Its deny sits on the concrete model or profile row it breached, so `POST /admin/budget/release` with the wildcard target found nothing, and the Budgets page never showed the wildcard budget as enforced. The release now finds the dimension's rows whose deny is the wildcard's and releases those, leaving a deny an exact budget put on a row alone. The Budgets page shows the wildcard budget as enforced, with its Release button, when the denied row is in the wildcard's own budget window. A wildcard deny attached by an earlier version is found the same way.
- The Manifest page export now includes each budget's `condition`, `rpm`, `tpm` and `rateWindowSeconds`, and the defaults' `rpm`, `tpm` and `rateWindowSeconds`. An unlimited budget's `rpm`/`tpm` are left out: an unlimited budget never enforces them, and the manifest refuses them on an unlimited entry. Before, applying an unchanged export marked every rate-limited or session-tag budget as updated and rewrote it without its rate limits or its condition.
- The rate alert email for an `action: alert` budget is no longer sent for a row that has a deny on it (another budget's, or the same budget's dollar `block`), including a deny that lands after the breach was recorded. notify still takes the row's alert claim (`rateAlertNotified`), so the alert is dropped for that row and period, not sent later when the deny is released.
- On the Budgets page, changing only the sliding window of a budget with no `rpm` or `tpm` now saves the new window; it used to clear the stored window.
- On the Budgets page, an unlimited budget created through the API as `action: deny` or with no `action` can now be saved; the form used to fill in default thresholds with a `block` step and refuse the save.

## [1.8.0] - 2026-12-18

A minor release: rate limits on alert budgets change behaviour (an `rpm` or `tpm` breach on an `action: alert` budget no longer denies and sends an alert email instead), notify sends that new email, and `RunningSpend` rows gain three optional attributes. No configuration is needed to upgrade. Read the upgrade note under Fixed for budgets an earlier Budgets page saved, and the Known limits.

### Fixed

- A budget stored with `action: alert` that has `rpm` or `tpm` limits no longer gets a deny when a rate limit is reached, whatever its thresholds, except the manifest case below. No other budget shape changes. A `block` threshold on such a budget still denies on dollars once spend reaches it (reason `usd`). Enforcement now counts the rate breach in `AlertOnlyBreaches`, logs `Alert-only budget breached` with the breached budget's `target` and the `reason` (`rpm` or `tpm`), and then evaluates the `<dimension>#*` wildcard budget. Unless another budget reached its deny path, it records the breach on the spend row once, so once per model or profile per period, and notify sends one alert email for it ("Bedrock rate limit reached (alert only)", or "Bedrock token rate reached (alert only)" for `tpm`). The email goes to the mapped user if their threshold floor is 100 or lower, or, for a principal with no mapped user, to the ops-fallback mailbox when one is configured (not for identity-lens rows). For manifest users: a manifest entry whose `thresholds` have no `block` step is stored as `action: alert`, so its rate limits stop denying. One exception keeps its rate deny: a manifest entry with no `thresholds`, which the manifest also stores as `action: alert`. `action: deny` budgets, including those with warn-only thresholds and default budgets, rate-deny as before (see the upgrade note below for rows an earlier Budgets page already saved as `alert`). A deny that an earlier version attached to an alert budget stays until the period rollover or an admin release.
- Editing a budget on the Budgets page now sends only the fields the admin changed, so saving never rewrites a stored field as a side effect; a save with no change leaves the stored budget as it was, apart from `updatedAt`. The page used to send every field on each save and re-derive `action` from the thresholds: a stored `deny` budget without a `block` step (a default budget made from warn-only default thresholds, or an API budget with warn-only thresholds) was saved as `alert`, an API `alert` budget with a `block` step was saved as `deny`, a row stored with no thresholds got the default thresholds written onto it, a missing `window` was written as `monthly`, and the dollar limit was rounded to cents. `action` now changes only when the admin adds or removes the `block` step or turns unlimited on or off.
- Upgrade note: a budget that an earlier version's Budgets page already saved keeps what it saved. A default or API `deny` budget without a `block` step that was edited there is stored as `alert`, so after this upgrade its rate limits stop denying; set `action: deny` with `PUT /admin/budget` to restore the rate deny. A manifest entry with no thresholds that was edited there has thresholds stored; re-apply the manifest to restore its rate deny. To find these rows in the `Budgets` table, look for `source: default` with `action: alert`, rows you created through the API as `deny` that now read `alert`, and `source: manifest` rows with thresholds the manifest does not list.

### Changed

- `RunningSpend` rows gain three optional attributes for the rate alert email: `rateAlertReason` and `rateAlertMetric`, written by enforcement, and `rateAlertNotified`, notify's claim before the send. Rows written by earlier versions have none of them. Enforcement does not re-evaluate a write that changes only these, and notify skips its own `rateAlertNotified` writes.

### Known limits

- Rate limits (`rpm`, `tpm`) on identity-lens budgets (`principal#sso-user#<email>`, `principal#sourceIdentity#<value>`) never trigger: the meter counts requests in `RateCounters` only under the role principal, so enforcement reads no requests for the lens principal. Do not rely on them yet. A rate limit on the role's own budget does count, but its deny applies to every user of the role.

## [1.7.0] - 2026-12-18

A minor release: it adds a metric and an alarm, and new attributes on `RunningSpend` rows, alongside bug fixes in rate limiting, default budgets and notify email. No configuration or operator action is needed to upgrade. The behaviour an operator will notice is listed under Changed and Known limits.

### Added

- New metric `RateLimitReadFailed`: enforcement could not read a principal's `RateCounters` buckets and checked the budget's dollar limit only.
- New alarm `<stage>-bbg-notify-dlq-not-empty`. The notify stream mapping now sends a batch it skips after its retries to `<stage>-bbg-notify-dlq`, so a batch whose threshold or enforcement emails were never sent is recorded and alarmed instead of dropped.

### Changed

- The meter now fails its invocation when it cannot read the principal's budget (the exact target or its `<dimension>#*` wildcard), instead of treating the failed read as "no budget" for 5 minutes. Lambda retries the invocation, and the spend is not lost. Expect Lambda `Errors` on the meter while the `Budgets` table is throttled.
- The meter no longer caches a failed read of the default-budget row, and it fails the invocation instead, so Lambda's retry reads the row again and books the request to the default budget's window.
- Each request's rate-bucket increment is now written once all of the request's spend rows are booked, as a DynamoDB transaction with its own `MeterDedup` marker (`rate|<requestId>`, kept for 1 hour), so a retried event adds the request to `RateCounters` at most once. A failed bucket write, including a transaction that keeps losing to concurrent writes on the same bucket, now fails the meter invocation for a retry instead of being logged and skipped; the request's spend rows (model, profile, identity lens) are booked first, and the `PendingMeter` step of that path (park, delete or keep) is done first. The increment now writes two items in a transaction (the bucket and its marker), about four times the write units of the plain increment before. A request whose bucket was written by an earlier version can be counted once more if it is replayed during the upgrade.
- notify now claims a threshold on the spend row (`lastNotifiedThreshold`) before it sends that threshold's email, after it has looked up the recipient. If handling the record fails after the claim, notify gives the claim back to the value it replaced, so the row's next spend update tries the email again. An email SES rejects for good keeps its claim and is not retried. A Lambda timeout or crash between the claim and the send loses that threshold's email.
- notify now skips a stream record that changes only its own attributes (`lastNotifiedThreshold`, `enforcementNotifiedTo`, `enforcementNotifiedSeq`), so its writes never trigger it again.
- notify now fails its invocation, after handling the rest of the batch, when handling a stamp record fails: an enforcement email that could not be sent for a reason a retry can fix (throttling, a server error), or a Cognito or DynamoDB error. The stream mapping retries the batch (splitting it on error), then sends it to the notify dead-letter queue. A redelivery sends only to the recipients not yet reached, and nothing for a stamp a later stamp of the same row has already announced. A stamp whose deny is no longer on the row when notify reads it (released by an admin, the rollover or enforcement, on the first delivery or a redelivery) is not announced, so an admin release within the stream lag also sends no admin-watch copy. A recipient SES rejects for good (`MessageRejected` and similar) is logged and counted in `NotifyError`, not retried.
- `RunningSpend` rows gain two notify attributes. `enforcementNotifiedTo` records each enforcement email sent for a stamp as `<stream sequence number>|<recipient hash>`; the hash is the first 16 hex characters of the SHA-256 of the lowercased address, so no email address is stored on the row. Once every copy has gone, notify removes that stamp's entries and sets `enforcementNotifiedSeq` to the stamp's stream sequence number. Both attributes are new; rows written by earlier versions have neither, and no reader other than notify uses them. Enforcement treats a write that changes only these attributes as bookkeeping and does not re-evaluate it.
- notify no longer reads the `Budgets` table for a metered write on a row that is already denied; it has nothing to send for it.
- notify no longer records a `threshold.warning` timeline entry for the record that stamps a deny; enforcement records `enforcement.applied` for it.

### Fixed

- An invocation through an inference profile is now counted once in the principal's rate bucket. Before, it was counted for both the `model#` and the `profile#` row, so an rpm or tpm deny came at half the configured rate.
- A rate-only budget (`limitUsd` 0 with `rpm` or `tpm`) is no longer denied as a $0 dollar breach on its first metered request. It is denied only when the request or token count reaches its limit, and that deny is announced by email like any other rate-limit deny, also when the row has no priced spend (an unpriced model).
- A failed `RateCounters` read no longer skips the dollar-limit check for the record, or the check of the `<dimension>#*` wildcard budget. Before, the dollar deny failed open while the reads kept failing.
- A `RateCounters` read that DynamoDB serves only in part is now completed by re-requesting the unprocessed buckets, with a short backoff, up to 4 reads; after that enforcement checks the dollar limit only and counts `RateLimitReadFailed`. Before, the window was under-counted and the rpm or tpm deny could be skipped.
- A default budget with `rpm` or `tpm` is now rate-limited from the invocation that creates it. Before, the meter wrote no rate buckets for that principal for up to 5 minutes.
- A failed read of a principal's `<dimension>#*` wildcard budget no longer creates a default deny budget next to it.
- A `model#*` budget's rpm or tpm now counts requests to a model that also has its own dollar-only budget.
- A failed `Budgets` read no longer turns off rate counting, or books spend to the monthly row instead of the budget's window, for 5 minutes.
- A failed read of the default-budget row no longer leaves new principals without a default budget for 5 minutes, or books the request that hit it to the monthly row.
- A retried meter event whose spend had already been committed now still writes its rate bucket.
- Threshold emails are sent once when several stream records for the same spend row carry the same older image (in one batch or across batches). Before, each record could send the email again.
- Spend rows covered only by a `<dimension>#*` wildcard budget with a dollar limit now get threshold and enforcement emails. Before, notify read only the exact-target budget and sent nothing. When both budgets have a dollar limit, the emails still cite the exact budget's limit, even when the wildcard fired the deny.
- One recipient's failed enforcement email no longer stops the email to the other recipients (the blocked user, admin watchers, the ops fallback mailbox), and a failure a retry can fix is retried.
- A retried notify batch no longer sends the "access blocked" email again to a recipient it already reached.
- notify no longer announces a deny when the stamp's budget period had ended, or ended within the enforcement timeout (30 seconds, plus 1 second for the stream timestamp's rounding) of the stamp. Enforcement takes such a stamp back without attaching the deny, or the period rollover releases the deny moments later. The time is counted from when the stamp was written, so a stamp notify reads late is still announced.
- notify no longer sends a threshold warning ("Once you reach 100%, BBG will automatically attach a deny policy") for a spend row that is already denied, for example by an rpm or tpm limit.

### Known limits

- A deny that is released (by an admin, the period rollover or enforcement) before notify reads its stamp is not announced to anyone, admin watchers included, because the deny is no longer attached.
- A request can go uncounted in its rate bucket in one rare case: the meter keyed the spend from the invocation log without the role path (`GetRole` was denied), the bucket write failed, and the retry took the CloudTrail key, whose budget has no `rpm` or `tpm`. Its dollar spend is still booked.
- When both an exact-target budget and a `<dimension>#*` wildcard budget have a dollar limit and the wildcard fires the deny, the emails cite the exact budget's limit.
- A Lambda timeout or crash between notify's threshold claim and the send loses that threshold's email.
- If the `RunningSpend` stream is disabled and re-enabled, remove `enforcementNotifiedSeq` from the current period's rows (see `docs/runbooks/notify.md`), or a new stamp on such a row may not be announced.

## [1.6.0] - 2026-12-17

### Changed

- The period rollover now runs a second pass 10 minutes after each boundary, one new EventBridge Scheduler schedule per window (`<stage>-bbg-period-rollover-<window>-recheck`). It releases a deny for a spend row that the `byPeriod` index had not yet listed when the first pass ran. Both passes are idempotent.
- The meter now fails its invocation when a DynamoDB call fails or IAM throttles its role lookup, instead of logging the error and returning. Lambda retries the invocation, and after its retries the event goes to the metering dead-letter queue, so the spend is not lost. A replayed request is refused by its `MeterDedup` markers, now including one per request and target that depends on neither the principal key nor its budget window, so a replay keyed differently is not counted again. Expect Lambda `Errors` on the meter during throttling.
- The meter's role now has `iam:GetRole` on roles in its own account, to read a role's IAM path. In a multi-account deployment, the member StackSet adds the same permission to each member's `bbg-meter-reader` role, and the home meter reads member role paths through that role.
- `IdentityCache` rows now last 15 days instead of 1 hour.
- New metrics: `MeterIdentityKeyFallback` counts spend keyed without the role path because the role could not be read, and `EnforcementPolicyDiscardFailed` counts deny policies enforcement could not delete.

### Fixed

- A deny is now attached on a stream retry after an invocation timed out between stamping the spend row and attaching the deny. Before, the retry found its own stamp, skipped the attach, and the principal stayed unblocked with no alarm.
- Spend for a role with an IAM path, or for an IAM Identity Center permission-set role, now lands on the same key as its budget when the invocation log arrives before CloudTrail. Before, that spend was keyed under the role name without its path and missed the budget. If the role cannot be read (for example, a member account whose `bbg-meter-reader` role has not been updated yet), the spend is keyed without the path as before and counted in `MeterIdentityKeyFallback`.
- When the invocation log arrives before CloudTrail, the per-user `sso-user` and `sourceIdentity` spend rows are now written once the identity arrives. Before, only the role row was written, so those budgets missed the request.
- A parked invocation log is no longer lost when the identity-cache function's read of it fails, when the drain of it fails, or when CloudTrail lands between the meter's identity lookup and its park. The functions now read each other's rows with consistent reads and fail the invocation for a retry instead of dropping the spend. A parked row whose drain fails is kept for 15 days, so a redrive from the metering dead-letter queue still finds it.
- An invocation log that reaches the meter up to 15 days after its CloudTrail event (a retry, or a redrive within the dead-letter queue's 14-day retention) is now metered. Before, the cached identity was gone after 1 hour and the spend was dropped.
- The period rollover now releases a deny that enforcement attached just before the boundary. Before, a stale `byPeriod` index could show the row without its stamp, or not list it, and the deny stayed attached in the new period with no alarm.
- The period rollover now removes a deny that enforcement's in-flight attach attached after the rollover listed the policy's users and roles. It lists and detaches again before it deletes the policy.
- Enforcement no longer retries a throttled deny attach once the period has closed. When the period closes, or the stamp write fails, while a deny is being applied, enforcement now deletes the `bbg-deny-*` policy it created instead of leaving it unattached in IAM. A policy it did not create may be another spend row's deny, so it is left in place.

## [1.5.0] - 2026-12-17

### Security

- Updated `vite` to 8.3.8 to resolve a critical advisory in its development server: when the dev server is exposed to the network, a remote request could run code on the developer's machine. Vite only builds the web app and runs its local dev server; it is not part of a deployment. No configuration or operator action is needed.
- Updated `semver` to 7.8.6 and 5.7.3 to resolve a denial-of-service advisory in its version-range parsing, where a crafted range string could take a long time to parse. Both copies come from the AWS X-Ray SDK that the Lambda functions' tracer uses, which only compares the Node.js and AWS SDK versions against fixed minimums. No configuration or operator action is needed.

### Fixed

- Amazon Ergo 1.0 now gets its AWS Price List rates. The Price List names it "Amazon Ergo 1.0" while Bedrock lists it as "Ergo 1.0", so the daily pricing refresh found no match, left the model unpriced, and raised the pricing-gap alarm. Usage before the next refresh after this update is not repriced.
- A released deny now stays released. After the period rollover or the admin Release button removed a deny, the write that cleared its record reached the enforcement function as a spend update, and the same deny was re-created and attached again within seconds without any new spend. A principal denied when a period ended stayed denied into the next period, and Release reported success while the principal stayed blocked. A released principal who is still over budget is denied again when their next request is metered.
- Usage that is logged after its period has ended no longer attaches a deny for that closed period. The rollover had already run for it and never revisits it, so such a deny stayed attached in later periods until an admin released it. The late usage is still recorded against its own period, and each skipped deny counts in the new `EnforcementSkippedClosedPeriod` metric.
- The period rollover now finishes cleaning up a deny whose policy an earlier run already deleted. Before, every rerun failed on the missing policy and kept the record of it, and the admin Release for that budget then returned an error. Release also succeeds when the policy it would remove is already gone.
- The admin Release button now removes every deny recorded for the budget. When an older period still had a deny left over from a failed rollover, Release removed only that one, reported success, and left the current deny in place.
- The admin activity feed no longer drops the oldest day of the selected window when a page runs out of lookups on that day, including with a type filter; it returns a cursor to the rest of that day. A one-day view requested at UTC midnight also no longer pages back without end through days outside the window.

## [1.4.10] - 2026-12-11

### Security

- Updated the AWS CDK library (`aws-cdk-lib`) to 2.279.0, which bundles `minimatch` 11.0.12, to resolve a low-severity advisory in `minimatch`'s shared pattern cache: a crafted options object could change whether later, unrelated matches of the same pattern ignore letter case. The CDK uses `minimatch` only while it synthesizes and packages a deployment; it is not part of the deployed application. No configuration or operator action is needed.

## [1.4.9] - 2026-12-04

### Security

- Updated `ws` to 8.23.1 to resolve a memory-exhaustion advisory in its automatic replies to WebSocket pings. Only the web app's test environment uses it; it is not part of a deployment.
- Updated `fast-xml-parser` to 5.12.1 to resolve a CPU-exhaustion advisory in its XML validator. It is a dependency of the AWS Amplify storage module, which the web app does not use. No configuration or operator action is needed for either update.

## [1.4.8] - 2026-12-01

### Security

- Updated React Router to 8.5.3 to resolve six advisories. One affects this app: a specially crafted URL path could make route matching use excessive CPU in the browser tab that opens it. The other five affect only React Router's data-router, Framework and React Server Components modes (prototype pollution in its data deserializer, denial of service in server-side route discovery, cross-site scripting in server-rendered redirects, cross-site request forgery in server-side origin checks, and an open redirect in `redirect()`). The web app uses only client-side declarative routing, so those code paths do not run in a deployment. No configuration or operator action is needed.

## [1.4.7] - 2026-11-28

### Added

- Pricing for Kimi K3.1, from its AWS model card: US and India cross-Region rates, the lower Global rate, and the Priority (1.75x) and Flex (0.5x) tiers. It is not yet in the AWS Price List, so before this its usage was metered as unpriced.
- Model-card reviews for GPT-6.2 Astra, GPT-6.2 Sol and GPT-6.1 Terra. The Price List already supplies their Standard rates; the review adds the 272K-token boundary, so requests above it bill at the published long-context rates instead of the short-context ones. GPT-6.2 Astra's Ultrafast tier is priced at 3x Standard through February 28, 2027 and 6x from March 1, 2027; the daily pricing refresh switches it automatically.
- A long-context boundary for Claude Haiku 5.5 (prompts over 100,000 tokens), so its long-context rates from the Price List apply.

### Fixed

- Usage through inference profiles named `jp.`, `au.`, `ca.` or `us-gov.` now prices as the base model and counts toward that model's budgets. Before, it was metered as unpriced under the profile id.
- Long-context Price List SKUs spelled `long-ctx` are treated as a long-context tier instead of competing with the Standard rate.

## [1.4.6] - 2026-11-28

### Fixed

- The meter no longer stops counting spend for a busy principal and model. It kept every request ID on the spend row, so after about 11,000 requests in one period the row reached DynamoDB's 400 KB item limit. From then on every update to that row failed, the usage was not counted, and budgets on it stopped advancing. Replay protection now lives in a new `MeterDedup` table, one marker per spend row and request with a 35-day TTL, written in the same transaction as the spend update. Existing rows drop their request-ID sets on their next update, which also makes each spend write much cheaper. Usage that was dropped before the upgrade is not restored. The deployment creates the table; no configuration or operator action is needed.
- My spend, the admin spend dashboard, both spend trends, and releasing an active deny now read every DynamoDB page. They read only the first 1 MB, so once the spend table grew past that they could show part of a month's spend or none of it.

## [1.4.5] - 2026-11-24

### Security

- Updated `aws-cdk-lib` to 2.278.0 to resolve a denial-of-service advisory in its bundled `minimatch`, which CDK uses to match asset file patterns while the app synthesizes. It is not part of the deployed functions or the web app. The CDK CLI is updated to 2.1149.0 to match, because the new library writes a newer cloud assembly format. The `npx cdk` commands in the README use the CLI pinned in this repository, so no configuration or operator action is needed.

## [1.4.4] - 2026-11-24

### Security

- Updated `fast-xml-parser` to 5.12.0 to resolve a CPU-exhaustion advisory when parsing unterminated tags. It is a dependency of the AWS Amplify storage module, which the web app does not use. No configuration or operator action is needed.

## [1.4.3] - 2026-10-28

### Security

- Updated Vite to 8.3.5 and Vitest to 4.1.12 to resolve advisories in the development server and test runner, including file exposure outside `server.fs.allow` and unauthenticated mock registration. These packages are used only for local development, tests, and building the web app; no configuration or operator action is needed.

## [1.4.2] - 2026-10-11

### Fixed

- Pricing refreshes now cover GPT-6.1 Sol, GPT-6 Sol, GPT-6 Luna, GLM 5.3, and the older GPT-5.4/5.5 models using reviewed AWS prices when catalog SKUs are unavailable. Sol 6.1's distinct cache-read rate and documented Ultrafast pricing are preserved.
- Catalog refreshes retain Astra's long-context and global-routing prices instead of replacing them with short-context rates. Documented Ultrafast pricing remains available when catalog prices take precedence.
- Nova 2.5 Sonic pricing is recognized when the catalog spells the token unit `1k tokens`. Reviewed fallback prices have been revalidated, and the obsolete inferred India surcharge for GPT-5.6 Terra/Luna has been removed.

### Security

- Updated CDK and source-map tooling to resolve denial-of-service advisories in bundled `brace-expansion` and `source-map-js`.

## [1.4.1] - 2026-09-21

### Fixed

- Weekly, daily, and five-hour budgets now generate valid IAM deny policy names, so budget breaches can block further calls. Monthly policy names and stored budget period keys are unchanged.
- The Budgets page now loads current spend for each budget's reset window, showing non-monthly enforcement status and the Release action instead of incorrectly displaying monthly spend or zero.

## [1.4.0] - 2026-09-11

### Added

- Pricing coverage for Astra, Grok 4.6, Nova Reel, and Stability image services. Reviewed AWS website fallbacks include cache-write rates and routing/context tiers for frontier OpenAI models.
- Image and video usage accounting, including Standard/HD rates and billable duration for Luma Ray v2. Physical media duration is preserved, and unsupported billing metadata remains visibly unpriced.
- Alarms for missing usage on successful requests and stale reviewed prices, plus a metric for CUR charges without caller attribution. Failed requests without usage and zero-valued streaming start records are excluded from missing-usage alerts.
- Audited, idempotent historical spend-repair tooling that preserves request guards and records effective correction timestamps.

### Fixed

- CUR reconciliation retains charges without caller identity and compares affected models at account/model scope, including attributed rows for the same model.
- Pricing refreshes preserve operator overrides and reload offer files on warm Lambda runs. Pricing alarms follow the daily refresh cadence, and application metrics are isolated by stage.
- Partial pricing gaps remain visible, unpriced alerts count primary invocations once, and the ledger preserves media usage and correction timestamps.

### Security

- Updated Vitest and its mocker, fflate, brace-expansion, and nanoid to patched versions, including the CDK dependency update needed for its bundled brace-expansion.

## [1.3.1] - 2026-08-20

### Fixed
- **The README never documented the pre-deployment readiness audit.** The capability has shipped since `v1.0.0` — `lambda/python/readiness/` plus the web app's **Readiness** page (one-click account or Org-wide audit: Bedrock-capable principals, CloudTrail activity, tag coverage, 90-day spend → an explainable GREEN / YELLOW / RED Tier-1 verdict with HTML/CSV reports and a generated `setup-tier1.sh`) — but had no feature bullet, no page-list entry, and no UI-tour mention, so it was effectively invisible to anyone browsing the repo. The README now carries all three. Docs only; no behaviour change.

## [1.3.0] - 2026-08-20

### Fixed
- **The reconciler double-counted profile-routed spend.** Its meter-side query summed ALL spend targets, but the meter writes the SAME dollars to a `profile#<arn>` row alongside every `model#` row when an inference profile is used (so admins can budget either dimension) — inflating the meter side by exactly the profile-routed share and producing phantom reconciliation drift proportional to how much of your traffic goes through inference profiles. The query now sums `model#` targets only. All prior releases are affected (the earlier RunningSpend-scan implementation had the same blind spot).
- **`global.`-routed traffic was metered at the regional rate.** AWS bills Global routing at its own SKUs (`*_Global` / `*-global-standard`), and the rate genuinely differs — the Anthropic frontier lineup (Opus 5, Opus 4.8, Fable 5) bills Global ~9% *below* regional (e.g. Opus 5 input $0.005 vs $0.0055/1K), so `global.` inference-profile users were over-metered. Routing mode is now part of the pricing path: `routingModeOf` extracts the prefix, `PricingRow.routingDimensions[mode]` carries the mode's rates (populated automatically by the pricing-refresher from global-variant SKUs, which previously could only gap-fill), and `computeCost` prefers them over regional dimensions. The spend TARGET stays keyed by the bare model id, so existing budgets are unaffected. Historical ledger rows keep their as-metered values until the period rolls.
- **`scripts/oss-prep.sh` scrub was macOS-only.** Its in-place `sed -i ''` calls are BSD syntax; GNU sed treats the `''` as the script and errors — swallowed by the call sites' stderr redirect, so on Linux the scrub replaced nothing while appearing to succeed. In-place edits now detect the sed dialect once and work on both. (`selftest` catches this class of failure; run it before every release.)

### Changed
- **CUR reconciliation is now watermarked and compares the Athena ledger, not RunningSpend.** The reconciler windows BOTH sides of the meter-vs-CUR comparison to bill-complete days (`now − 72h`, override `RECONCILE_WATERMARK_HOURS`), eliminating the phantom "drift" that CUR ingestion lag produces for any active principal: the base CUR export lags usage by 8–24h, and Marketplace-billed model SKUs (the entire Anthropic Claude lineup) were observed settling later than 48h — hence the 72h default. The meter side now reads the S3/Athena invocation ledger (windowable by `recordedat`) instead of the RunningSpend DynamoDB table (month-running totals, unwindowable). The reconciler Lambda loses the `RUNNING_SPEND_TABLE` env var and its DynamoDB read grant, and gains `LEDGER_DATABASE`/`LEDGER_TABLE` plus read access to the ledger bucket. Its manual-invoke payload accepts an optional `watermark` (ISO-8601) alongside `period`.
- **`ReconciliationDelta` now carries a `stage` dimension** (`service=bbg, stage=<stagePrefix>`), and each stage's alarm watches its own series. Previously dev's and prod's reconcilers published to the SAME series, so a barely-metering dev install comparing itself against the whole account's CUR held the prod alarm red. Operators with custom dashboards/alarms pinned to the old dimension set (`service=bbg` only) must re-point them; the stack's own alarm and ops dashboard update automatically.
- **The reconciliation alarm is now stage-gated** via `bbg:reconciliationAlarmStages` (default `["prod"]`). In a shared-account dev+prod install the invocation-log subscription belongs to one stage; the other meters a sliver of the traffic while its CUR side sees the whole account, so its reconciliation alarm is structurally meaningless. The metric still publishes on every stage — only the alarm is gated. Single-stage forks deploying only dev should set `["dev"]`.

### Added
- **`ReconciliationUnmeteredSpend` metric** (dashboard-only, per-stage): CUR-billed Bedrock spend for principals the stage's meter has never seen — pre-deployment history, another stage's traffic, or structural bypasses like `bedrock-mantle`. Splitting it out keeps the alarmed `ReconciliationDelta` meaningful: a breach now means the meter and the bill disagree about spend the meter DID see. Charted on the ops dashboard's CUR-reconciliation widget; the reconciler also logs the top-20 unmetered principals and the top-20 per-principal meter/CUR/delta breakdown every run.

## [1.2.0] - 2026-08-18

### Added
- **The OpenAI-compatible Responses and Chat Completions APIs on `bedrock-runtime` are now metered and enforced.** AWS added the OpenAI GPT-5.6 models (Sol, Terra, Luna) to the `bedrock-runtime` endpoint, where inference is a CloudTrail **management** event and Bedrock model invocation logging applies. Verified against live calls: a `Responses` invocation produces an invocation-log record carrying `inputTokenCount`, `outputTokenCount`, `requestId`, and `identity.arn`, plus a CloudTrail event with `eventName: Responses`, `eventCategory: Management` and a matching `requestID`. `Responses` and `ChatCompletions` are now in the EventBridge `eventName` allowlist for the metering stack and for enrolled member accounts. Note these models require a `us.` or `global.` cross-Region inference profile on this endpoint — in-Region inference isn't offered for them — and BBG resolves either profile to the underlying model id for pricing.
- **Identity fallback from the invocation-log record.** When the CloudTrail join misses, the meter now derives the principal from the record's own `identity.arn` instead of parking the row in `PendingMeter` to expire. New `MeterIdentityFromLog` metric makes the fallback visible. The CloudTrail join stays primary because it also yields the SSO user and `sourceIdentity` that per-human enforcement needs.

### Fixed
- **Spend on the Responses API was silently lost.** Because `Responses` wasn't in the `eventName` allowlist, the identity join never happened: the row went to `PendingMeter`, its 1-hour TTL expired, and the spend was never committed — no error, only a `MeterUnjoined` bump. Reproduced end to end before the fix, with the unjoined row observed in the table.
- **Corrected the documented API-surface caveat, which was wrong in three ways.** Coverage follows the **endpoint**, not the model: the README previously said proprietary GPT-5.x spend is "invisible to this sample", which is no longer true on `bedrock-runtime`. It also described Bedrock Runtime inference as a CloudTrail *data* event — it is a **management** event, which is precisely why BBG works. And it understated the permanent gap: some models are `bedrock-mantle`-only (as of 2026-08, xAI Grok 4.3, GPT-5.5, GPT-5.4, and the Claude Mythos family) and cannot be metered by this sample at any configuration.
- **Named the enforcement bypass.** Mantle inference authorizes `bedrock-mantle:CreateInference`, a different IAM service prefix that the `bbg-deny-*` policy's `bedrock:*` actions cannot match — so Mantle is not merely a metering blind spot, a denied principal can still call it. This is now stated in the README rather than implied.
- Corrected a comment in the pricing refresher asserting cross-Region SKUs are "usually higher" than in-Region. That holds for the Anthropic lineup but **not** for OpenAI GPT-5.6, where AWS prices Global *below* in-Region/Geo. SKU precedence is unchanged and still correct; the comment now warns that routing mode must become part of the pricing key if AWS publishes GPT-5.6 SKUs, since `stripCrisPrefix` currently collapses `global.` into the bare model id.

## [1.1.1] - 2026-08-16

### Added
- **Fork-update guidance** — a new [Updating to a new release](README.md#-updating-to-a-new-release) section. Because the pipeline deploys from *your* fork, upstream releases don't reach you automatically; taking one is `git fetch upstream --tags && git merge v<version> && git push origin main`, and the push is what redeploys. No `cdk deploy` is needed, since the pipeline self-mutates. Explains why this normally merges cleanly (your settings live in the `/bbg/operator-config` SSM parameter, which overrides `cdk.json` at synth, so a standard install edits no tracked files), and calls out the two things that do conflict if you edit them: `cdk.json` context values, and hand-edited `version` fields in the workspace `package.json` files — which conflict on every release.

### Fixed
- The quickstart and Setup Step 1 cloned `sample-bedrock-spend-budget-guardrails.git`, which is not the published repo name — corrected to `sample-bedrock-spend-budget-guardrails`. Both now also add the `upstream` remote, so a later update is two commands rather than a hunt for the right URL.
- Prerequisites said only "a GitHub fork of this repo"; it now says why (you control when you take a release) and links the update path.

## [1.1.0] - 2026-08-16

### Added
- **One-command first-time install** — `./scripts/install.sh --github-owner <owner> --email you@example.com` replaces Setup Steps 1–5. It runs preflight checks, bootstraps CDK in **both** required regions, writes `/bbg/operator-config`, creates the GitHub connection, deploys the pipeline, watches it to green, seeds the Cognito admin user, and prints the sign-in URL plus a one-time generated password. Every step detects existing state, so a failure partway through (or stopping at the browser step) just needs the same command again — it resumes rather than starting over. One step still needs a human: a CodeConnections connection is created `PENDING` and there is no API to authorize it, so the script prints and opens the console link and polls until it flips to `AVAILABLE`. Preflight deliberately front-loads the failures that otherwise surface 20+ minutes into a deploy: a fork GitHub can't confirm (the top cause of a Source-stage failure), `--github-owner aws-samples` (a pipeline there can never be triggered by your pushes), missing Bedrock model access (deploys fine, meters nothing), and Node < 20. `--skip-fork-check` covers private forks, which 404 to an anonymous probe.

### Changed
- `scripts/bootstrap.sh` now bootstraps **`us-east-1` as well as the home region**. It only ever did the home region, which set operators up for the confusing `Invalid principal in policy` failure the README warns about — the CloudFront WAF WebACL and any ACM certificate are CloudFront-scoped and can only live in `us-east-1`, so a support stack is created there even for a single-region install. For a full install it now points at `install.sh`.

### Fixed
- **Re-installing a stage over retained resources now explains itself.** BBG gives the spend ledger, audit tables, and log buckets `RETAIN` deletion policies on purpose, so billing history survives a teardown — which means re-deploying the **same** stage collides with the survivors, and CloudFormation surfaces it only as a generic `AWS::EarlyValidation::ResourceExistenceCheck` hook failure. The installer now names the three resource classes involved (S3 buckets, DynamoDB tables, Bedrock invocation log groups) and prints the commands to inspect and clear them, or suggests deploying a different `--stage`.

## [1.0.0] - 2026-08-15

Initial public release. `1.0.0` rather than `0.x` because the metering → budget → enforcement loop and the multi-account/multi-region topology are complete and have run continuously in a real AWS account; the version signals a stable public surface, not a preview. Published after an AWS Public Content Security Review and a full threat model.

### What's in it

Bedrock Budget Guard meters Amazon Bedrock spend per IAM principal per model in near real time, and enforces budgets by attaching customer-managed IAM Deny policies to the principal that overspent. See the [README](README.md) for the full feature list and [`docs/`](docs/) for per-topic guides and operational runbooks.

- **Near-real-time metering and enforcement** — Bedrock invocation logs to a metered `RunningSpend` row to an attached `bbg-deny-*` policy, p95 under 30 seconds. Works for IAM users, IAM roles, SSO `AWSReservedSSO_*` identities, and Bedrock Agents (single and multi-agent); no SDK shims required.
- **Multi-dimensional pricing** — tokens (input / output / cache read / cache write / embed), images, video seconds, audio seconds, and search units. Each model bills on the dimensions it actually charges for; budgets cap aggregate USD across all of them. Rates are refreshed daily from the AWS Price List.
- **Hierarchical custom pricing discounts** — meter at your negotiated rate rather than list price, with discounts authored at account, OU, or org scope and most-specific-wins precedence.
- **Budget windows, thresholds, and rate limits** — monthly / weekly / daily / 5-hour windows, multi-threshold warn-and-block ladders, an optional default-deny baseline for unbudgeted principals, and RPM/TPM limits that catch a runaway agent loop within a minute instead of after the dollars are spent.
- **Multi-account and Org-wide enrollment** — a point-and-click enrollment page with per-account, per-OU, and whole-org paths via CloudFormation StackSets, plus per-account admin scope claims so one install can serve multiple delegated admins.
- **Operator surfaces** — a dark-mode-first Cloudscape single-page app (spend dashboards, budgets, identities, pricing, Athena-backed reports), a durable ~365-day per-principal activity log, an admin audit log, threshold and enforcement email notifications, and optional CUR 2.0 reconciliation that alarms on drift between the meter and the bill.
- **Deploys as a self-mutating CDK Pipeline** — push to `main` triggers Build → UpdatePipeline → Assets → Dev → Prod, with WAFv2, AWS Config, CloudWatch dashboards and alarms, X-Ray tracing, and a Synthetics canary. Passkey / WebAuthn is the first factor for sign-in; a custom domain is optional.

### Known scope limits

- **Bedrock Runtime only, not Mantle.** BBG meters and enforces the `bedrock-runtime` / `bedrock-agent-runtime` / `bedrock` API surface. Traffic on Bedrock's **Mantle** endpoint (the OpenAI-compatible Responses API) is **not** covered, and this is not a filter that can simply be widened: Mantle has its own CloudTrail `eventSource`, logs inference as a `CreateInference` **data** event, and bypasses model-invocation logging, so token counts never reach the log group the meter reads. Practical effect: open-weight `openai.gpt-oss-*` models are fully metered; proprietary GPT-5.x served over Mantle is not. See [API-surface coverage](README.md#api-surface-coverage--bedrock-runtime-only-not-mantle).
- **Two models are intentionally unpriced.** `amazon.nova-reel-v1:0` and `v1:1` bill per generated video, a unit the meter has no counter for. Every other live model in the metered regions resolves a rate; a non-zero `PricingGapCount` means a name-join bug, not AWS lagging.
- **CUR reconciliation is opt-in** and requires you to activate the `iamPrincipal` cost-allocation tag. It is not needed for metering or enforcement.
- **Principals BBG cannot attribute to an identity are alert-only.** `GetFederationToken` users and `principal#unknown` callers are surfaced through the `EnforcementUnattachable` alarm rather than denied.

[Unreleased]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/compare/v2.7.1...HEAD
[2.7.1]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v2.7.1
[2.7.0]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v2.7.0
[2.6.1]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v2.6.1
[2.6.0]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v2.6.0
[2.5.0]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v2.5.0
[2.4.0]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v2.4.0
[2.3.0]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v2.3.0
[2.2.1]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v2.2.1
[2.2.0]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v2.2.0
[2.1.0]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v2.1.0
[2.0.0]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v2.0.0
[1.9.0]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.9.0
[1.8.0]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.8.0
[1.7.0]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.7.0
[1.6.0]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.6.0
[1.5.0]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.5.0
[1.4.10]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.4.10
[1.4.9]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.4.9
[1.4.8]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.4.8
[1.4.7]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.4.7
[1.4.6]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.4.6
[1.4.5]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.4.5
[1.4.4]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.4.4
[1.4.3]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.4.3
[1.4.2]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.4.2
[1.4.1]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.4.1
[1.4.0]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.4.0
[1.3.1]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.3.1
[1.3.0]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.3.0
[1.2.0]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.2.0
[1.1.1]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.1.1
[1.1.0]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.1.0
[1.0.0]: https://github.com/aws-samples/sample-bedrock-spend-budget-guardrails/releases/tag/v1.0.0
