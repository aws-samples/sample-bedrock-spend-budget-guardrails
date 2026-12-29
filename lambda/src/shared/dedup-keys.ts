/**
 * MeterDedup marker keys. The meter writes them with each spend-row commit;
 * the historical repair runner writes the same keys for the requests it
 * books or moves, so a later replay of those requests is not counted again.
 */
/** One marker per spend row and request, so profile and lens rows dedupe independently. */
export const dedupKey = (rowPrincipal: string, sk: string, requestId: string): string =>
  `${rowPrincipal}|${sk}|${requestId}`;

/**
 * Second marker for a primary (role-keyed) row, without the principal or the
 * period. One request belongs to one caller, so a primary row for the same
 * target and request under any other principal key is a replay: the log-ARN
 * key and the CloudTrail key can differ (a role path the meter could not
 * read), and this keeps a replay under the other key from counting the
 * request twice. The period is left out because it follows the row
 * principal's budget window, which can differ between the two keys.
 * shortcut: a request metered before this marker existed has only its row
 * marker, so a cross-key replay of it during the upgrade still counts once
 * more; redelivery windows are hours.
 */
export const primaryDedupKey = (target: string, requestId: string): string =>
  `primary|${target}|${requestId}`;
