# Parallel enforcement: near real-time meter + AWS Budgets Actions

> **Status: turned off (v2.0.0).** The CUR + AWS Budgets Action channel doesn't block spend yet, because AWS's IAM-principal cost tags work differently from what it assumed. The guard's own meter still enforces every budget. `bbg:enableBudgetsAction` no longer turns it on, and an install that had it on gets it turned off on upgrade: `BudgetsActionStack` stays, with its stream mapping disabled (see [Upgrading from an install that had it on](#upgrading-from-an-install-that-had-it-on)). The code stays for a redesign that will ship only after a live test shows a real deny.

## Why it is off

The channel mirrored each budget row to an AWS Budget filtered on the cost-allocation tag `user:iamPrincipal$<principal ARN>`. No such tag exists in billing data. AWS's [IAM-principal cost allocation](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/iam-principal-cost-allocation.html) records the caller ARN in the CUR 2.0 column `line_item_iam_principal`, and its cost-allocation tags are the principal's own IAM tags: "IAM principal tags appear with the prefix `iamPrincipal/` followed by your tag key", for example `iamPrincipal/department`. A filter on a tag keyed `iamPrincipal` holding the ARN matches no billed spend, so the AWS Budget stays at $0 and its deny never attaches. A control that can never fire is worse than none, because operators think they're covered.

The redesign tags each principal with a unique IAM tag and filters the AWS Budget on `iamPrincipal/<key>$<value>`. It ships only after a live CUR test shows AWS Budgets attaching a real deny.

## How the channel works (for the redesign)

| | Real-time channel (default) | CUR + Budgets channel (off) |
|---|---|---|
| Trigger | DynamoDB stream on `RunningSpend` | AWS Budgets evaluation on billing data |
| Latency to deny | sub-30s p95 | AWS Budgets data "is updated up to three times a day", 8–12 hours apart ([docs](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-managing-costs.html)) |
| Budget windows | monthly, weekly, daily, 5h | monthly only |
| IAM policy prefix | `bbg-deny-<hash>-<period>` | `bbg-deny-cur-<hash>-<month>` |
| Consumer Lambda | `enforcement` (in `EnforcementStack`) | `budgets-action-sync` (in `BudgetsActionStack`) |
| Stack | always deployed | not deployed; while `bbg:enableBudgetsAction` is on, kept with its stream mapping disabled |
| Who attaches the deny | the `enforcement` Lambda, which stamps the spend row | AWS Budgets itself; no spend row carries it |
| Who releases it | `period-rollover` (stamped rows) and `POST /admin/budget/release` | `period-rollover` (the closed month's `bbg-deny-cur-*` by name) and `POST /admin/budget/release` (this month's and last month's) |

Only monthly rows are mirrored. AWS Budgets data lags by more than a 5h window and most of a day, and the CUR deny is named and released per month, so a daily, weekly or 5h breach would deny until the month ends. A non-monthly row gets no AWS Budget, and a mirror an earlier sync made for it (the row was monthly before) is removed. The sync touches only the budget it named for that row (`bbg-<16 hex>-<principal>-<target>`), never any other budget in the account.

When a budget becomes alert-only, or its principal is one AWS Budgets cannot attach a policy to (SSO users, source identities, federated sessions, a principal in another account), the sync removes the budget's Budgets Action and creates no `bbg-deny-cur-*` policy.

A failed stream record fails the sync invocation, so the event source retries it (bisecting the batch) and then sends the failed batch's details (shard and sequence range) to `<stage>-bbg-budgets-action-sync-dlq`. The record itself stays readable in the stream for 24 hours; saving the budget row again retries it.

## Before it is turned back on

The kept code has these gaps (tracked with the redesign). Each must be closed, with a test, before the channel is turned back on:

- The Budgets Action names a month's policy (`bbg-deny-cur-<hash>-<YYYY-MM>`) and is re-pointed only when its row syncs, while the monthly rollover deletes the closed month's policy. From the second month, a row nobody edited has an action naming a deleted policy, so it can deny nothing.
- A deny AWS Budgets already attached stays when the row stops denying (deleted, disabled, unlimited, switched to a non-monthly window, made alert-only) until a release or the month's rollover.
- A rate-only budget (`limitUsd` 0 with `rpm`/`tpm`) is mirrored as a $0 AWS Budget with a deny action.
- The AWS Budget is filtered on the principal and Bedrock only, not the row's target or session-tag condition.
- A failed detach of a CUR deny makes `POST /admin/budget/release` return 500 before it releases the real-time denies.
- With no `bbg:notifySenderAddress`, AWS Budgets rejects the action, so every deny record fails into the DLQ.
- The sync's DLQ and `BudgetsActionSyncFailures` have no alarm.
- Budget and policy names carry no stage, so dev and prod in one account share them.
- Every mirrored deny row is an action-enabled AWS Budget, billed $0.10 a day after the first two; with default budgets that grows with the number of principals.
- The Budget itself has no notifications.
- `-c bbg:enableBudgetsAction=true` arrives as the string `'true'`; the enable check must accept it and the boolean.

## "If either fires, the principal is denied"

Both deny policies can sit on the principal at the same time. IAM evaluates an explicit deny in either policy as access denied.

## Policy scope

Both channels use the `bbg-deny-` family of prefixes. The IAM scope guardrail for the enforcement, rollover and API Lambdas is:

```json
{
  "Condition": {
    "ArnEquals": {
      "iam:PolicyARN": "arn:aws:iam::<acct>:policy/bbg-deny-*"
    }
  }
}
```

`bbg-deny-*` matches both `bbg-deny-<hash>` (real-time) and `bbg-deny-cur-<hash>` (Budgets). The `BudgetsActionRole` (the role AWS Budgets assumes to attach a deny) is scoped more tightly, to `bbg-deny-cur-*` only, so it cannot attach a real-time-channel policy. Finding the closed month's CUR denies needs `iam:ListPolicies`, which has no resource-level scope; the rollover role gets it only where the channel is deployed.

## Upgrading from an install that had it on

Upgrading to v2.0.0 turns the channel off even when `bbg:enableBudgetsAction` is `true`, and synth prints a warning that the flag no longer turns it on. The `<stage>-bbg-budgets-action` stack stays deployed, updated so the sync Lambda's stream mapping is disabled: nothing more is mirrored to AWS Budgets. The upgrade needs no action.

The stack is kept, not dropped, for two reasons. CDK never deletes a stack it stops building, so a dropped stack would keep running its old sync. And `<stage>-bbg-data` exports the Budgets table's stream ARN only for this stack; CloudFormation refuses to remove an export while another stack imports it, so dropping the stack from the app would fail the data stack's update.

To remove the channel completely, in this order (each stage, for example `dev` and `prod`):

```bash
# 1. Remove bbg:enableBudgetsAction from SSM operator-config (or from cdk.json,
#    committed but not pushed), and do not deploy yet. Then delete the stack (its DLQ never received anything;
#    the sync's log group is retained and can be deleted by hand).
aws cloudformation delete-stack --stack-name <stage>-bbg-budgets-action
aws cloudformation wait stack-delete-complete --stack-name <stage>-bbg-budgets-action

# 2. Deploy (Release Change in the pipeline, or cdk deploy). The data stack
#    drops the export nobody imports any more.
```

Make step 2 the very next deploy: a deploy between the two steps with the key still on re-creates the stack, and a deploy with the key off while the stack still exists fails the data stack's update, because CloudFormation does not remove an export that another stack imports. CloudFormation rolls that update back; deleting the stack and deploying again fixes it.

Nothing the channel made could have blocked anyone, because its budgets matched no spend, but the objects it made in AWS Budgets and IAM are not in CloudFormation and stay behind, and AWS Budgets bills $0.10 a day for each action-enabled budget after the first two. Remove them once v2.0.0 or later is deployed (its sync no longer runs, so nothing re-creates them). In an account that holds both dev and prod, these commands remove both stages' objects:

```bash
ACCT=<home account id>

# The sync's budgets are named bbg-<16 hex>-...; this pattern leaves any
# other budget whose name merely starts with "bbg-" alone.
for b in $(aws budgets describe-budgets --account-id "$ACCT" \
             --query 'Budgets[].BudgetName' --output text | tr '\t' '\n' \
           | grep -E '^bbg-[0-9a-f]{16}-'); do
  for a in $(aws budgets describe-budget-actions-for-budget --account-id "$ACCT" --budget-name "$b" \
               --query 'Actions[].ActionId' --output text); do
    aws budgets delete-budget-action --account-id "$ACCT" --budget-name "$b" --action-id "$a"
  done
  aws budgets delete-budget --account-id "$ACCT" --budget-name "$b"
done

# The CUR deny policies: detach from anything (expected: nothing), then delete.
for p in $(aws iam list-policies --scope Local \
             --query 'Policies[?starts_with(PolicyName, `bbg-deny-cur-`)].Arn' --output text); do
  for r in $(aws iam list-entities-for-policy --policy-arn "$p" --query 'PolicyRoles[].RoleName' --output text); do
    aws iam detach-role-policy --role-name "$r" --policy-arn "$p"
  done
  for u in $(aws iam list-entities-for-policy --policy-arn "$p" --query 'PolicyUsers[].UserName' --output text); do
    aws iam detach-user-policy --user-name "$u" --policy-arn "$p"
  done
  for v in $(aws iam list-policy-versions --policy-arn "$p" \
               --query 'Versions[?!IsDefaultVersion].VersionId' --output text); do
    aws iam delete-policy-version --policy-arn "$p" --version-id "$v"
  done
  aws iam delete-policy --policy-arn "$p"
done
```

## See also

- [`docs/cur-reconciliation.md`](cur-reconciliation.md) — CUR 2.0 export setup and the `iamPrincipal/*` cost-allocation tags.
- [`docs/runbooks/enforcement.md`](runbooks/enforcement.md) — real-time channel runbook.
- [`docs/runbooks/period-rollover.md`](runbooks/period-rollover.md) — period-end detach.
- [`infra/lib/budgets-action-stack.ts`](../infra/lib/budgets-action-stack.ts) — the channel's stack.
- [`lambda/src/budgets-action-sync/index.ts`](../lambda/src/budgets-action-sync/index.ts) — the sync handler.
