/**
 * Self-healing re-check of reviewed prices.
 *
 * Some prices do not come from the AWS Price List: reviewed rates from a
 * Bedrock model card or the Bedrock pricing page (`published-pricing.ts`), and
 * operator overrides. Each daily refresh reads them back from their official
 * source. When the source still says the same, the review date advances. When
 * it says something else, the refresher takes the new price itself and logs
 * the old and new price, the source and the time. One guard keeps a misread
 * from hiding spend: a price that falls below GUARD_FLOOR of the last good
 * price is held (the higher price keeps billing) until a second scheduled read,
 * at least SECOND_READ_GAP_MS later, shows the same new price; every other
 * fall in that read waits with it, and only its rises bill at once. A $0 on
 * the page counts as a misread. When the source
 * cannot be read, the last good price stays and its review date does not move,
 * so `PricingFallbackAge` alarms only after a long run of failed reads.
 *
 * A "fact" is one number a reviewed entry bills by, keyed by where it sits on
 * the page: `std.short.geo.input` is the Standard, short-context, US/Geo CRIS
 * input rate per 1M tokens; `boundary` is the first long-context input token
 * count; `tier.flex` is a service-tier multiplier; `image` is a price per image.
 */
import type { Dimension, DimensionKind } from '../shared/pricing.js';

export type Facts = Record<string, number>;

/** How a reviewed entry is read back from its official AWS page. */
export type SourceRead =
  | { kind: 'card' }
  | { kind: 'tab'; tab: string }
  | { kind: 'row'; label: string };

/**
 * A fall to below 60% of the last good price needs a second read. Price
 * history: no reviewed rate in `published-pricing.ts` fell at any of its four
 * reviews (2026-09-11, 10-11, 11-28, 12-31), and the two operator overrides
 * matched the Price List exactly when first compared (2026-12-31). The misreads
 * this guard is for all fall further: reading the short-context table for the
 * long-context one is 50% (input) to 67% (output) of the price, a cache-read
 * column for the input column is 5-10%, and a per-1K for a per-1M figure 0.1%.
 * A real cut deeper than 40% still lands, one scheduled run later.
 */
export const GUARD_FLOOR = 0.6;
/** "A second scheduled read": the refresh runs daily, so anything under 12 h is the same read. */
export const SECOND_READ_GAP_MS = 12 * 3600_000;

const TOKEN_KEYS: Record<string, DimensionKind> = {
  input: 'inputTokens', cacheWrite: 'cacheWriteTokens', cacheRead: 'cacheReadTokens', output: 'outputTokens',
};
const KEY_OF: Partial<Record<DimensionKind, string>> =
  Object.fromEntries(Object.entries(TOKEN_KEYS).map(([k, v]) => [v, k]));

// Per-1M figures as the pages print them; trims float noise from /1000 and *1000.
const per1M = (pricePerUnit: number): number => Number((pricePerUnit * 1000).toPrecision(12));
const per1K = (v: number): number => Number((v / 1000).toPrecision(12));

type Dims = Partial<Record<DimensionKind, Dimension>>;
/** The part of a reviewed entry the page can confirm. */
export interface ReviewedShape {
  dimensions?: Dims;
  routingDimensions?: Record<string, Dims>;
  contextTiers?: Array<{ minInputTokens: number; dimensions: Dims; routingDimensions?: Record<string, Dims> }>;
  serviceTierMultipliers?: Record<string, number>;
}

const putDims = (facts: Facts, prefix: string, dims: Dims | undefined): void => {
  for (const [kind, dim] of Object.entries(dims ?? {}) as Array<[DimensionKind, Dimension]>) {
    if (kind === 'outputImages') facts.image = dim.pricePerUnit;
    else if (KEY_OF[kind]) facts[`${prefix}.${KEY_OF[kind]}`] = per1M(dim.pricePerUnit);
  }
};

/** Every number a reviewed entry bills by. */
export const factsOf = (entry: ReviewedShape): Facts => {
  const facts: Facts = {};
  putDims(facts, 'std.short.geo', entry.dimensions);
  putDims(facts, 'std.short.global', entry.routingDimensions?.global);
  const tier = entry.contextTiers?.[0];
  if (tier) {
    facts.boundary = tier.minInputTokens;
    putDims(facts, 'std.long.geo', tier.dimensions);
    putDims(facts, 'std.long.global', tier.routingDimensions?.global);
  }
  for (const [name, m] of Object.entries(entry.serviceTierMultipliers ?? {})) facts[`tier.${name}`] = m;
  return facts;
};

const withDims = (facts: Facts, prefix: string, dims: Dims | undefined): Dims | undefined => {
  if (!dims) return dims;
  return Object.fromEntries((Object.entries(dims) as Array<[DimensionKind, Dimension]>).map(([kind, dim]) => {
    const v = kind === 'outputImages' ? facts.image : facts[`${prefix}.${KEY_OF[kind]}`];
    if (v === undefined) return [kind, dim];
    return [kind, { ...dim, pricePerUnit: kind === 'outputImages' ? v : per1K(v) }];
  }));
};

/**
 * The entry with its numbers replaced by `facts`. Shape never changes: a new
 * column on the page is not added here.
 * shortcut: a dimension the page adds (say a first cache-write price) still
 * needs a code review; until then the refresher bills the known dimensions.
 */
export const applyFacts = <T extends ReviewedShape>(entry: T, facts: Facts): T => ({
  ...entry,
  dimensions: withDims(facts, 'std.short.geo', entry.dimensions),
  ...(entry.routingDimensions ? { routingDimensions: {
    ...entry.routingDimensions, global: withDims(facts, 'std.short.global', entry.routingDimensions.global)!,
  } } : {}),
  ...(entry.contextTiers ? { contextTiers: entry.contextTiers.map((t, i) => i > 0 ? t : {
    ...t,
    minInputTokens: facts.boundary ?? t.minInputTokens,
    dimensions: withDims(facts, 'std.long.geo', t.dimensions)!,
    ...(t.routingDimensions ? { routingDimensions: {
      ...t.routingDimensions, global: withDims(facts, 'std.long.global', t.routingDimensions.global)!,
    } } : {}),
  }) } : {}),
  ...(entry.serviceTierMultipliers ? { serviceTierMultipliers: Object.fromEntries(
    Object.entries(entry.serviceTierMultipliers).map(([k, m]) => [k, facts[`tier.${k}`] ?? m]),
  ) } : {}),
});

// ---------------------------------------------------------------------------
// Reading an AWS page
// ---------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", mdash: '—', ndash: '–' };
const decode = (s: string): string => s
  .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
  .replace(/&([a-z]+);/gi, (m, n: string) => ENTITIES[n.toLowerCase()] ?? m);
const textOf = (html: string): string =>
  decode(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const stripCode = (html: string): string =>
  html.replace(/<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>|<!--[\s\S]*?-->/gi, ' ');

interface Table { context: string; rows: string[][] }

/**
 * Tables in page order, each with the headings it sits under (outermost
 * first, so "AWS GovCloud > Short context") and any bold lead line above it.
 */
export const tablesOf = (html: string): Table[] => {
  const tables: Table[] = [];
  const headings: string[] = [];
  let lead = '';
  const re = /<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1>|<p\b[^>]*>\s*<b>([\s\S]*?)<\/b>|<table\b[\s\S]*?<\/table>/gi;
  for (const m of stripCode(html).matchAll(re)) {
    if (m[1]) {
      const level = Number(m[1][1]);
      headings.length = level;
      headings[level - 1] = textOf(m[2]);
      lead = '';
      continue;
    }
    if (m[3] !== undefined) { lead = textOf(m[3]); continue; }
    const context = [...headings.filter(Boolean), lead].filter(Boolean).join(' > ');
    const rows = [...m[0].matchAll(/<tr\b[\s\S]*?<\/tr>/gi)]
      .map((tr) => [...tr[0].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((c) => textOf(c[1])));
    tables.push({ context, rows: rows.filter((r) => r.length > 0) });
  }
  return tables;
};

const money = (cell: string): number | undefined => {
  const m = /\$\s*([0-9][0-9,]*(?:\.[0-9]+)?)/.exec(cell);
  return m ? Number(m[1].replace(/,/g, '')) : undefined;
};
const columnKind = (header: string): string | undefined => {
  const h = header.toLowerCase();
  if (/batch|priority|flex|provisioned/.test(h)) return undefined;
  if (/cache/.test(h) && /write/.test(h)) return 'cacheWrite';
  if (/cache/.test(h) && /read/.test(h)) return 'cacheRead';
  if (/output/.test(h)) return 'output';
  if (/input/.test(h)) return 'input';
  return undefined;
};
const routeOf = (label: string): string | undefined => {
  const l = label.toLowerCase().trim();
  if (/^global\b/.test(l)) return 'global';
  if (/^(?:us\s+geo|geo|us)\s+cris\b/.test(l)) return 'geo';
  if (/\bin-region\b/.test(l)) return 'inRegion';
  return undefined;
};

/** Facts from a page's token price tables. A key two tables disagree on is dropped. */
const tokenFacts = (tables: Table[]): Facts => {
  const found: Facts = {};
  const clash = new Set<string>();
  const put = (key: string, v: number): void => {
    if (found[key] !== undefined && found[key] !== v) clash.add(key);
    found[key] = v;
  };
  for (const t of tables) {
    const ctx = t.context.toLowerCase();
    // Commercial Standard and Ultrafast only; other tiers are multipliers.
    if (/gov|china|eusc|priority|flex|batch|reserved|provisioned/.test(ctx)) continue;
    const tier = /ultrafast/.test(ctx) ? 'ultrafast' : 'std';
    const length = /long[- ]context/.test(ctx) ? 'long' : 'short';
    const cols = (t.rows[0] ?? []).map(columnKind);
    if (!cols.includes('input') && !cols.includes('output')) continue;
    for (const row of t.rows.slice(1)) {
      const route = routeOf(row[0] ?? '');
      if (!route) continue;
      cols.forEach((kind, i) => {
        const v = kind && i > 0 ? money(row[i] ?? '') : undefined;
        if (kind && v !== undefined) put(`${tier}.${length}.${route}.${kind}`, v);
      });
    }
  }
  // In-Region stands in for Geo/US CRIS only where the page lists no Geo row.
  for (const [key, v] of Object.entries(found)) {
    if (!key.includes('.inRegion.')) continue;
    const geo = key.replace('.inRegion.', '.geo.');
    if (found[geo] === undefined) found[geo] = v;
    else if (found[geo] !== v && !clash.has(geo)) clash.add(geo);
    delete found[key];
  }
  for (const key of clash) delete found[key];
  // Ultrafast as one multiplier, only when every Ultrafast cell is the same multiple.
  const ratios = Object.keys(found).filter((k) => k.startsWith('ultrafast.'))
    .map((k) => [found[k], found[k.replace(/^ultrafast\./, 'std.')]] as const)
    .filter(([, std]) => std !== undefined && std > 0)
    .map(([uf, std]) => uf / std!);
  if (ratios.length > 0 && ratios.every((r) => Math.abs(r - ratios[0]) <= 1e-6 * ratios[0])) {
    found['tier.ultrafast'] = Number(ratios[0].toPrecision(6));
  }
  return found;
};

/** Long-context boundary and service-tier multipliers written in the page text. */
const proseFacts = (text: string): Facts => {
  const facts: Facts = {};
  const k = /\((\d[\d,]*)K input tokens or fewer\)/i.exec(text);
  const n = /\b(?:exceeds?|more than|over)\s+(\d[\d,]*)\s+(?:input\s+)?tokens\b/i.exec(text);
  if (k) facts.boundary = Number(k[1].replace(/,/g, '')) * 1000 + 1;
  else if (n) facts.boundary = Number(n[1].replace(/,/g, '')) + 1;
  const tier = (name: string, sign: 1 | -1): number | undefined => {
    const times = new RegExp(`\\b${name}\\b[^.]*?(\\d+(?:\\.\\d+)?)\\s*x\\b`, 'i').exec(text);
    if (times) return Number(times[1]);
    const word = sign > 0 ? 'premium' : 'discount';
    const pct = new RegExp(`\\b${name}\\b[^.]*?(\\d+(?:\\.\\d+)?)\\s*%\\s*${word}`, 'i').exec(text);
    return pct ? Number((1 + sign * Number(pct[1]) / 100).toPrecision(6)) : undefined;
  };
  const priority = tier('Priority', 1);
  const flex = tier('Flex', -1);
  const batch = tier('Batch', -1);
  if (priority !== undefined) facts['tier.priority'] = priority;
  if (flex !== undefined) facts['tier.flex'] = flex;
  if (batch !== undefined) facts['tier.batch'] = batch;
  return facts;
};

/** The HTML of one tab on the Bedrock pricing page, up to the next tab. */
const tabPanel = (html: string, tab: string): string | undefined => {
  const label = tab.toLowerCase();
  for (const li of html.matchAll(/<li\b[^>]*aria-controls="([^"]+)"[^>]*>([\s\S]*?)<\/li>/gi)) {
    if (textOf(li[2]).toLowerCase() !== label) continue;
    const start = html.indexOf(`id="${li[1]}"`);
    if (start < 0) return undefined;
    // The panel's own opening tag carries the class too: look past it.
    const next = html.indexOf('lb-tabs-content-item', html.indexOf('>', start));
    return html.slice(start, next < 0 ? start + 40_000 : next);
  }
  return undefined;
};

/** The price in a table row whose first cell is `label`; undefined if rows disagree. */
const rowPrice = (tables: Table[], label: string): number | undefined => {
  const prices = new Set<number>();
  for (const t of tables) {
    for (const row of t.rows) {
      if ((row[0] ?? '').toLowerCase() !== label.toLowerCase()) continue;
      const v = row.slice(1).map(money).find((x) => x !== undefined);
      if (v !== undefined) prices.add(v);
    }
  }
  return prices.size === 1 ? [...prices][0] : undefined;
};

/** Reads the facts `wanted` from an official page. Keys it cannot find are left out. */
export const readFacts = (html: string, read: SourceRead, wanted: readonly string[]): Facts => {
  let found: Facts;
  if (read.kind === 'row') {
    const v = rowPrice(tablesOf(html), read.label);
    found = v === undefined ? {} : { image: v };
  } else {
    const scope = read.kind === 'tab' ? tabPanel(html, read.tab) : html;
    if (scope === undefined) return {};
    found = { ...proseFacts(textOf(stripCode(scope))), ...tokenFacts(tablesOf(scope)) };
  }
  return Object.fromEntries(wanted.filter((k) => found[k] !== undefined).map((k) => [k, found[k]]));
};

// ---------------------------------------------------------------------------
// Deciding
// ---------------------------------------------------------------------------

export interface PendingPrice { facts: Facts; seenAt: string }
export interface PriceChange { key: string; from: number; to: number }
export interface RecheckDecision {
  outcome: 'verified' | 'changed' | 'held' | 'unreadable';
  facts: Facts;
  verifiedAt: string;
  pending?: PendingPrice;
  changes: PriceChange[];
}

const same = (a: number | undefined, b: number | undefined): boolean =>
  a !== undefined && b !== undefined && Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));
export const sameFacts = (a: Facts, b: Facts): boolean => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((k) => same(a[k], b[k]));
};
/** Review state read back from DynamoDB is checked before use: a bad row must not fail a run. */
export const isFacts = (v: unknown): v is Facts => !!v && typeof v === 'object' && !Array.isArray(v)
  && Object.values(v).every((n) => typeof n === 'number' && Number.isFinite(n));
export const isPending = (v: unknown): v is PendingPrice => !!v && typeof v === 'object'
  && isFacts((v as PendingPrice).facts) && Number.isFinite(Date.parse(String((v as PendingPrice).seenAt)));
export const withoutKeys = (facts: Facts, keys: readonly string[]): Facts =>
  Object.fromEntries(Object.entries(facts).filter(([k]) => !keys.includes(k)));
/** True when the change lowers the bill at all. A later long-context boundary bills fewer tokens at the long rate. */
const lowersBill = ({ key, from, to }: PriceChange): boolean => (key === 'boundary' ? to > from : to < from);
/** True when the change lowers the bill by more than the guard allows. */
const fallsPastGuard = ({ key, from, to }: PriceChange): boolean =>
  // A later long-context boundary bills fewer tokens at the long rate.
  key === 'boundary' ? to > 0 && from / to < GUARD_FLOOR : from > 0 && to / from < GUARD_FLOOR;

/**
 * What to bill after one read of the official source.
 *
 * `missing`: how a key absent from `live` counts. `'unreadable'` (reviewed
 * website rates: the page must show every number) or `'zero'` (an override
 * compared with the Price List: a rate the Price List drops is a fall to 0).
 * With `'zero'`, keys only `live` has are new charges.
 */
export const decide = (
  last: { facts: Facts; verifiedAt: string },
  live: Facts | undefined,
  pending: PendingPrice | undefined,
  now: string,
  missing: 'unreadable' | 'zero' = 'unreadable',
): RecheckDecision => {
  const keep = { facts: last.facts, verifiedAt: last.verifiedAt, changes: [] as PriceChange[] };
  const keys = missing === 'zero'
    ? [...new Set([...Object.keys(last.facts), ...Object.keys(live ?? {})])] : Object.keys(last.facts);
  const value = (f: Facts | undefined, k: string): number | undefined =>
    f?.[k] ?? (missing === 'zero' && f ? 0 : undefined);
  // A page never prints a $0 price for a reviewed rate: a 0 there is a misread.
  const readable = live !== undefined && keys.length > 0 && keys.every((k) => {
    const v = value(live, k);
    return v !== undefined && Number.isFinite(v) && (missing === 'zero' ? v >= 0 : v > 0);
  });
  if (!readable) return { outcome: 'unreadable', ...keep, ...(pending ? { pending } : {}) };
  const next: Facts = Object.fromEntries(keys.map((k) => [k, value(live, k)!]));
  const changes = keys.filter((k) => !same(value(last.facts, k), next[k]))
    .map((k) => ({ key: k, from: value(last.facts, k) ?? 0, to: next[k] }));
  if (changes.length === 0) return { outcome: 'verified', facts: last.facts, verifiedAt: now, changes };
  const past = changes.filter(fallsPastGuard).map((c) => c.key);
  if (past.length === 0) return { outcome: 'changed', facts: next, verifiedAt: now, changes };
  const confirmed = pending && sameFacts(pending.facts, next)
    && Date.parse(now) - Date.parse(pending.seenAt) >= SECOND_READ_GAP_MS;
  if (confirmed) return { outcome: 'changed', facts: next, verifiedAt: now, changes };
  const seenAt = pending && sameFacts(pending.facts, next) ? pending.seenAt : now;
  // A read with a fall past the guard may be a misread (a long/short context
  // swap lowers input to 50% and output to 67%): every fall in it waits, and
  // only its rises bill now.
  const facts: Facts = { ...next };
  for (const c of changes.filter(lowersBill)) {
    if (last.facts[c.key] === undefined) delete facts[c.key];
    else facts[c.key] = last.facts[c.key];
  }
  return { outcome: 'held', facts, verifiedAt: last.verifiedAt, changes, pending: { facts: next, seenAt } };
};
