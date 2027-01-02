import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

/**
 * Self-healing reviewed prices. Each daily refresh reads every reviewed
 * website price back from its AWS page:
 *
 *   - the page still says the same: the review date advances, so
 *     PricingFallbackAge does not grow just because time passed;
 *   - the price went up, or down by less than the guard: the new price bills
 *     from this run, and the old and new prices are logged;
 *   - the price fell past the guard: the higher price keeps billing until a
 *     second scheduled read at least 12 hours later shows the same new price;
 *   - the page cannot be read: the last good price stays and its review date
 *     does not move.
 */
const page = (name: string): string =>
  readFileSync(new URL(`./fixtures/pricing/pages/${name}`, import.meta.url), 'utf8');

beforeAll(() => {
  process.env.PRICING_TABLE = 'test-pricing';
  process.env.METERED_REGIONS = 'us-east-1';
});

vi.mock('@aws-sdk/client-pricing', () => ({
  PricingClient: vi.fn().mockImplementation(function () { return { send: vi.fn(async () => ({ PriceList: [] })) }; }),
  GetProductsCommand: class { constructor(public readonly input: unknown) {} },
}));
const bedrockSendMock = vi.fn();
vi.mock('@aws-sdk/client-bedrock', () => ({
  BedrockClient: vi.fn().mockImplementation(function () { return { send: bedrockSendMock }; }),
  ListFoundationModelsCommand: class { constructor(public readonly input: unknown) {} },
}));
vi.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: vi.fn().mockImplementation(function () { return {}; }),
}));
const ddbSendMock = vi.fn();
vi.mock('@aws-sdk/lib-dynamodb', () => {
  class FakeCommand { constructor(public readonly input: unknown) {} }
  return {
    DynamoDBDocumentClient: { from: () => ({ send: (cmd: unknown) => ddbSendMock(cmd) }) },
    PutCommand: class extends FakeCommand { readonly _kind = 'PutCommand'; },
    ScanCommand: class extends FakeCommand { readonly _kind = 'ScanCommand'; },
    GetCommand: class extends FakeCommand { readonly _kind = 'GetCommand'; },
    UpdateCommand: class extends FakeCommand { readonly _kind = 'UpdateCommand'; },
  };
});
// No Price List SKUs: Kimi K3.2 Flash bills from its reviewed card.
vi.mock('../src/pricing-refresher/bulk-offer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/pricing-refresher/bulk-offer.js')>()),
  loadRegionOfferSkus: vi.fn(async () => []),
}));
const mockFetchPage = vi.fn();
vi.mock('../src/pricing-refresher/source-page.js', () => ({
  fetchSourcePage: (url: string) => mockFetchPage(url),
}));
const mockWarn = vi.fn();
const mockMetrics: Array<{ name: string; value: number }> = [];
vi.mock('../src/shared/powertools.js', async () => {
  const real = await vi.importActual<typeof import('@aws-lambda-powertools/metrics')>('@aws-lambda-powertools/metrics');
  return {
    logger: { info: vi.fn(), warn: (...a: unknown[]) => mockWarn(...a), error: vi.fn(), debug: vi.fn() },
    metrics: {
      addMetric: (name: string, _unit: string, value: number) => mockMetrics.push({ name, value }),
      addDimension: vi.fn(), publishStoredMetrics: vi.fn(),
      singleMetric: () => ({ addDimension: vi.fn(), addMetric: vi.fn() }),
    },
    MetricUnit: real.MetricUnit,
  };
});

const CARD = 'https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-moonshot-ai-kimi-k3-2-flash.html';
const REVIEWED = '2026-12-31T00:00:00.000Z';
/** The live Kimi K3.2 Flash card, with its US CRIS input rate replaced. */
const cardWithUsInput = (usd: string): string => page('card-kimi-k3-2-flash.html').replace('$0.396', usd);

let prevRow: Record<string, unknown> | undefined;
const run = async (html: string | Error) => {
  mockFetchPage.mockImplementation(async (url: string) => {
    expect(url).toBe(CARD);
    if (html instanceof Error) throw html;
    return html;
  });
  const handler = (await import('../src/pricing-refresher/index.js')).handler;
  await handler();
  const put = ddbSendMock.mock.calls.map(([c]) => c)
    .find((c) => c._kind === 'PutCommand' && c.input.Item.model === 'moonshotai.kimi-k3.2-flash');
  return put!.input.Item;
};
const warned = (text: string) => mockWarn.mock.calls.filter(([m]) => String(m).includes(text)).map(([, ctx]) => ctx);

describe('pricing-refresher: self-healing reviewed prices', () => {
  beforeEach(() => {
    ddbSendMock.mockReset();
    mockWarn.mockReset();
    mockMetrics.length = 0;
    prevRow = undefined;
    bedrockSendMock.mockResolvedValue({ modelSummaries: [
      { modelId: 'moonshotai.kimi-k3.2-flash', modelName: 'Kimi K3.2 Flash', providerName: 'Moonshot AI' },
    ] });
    ddbSendMock.mockImplementation(async (c) => {
      if (c._kind === 'GetCommand') return { Item: prevRow };
      return {};
    });
  });

  it('advances the review date when the card still shows the reviewed price', async () => {
    const started = Date.now();
    const row = await run(page('card-kimi-k3-2-flash.html'));
    expect(row.source).toBe('aws-website');
    expect(row.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.000396, 12);
    expect(Date.parse(row.verifiedAt)).toBeGreaterThanOrEqual(started - 1000);
    expect(row.verifiedAgainst).toBe('aws-website');
    expect(row.reviewedFacts['std.short.geo.input']).toBe(0.396);
    expect(row.pendingFacts).toBeUndefined();
  });

  it('takes a higher price at once and logs old price, new price, source and time', async () => {
    const row = await run(cardWithUsInput('$0.50'));
    expect(row.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.0005, 12);
    // Only the number that moved; Global and the other columns keep their rates.
    expect(row.dimensions.outputTokens.pricePerUnit).toBeCloseTo(0.001584, 12);
    expect(row.routingDimensions.global.inputTokens.pricePerUnit).toBeCloseTo(0.00036, 12);
    expect(Date.parse(row.verifiedAt)).toBeGreaterThan(Date.parse(REVIEWED));
    const [log] = warned('Price changed');
    expect(log).toMatchObject({
      modelId: 'moonshotai.kimi-k3.2-flash', source: CARD,
      changes: [{ key: 'std.short.geo.input', old: 0.396, new: 0.5 }],
    });
    expect(Date.parse(log.at)).toBeGreaterThan(Date.parse(REVIEWED));
    expect(mockMetrics).toContainEqual({ name: 'PricingRecheckChanged', value: 1 });
  });

  it('takes a lower price at once when it is within the guard', async () => {
    // $0.30 is 76% of $0.396: above the 60% guard.
    const row = await run(cardWithUsInput('$0.30'));
    expect(row.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.0003, 12);
    expect(row.pendingFacts).toBeUndefined();
    expect(Date.parse(row.verifiedAt)).toBeGreaterThan(Date.parse(REVIEWED));
  });

  it('keeps the higher price for a fall past the guard until a second scheduled read agrees', async () => {
    // $0.10 is 25% of $0.396: past the guard.
    const first = await run(cardWithUsInput('$0.10'));
    expect(first.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.000396, 12);
    expect(first.verifiedAt).toBe(REVIEWED);
    expect(first.pendingFacts.facts['std.short.geo.input']).toBe(0.1);
    expect(warned('fell past the guard')).toHaveLength(1);
    expect(mockMetrics).toContainEqual({ name: 'PricingRecheckHeld', value: 1 });

    // A rerun an hour later is not a second scheduled read.
    ddbSendMock.mockClear();
    prevRow = { ...first, source: 'aws-website',
      pendingFacts: { ...first.pendingFacts, seenAt: new Date(Date.now() - 3600_000).toISOString() } };
    const rerun = await run(cardWithUsInput('$0.10'));
    expect(rerun.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.000396, 12);

    // The next daily read shows the same price: it lands.
    ddbSendMock.mockClear();
    prevRow = { ...first, source: 'aws-website',
      pendingFacts: { ...first.pendingFacts, seenAt: new Date(Date.now() - 13 * 3600_000).toISOString() } };
    const second = await run(cardWithUsInput('$0.10'));
    expect(second.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.0001, 12);
    expect(second.pendingFacts).toBeUndefined();
    expect(Date.parse(second.verifiedAt)).toBeGreaterThan(Date.parse(REVIEWED));
  });

  it('keeps the last good price, not the code rate, when the card cannot be read', async () => {
    // An earlier run took $0.50 from the card.
    const healed = await run(cardWithUsInput('$0.50'));
    ddbSendMock.mockClear();
    mockWarn.mockReset();
    mockMetrics.length = 0;
    prevRow = healed;
    const row = await run(new Error('fetch failed'));
    expect(row.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.0005, 12);
    // The review date does not move, so PricingFallbackAge grows and alarms in time.
    expect(row.verifiedAt).toBe(healed.verifiedAt);
    expect(warned('could not be read')).toHaveLength(1);
    expect(mockMetrics).toContainEqual({ name: 'PricingRecheckUnreadable', value: 1 });
  });

  it('keeps the code rate and its review date when the card is unreadable on the first run', async () => {
    const row = await run(new Error('fetch failed'));
    expect(row.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.000396, 12);
    expect(row.verifiedAt).toBe(REVIEWED);
  });

  it('treats a card whose table changed shape as unreadable', async () => {
    const row = await run(page('card-kimi-k3-2-flash.html').replace(/<table[\s\S]*<\/table>/, '<p>See the pricing page.</p>'));
    expect(row.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.000396, 12);
    expect(row.verifiedAt).toBe(REVIEWED);
  });

  it('treats a $0 price on the card as unreadable, not as a price cut', async () => {
    const row = await run(cardWithUsInput('$0.00'));
    expect(row.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.000396, 12);
    expect(row.verifiedAt).toBe(REVIEWED);
    expect(row.pendingFacts).toBeUndefined();
    expect(mockMetrics).toContainEqual({ name: 'PricingRecheckUnreadable', value: 1 });
  });

  it('bills a rise at once while a fall past the guard in the same read waits', async () => {
    const row = await run(cardWithUsInput('$0.10').replace('$1.584', '$2.00'));
    expect(row.dimensions.outputTokens.pricePerUnit).toBeCloseTo(0.002, 12);
    expect(row.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.000396, 12);
    expect(row.pendingFacts.facts['std.short.geo.input']).toBe(0.1);
    expect(row.verifiedAt).toBe(REVIEWED);
  });

  it('holds every fall in a read with a fall past the guard, and bills only its rises', async () => {
    // A long/short context swap: input reads at 50%, output at 67% (inside the guard on its own).
    const row = await run(cardWithUsInput('$0.198').replace('$1.584', '$1.06').replace('$0.36', '$0.50'));
    expect(row.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.000396, 12);
    expect(row.dimensions.outputTokens.pricePerUnit).toBeCloseTo(0.001584, 12);
    expect(row.routingDimensions.global.inputTokens.pricePerUnit).toBeCloseTo(0.0005, 12);
    expect(row.pendingFacts.facts).toMatchObject({ 'std.short.geo.input': 0.198, 'std.short.geo.output': 1.06 });
    expect(row.verifiedAt).toBe(REVIEWED);
  });

  it('bills a reviewed code price over the row when the code review changed it', async () => {
    // The row was healed to $0.50 while the code said $0.30; the code now says $0.396.
    const { factsOf } = await import('../src/pricing-refresher/price-recheck.js');
    const { reviewedPricingFor } = await import('../src/pricing-refresher/published-pricing.js');
    const code = factsOf(reviewedPricingFor('moonshotai.kimi-k3.2-flash')!);
    prevRow = { model: 'moonshotai.kimi-k3.2-flash', source: 'aws-website', verifiedAt: '2027-01-01T06:00:00.000Z',
      reviewedFacts: { ...code, 'std.short.geo.input': 0.5 }, reviewedBaseline: { ...code, 'std.short.geo.input': 0.3 } };
    const row = await run(new Error('fetch failed'));
    expect(row.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.000396, 12);
    expect(row.verifiedAt).toBe(REVIEWED);
    expect(row.reviewedBaseline).toEqual(code);
  });

  it('ignores a malformed pending price instead of failing the refresh', async () => {
    const { factsOf } = await import('../src/pricing-refresher/price-recheck.js');
    const { reviewedPricingFor } = await import('../src/pricing-refresher/published-pricing.js');
    const code = factsOf(reviewedPricingFor('moonshotai.kimi-k3.2-flash')!);
    prevRow = { model: 'moonshotai.kimi-k3.2-flash', source: 'aws-website', verifiedAt: '2027-01-01T06:00:00.000Z',
      reviewedFacts: code, reviewedBaseline: code, pendingFacts: { seenAt: '2027-01-01T06:00:00.000Z' } };
    const row = await run(cardWithUsInput('$0.10'));
    expect(row.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.000396, 12);
    expect(row.pendingFacts.facts['std.short.geo.input']).toBe(0.1);
  });

  it('keeps a dated multiplier in code: GPT-6.2 Astra Ultrafast bills 6x from 2027-03-01', async () => {
    const ASTRA = 'openai.gpt-6.2-astra';
    const { factsOf } = await import('../src/pricing-refresher/price-recheck.js');
    const { reviewedPricingFor, publishedPricingFor, reviewStateFor } = await import('../src/pricing-refresher/published-pricing.js');
    const { recheckReviewedPrices } = await import('../src/pricing-refresher/index.js');
    // A row a daily read wrote on Feb 28, when the card's tables showed 3x.
    const feb = factsOf(reviewedPricingFor(ASTRA, 'us-east-1', Date.parse('2027-02-28T06:00:00Z'))!);
    expect(feb['tier.ultrafast']).toBe(3);
    prevRow = { model: ASTRA, source: 'aws-website', verifiedAt: '2027-02-28T06:00:00.000Z',
      verifiedAgainst: 'aws-website', reviewedFacts: feb, reviewedBaseline: feb };
    // The card's tables still show 3x on March 2.
    mockFetchPage.mockImplementation(async () => page('card-gpt-6-2-astra.html'));
    await recheckReviewedPrices([ASTRA], '2027-03-02T06:00:00.000Z');
    expect(publishedPricingFor(ASTRA, 'us-east-1')!.serviceTierMultipliers).toEqual({ ultrafast: 6 });
    // The page never stands in for a multiplier the code dates.
    expect(reviewStateFor(ASTRA)!.reviewedFacts['tier.ultrafast']).toBeUndefined();
  });
});

describe('pricing-refresher: an operator override the Price List cannot check', () => {
  const d = (pricePerUnit: number) => ({ unit: '1K tokens', pricePerUnit });
  let override: Record<string, unknown>;
  const overrideAt = (usInput: number): Record<string, unknown> => ({
    model: 'moonshotai.kimi-k3.2-flash', source: 'override', displayName: 'Kimi K3.2 Flash (operator)',
    provider: 'Moonshot AI', notes: 'operator note', fetchedAt: '2026-12-30T20:00:00.000Z',
    verifiedAt: '2026-12-31T01:00:00.000Z', inputPer1k: usInput / 1000, outputPer1k: 0.001584,
    dimensions: { inputTokens: d(usInput / 1000), cacheWriteTokens: d(0.000594), cacheReadTokens: d(0.00000792),
      outputTokens: d(0.001584) },
    routingDimensions: { global: { inputTokens: d(0.00036), cacheWriteTokens: d(0.00054),
      cacheReadTokens: d(0.0000072), outputTokens: d(0.00144) } },
    serviceTierMultipliers: { priority: 1.75, flex: 0.5 },
  });
  const runOverride = async (html: string | Error) => {
    mockFetchPage.mockImplementation(async () => { if (html instanceof Error) throw html; return html; });
    ddbSendMock.mockImplementation(async (c) => {
      if (c._kind === 'PutCommand' && String(c.input.ConditionExpression).includes('<> :override')) {
        throw Object.assign(new Error('operator override'), { name: 'ConditionalCheckFailedException' });
      }
      if (c._kind === 'GetCommand') return { Item: override };
      return {};
    });
    await (await import('../src/pricing-refresher/index.js')).handler();
    const calls = ddbSendMock.mock.calls.map(([c]) => c);
    return {
      updates: calls.filter((c) => c._kind === 'UpdateCommand').map((c) => c.input),
      heals: calls.filter((c) => c._kind === 'PutCommand'
        && String(c.input.ConditionExpression).startsWith('#source = :override AND')).map((c) => c.input),
    };
  };

  beforeEach(() => {
    ddbSendMock.mockReset();
    mockWarn.mockReset();
    mockMetrics.length = 0;
    bedrockSendMock.mockResolvedValue({ modelSummaries: [
      { modelId: 'moonshotai.kimi-k3.2-flash', modelName: 'Kimi K3.2 Flash', providerName: 'Moonshot AI' },
    ] });
  });

  it('stamps verifiedAt from the AWS page when the page shows the override price', async () => {
    override = overrideAt(0.396);
    const { updates, heals } = await runOverride(page('card-kimi-k3-2-flash.html'));
    expect(heals).toEqual([]);
    expect(updates).toHaveLength(1);
    expect(updates[0].UpdateExpression).toBe('SET verifiedAt = :now, verifiedAgainst = :source');
    expect(updates[0].ExpressionAttributeValues[':source']).toBe('aws-website');
    expect(updates[0].ExpressionAttributeValues[':verifiedAt']).toBe('2026-12-31T01:00:00.000Z');
    expect(updates[0].ConditionExpression).toContain('#source = :override');
  });

  it('logs no code-entry price change when the override is what bills', async () => {
    override = overrideAt(0.5);
    const { updates } = await runOverride(cardWithUsInput('$0.50'));
    expect(updates.map((u) => u.ExpressionAttributeValues[':source'])).toEqual(['aws-website']);
    expect(warned('Price changed')).toEqual([]);
  });

  it('takes the AWS page price when it differs, keeping the operator row', async () => {
    override = overrideAt(0.3);
    const { heals } = await runOverride(page('card-kimi-k3-2-flash.html'));
    expect(heals).toHaveLength(1);
    const item = heals[0].Item;
    expect(item.source).toBe('override');
    expect(item.notes).toBe('operator note');
    expect(item.displayName).toBe('Kimi K3.2 Flash (operator)');
    expect(item.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.000396, 12);
    expect(item.inputPer1k).toBeCloseTo(0.000396, 12);
    expect(item.routingDimensions.global.inputTokens.pricePerUnit).toBeCloseTo(0.00036, 12);
    expect(item.verifiedAgainst).toBe('aws-website');
    expect(item.lastPriceChange).toMatchObject({ source: CARD,
      changes: [{ key: 'std.short.geo.input', old: 0.3, new: 0.396 }] });
    expect(heals[0].ExpressionAttributeValues[':verifiedAt']).toBe('2026-12-31T01:00:00.000Z');
  });

  it('leaves the override and its review date alone when the page cannot be read', async () => {
    override = overrideAt(0.396);
    const { updates, heals } = await runOverride(new Error('fetch failed'));
    expect(updates).toEqual([]);
    expect(heals).toEqual([]);
  });
});

describe('price-recheck: reading live AWS pages', () => {
  it.each([
    ['moonshotai.kimi-k3.2-flash', 'card-kimi-k3-2-flash.html'],
    ['openai.gpt-6.2-astra', 'card-gpt-6-2-astra.html'],
    // The GovCloud tables on this card ($2.70 input) must not be read as commercial rates.
    ['openai.gpt-5.6-terra', 'card-gpt-56-terra.html'],
    ['zai.glm-5.3', 'bedrock-pricing-page.html'],
    ['stability.stable-outpaint-v1:0', 'bedrock-pricing-page.html'],
    ['stability.stable-creative-upscale-v1:0', 'bedrock-pricing-page.html'],
  ])('reads every reviewed number of %s from its page', async (modelId, file) => {
    const { reviewedPricingFor, reviewSourceFor } = await import('../src/pricing-refresher/published-pricing.js');
    const { factsOf, readFacts } = await import('../src/pricing-refresher/price-recheck.js');
    const want = factsOf(reviewedPricingFor(modelId, 'us-east-1', Date.parse('2027-01-01T00:00:00Z'))!);
    expect(readFacts(page(file), reviewSourceFor(modelId)!.read, Object.keys(want))).toEqual(want);
  });

  it('reads the Claude Haiku 5.5 long-context boundary from its card', async () => {
    const { readFacts } = await import('../src/pricing-refresher/price-recheck.js');
    expect(readFacts(page('card-claude-haiku-5-5.html'), { kind: 'card' }, ['boundary'])).toEqual({ boundary: 100001 });
  });

  it('reads GPT-6.2 Astra Ultrafast as 3x from its tables', async () => {
    const { readFacts } = await import('../src/pricing-refresher/price-recheck.js');
    expect(readFacts(page('card-gpt-6-2-astra.html'), { kind: 'card' }, ['tier.ultrafast'])).toEqual({ 'tier.ultrafast': 3 });
  });
});
