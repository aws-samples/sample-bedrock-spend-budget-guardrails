import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
const capturedGrokSkus = JSON.parse(readFileSync(new URL('./fixtures/grok-46-pricing.json', import.meta.url), 'utf8'));
const capturedReelSkus = JSON.parse(readFileSync(new URL('./fixtures/nova-reel-pricing.json', import.meta.url), 'utf8'));
const capturedLumaSkus = JSON.parse(readFileSync(new URL('./fixtures/luma-ray-pricing.json', import.meta.url), 'utf8'));
const capturedAstraSkus = JSON.parse(readFileSync(new URL('./fixtures/pricing/astra-context-tiers.json', import.meta.url), 'utf8'));
const capturedSonicSkus = JSON.parse(readFileSync(new URL('./fixtures/pricing/nova-25-sonic.json', import.meta.url), 'utf8'));
let includeOctoberSkus = false;
// Live us-east-1 Price List SKUs captured 2026-11-28 (public price data).
const capturedAstra62Skus = JSON.parse(readFileSync(new URL('./fixtures/pricing/gpt-62-astra-use1.json', import.meta.url), 'utf8'));
const capturedHaiku55Skus = JSON.parse(readFileSync(new URL('./fixtures/pricing/haiku-55-long-context-use1.json', import.meta.url), 'utf8'));
let includeNovemberSkus = false;
// Live us-east-1 Price List SKUs captured 2026-12-17 (public price data).
const capturedErgoSkus = JSON.parse(readFileSync(new URL('./fixtures/pricing/ergo-10-use1.json', import.meta.url), 'utf8'));
// Live us-east-1 Kimi K3 SKUs captured 2026-12-31 (public price data). The
// Price List has none for Kimi K3.2 Flash yet.
const capturedKimiK3Skus = JSON.parse(readFileSync(new URL('./fixtures/pricing/kimi-k3-use1.json', import.meta.url), 'utf8'));
// Live us-east-1 commercial GPT-5.4 and GPT-5.5 SKUs captured 2026-12-31
// (public price data). GPT-5.5 names its cache reads `cached_input_tokens`.
const capturedGpt5455Skus = JSON.parse(readFileSync(new URL('./fixtures/pricing/gpt-54-55-use1.json', import.meta.url), 'utf8'));
let includeDecemberSkus = false;
let reverseOctoberSkus = false;
let omitLongContextCacheRead = false;

/**
 * Locks in the bulk-primary contract (the fix for the 5-region truncation):
 *
 *   1. A model priced from the static bulk offer files must NOT fall back to
 *      the throttling Query API (`GetProducts`). This is what keeps the run
 *      inside the Lambda timeout — a regression back to Query-primary would
 *      re-introduce the daily truncation.
 *   2. BOTH service codes' offer files are loaded per region — the
 *      `AmazonBedrockFoundationModels` file (keyed by `servicename`, `1M
 *      tokens`) carries the whole Marketplace-billed Claude lineup and was the
 *      half that used to be dropped.
 *   3. A model bulk can't price (no matching SKU) DOES fall back to the Query
 *      API and emits `PricingQueryFallbackUsed`.
 *
 * Mocks the SDK clients and the bulk-offer loader (no network); asserts against
 * the recorded GetProducts calls, DDB writes, and metrics.
 */
beforeAll(() => {
  process.env.PRICING_TABLE = 'test-pricing';
  process.env.METERED_REGIONS = 'us-east-1';
});

// --- Pricing (Query API) mock: records every GetProducts call. ---
const pricingSendMock = vi.fn();
vi.mock('@aws-sdk/client-pricing', () => {
  class FakeCommand {
    constructor(public readonly input: unknown) {}
  }
  return {
    PricingClient: vi.fn().mockImplementation(function () { return { send: pricingSendMock }; }),
    GetProductsCommand: class extends FakeCommand {
      readonly _kind = 'GetProductsCommand';
    },
  };
});

// --- Bedrock ListFoundationModels mock. ---
const bedrockSendMock = vi.fn();
vi.mock('@aws-sdk/client-bedrock', () => {
  class FakeCommand {
    constructor(public readonly input: unknown) {}
  }
  return {
    BedrockClient: vi.fn().mockImplementation(function () { return { send: bedrockSendMock }; }),
    ListFoundationModelsCommand: class extends FakeCommand {
      readonly _kind = 'ListFoundationModelsCommand';
    },
  };
});

vi.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: vi.fn().mockImplementation(function () { return {}; }),
}));

const ddbSendMock = vi.fn();
vi.mock('@aws-sdk/lib-dynamodb', () => {
  class FakeCommand {
    constructor(public readonly input: unknown) {}
  }
  return {
    DynamoDBDocumentClient: { from: () => ({ send: (cmd: unknown) => ddbSendMock(cmd) }) },
    PutCommand: class extends FakeCommand {
      readonly _kind = 'PutCommand';
    },
    ScanCommand: class extends FakeCommand {
      readonly _kind = 'ScanCommand';
    },
    GetCommand: class extends FakeCommand {
      readonly _kind = 'GetCommand';
    },
    UpdateCommand: class extends FakeCommand {
      readonly _kind = 'UpdateCommand';
    },
  };
});

// --- Bulk-offer loader mock: records which (region, serviceCode) were loaded. ---
const loadCalls: Array<{ region: string; serviceCode: string }> = [];
// Reshaped offer SKUs the loader would return, per service code. The AmazonBedrock
// file prices gpt-oss-120b by `model`; the FoundationModels file prices
// Claude Opus 4.7 by `servicename`.
const AB_SKUS = [
  {
    product: {
      sku: 'AB1',
      attributes: {
        model: 'gpt-oss-120b',
        regionCode: 'us-east-1',
        usagetype: 'USE1-gpt-oss-120b-input-tokens',
      },
    },
    terms: { OnDemand: { 'AB1.O': { priceDimensions: { 'AB1.O.R': { unit: '1K tokens', pricePerUnit: { USD: '0.00015' } } } } } },
  },
  {
    product: {
      sku: 'AB2',
      attributes: {
        model: 'gpt-oss-120b',
        regionCode: 'us-east-1',
        usagetype: 'USE1-gpt-oss-120b-output-tokens',
      },
    },
    terms: { OnDemand: { 'AB2.O': { priceDimensions: { 'AB2.O.R': { unit: '1K tokens', pricePerUnit: { USD: '0.0006' } } } } } },
  },
];
const FM_SKUS = [
  {
    product: {
      sku: 'FM1',
      attributes: {
        servicename: 'Claude Opus 4.7 (Amazon Bedrock Edition)',
        regionCode: 'us-east-1',
        usagetype: 'USE1-MP:USE1_input_tokens_standard-Units',
      },
    },
    // 1M-token unit → toPricePer1k divides by 1000 → $3/1M = $0.003/1K.
    terms: { OnDemand: { 'FM1.O': { priceDimensions: { 'FM1.O.R': { unit: 'Units', pricePerUnit: { USD: '3.00' } } } } } },
  },
];

// No network: the daily re-check of reviewed prices reads no AWS page here,
// so every reviewed entry keeps the rates and review date written in code.
vi.mock('../src/pricing-refresher/source-page.js', () => ({
  fetchSourcePage: vi.fn(async () => { throw new Error('no network in tests'); }),
}));

vi.mock('../src/pricing-refresher/bulk-offer.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/pricing-refresher/bulk-offer.js')>();
  return {
    ...real,
    loadRegionOfferSkus: vi.fn(async (region: string, serviceCode = 'AmazonBedrock') => {
      loadCalls.push({ region, serviceCode });
      let astra = reverseOctoberSkus ? [...capturedAstraSkus].reverse() : capturedAstraSkus;
      if (omitLongContextCacheRead) astra = astra.filter((s: { product: { attributes: { usagetype: string } } }) =>
        !s.product.attributes.usagetype.includes('cache_read_tokens_long_ctx_global_standard'));
      if (serviceCode === 'AmazonBedrock') return [...AB_SKUS, ...capturedGrokSkus, ...capturedReelSkus,
        ...(includeOctoberSkus ? capturedSonicSkus : []),
        ...(includeDecemberSkus ? [...capturedErgoSkus, ...capturedKimiK3Skus] : [])];
      if (serviceCode === 'AmazonBedrockFoundationModels') return [...FM_SKUS, ...capturedLumaSkus,
        ...(includeOctoberSkus ? astra : []),
        ...(includeNovemberSkus ? [...capturedAstra62Skus, ...capturedHaiku55Skus] : []),
        ...(includeDecemberSkus ? capturedGpt5455Skus : [])];
      return [];
    }),
  };
});

// Metric capture. vi.mock factories are hoisted above top-level consts, so the
// array is referenced lazily inside the mock (vitest allows `mock*`-prefixed
// names through the hoist guard).
const mockCaptured: Array<{ name: string; value: number }> = [];
vi.mock('../src/shared/powertools.js', async () => {
  const real = await vi.importActual<typeof import('@aws-lambda-powertools/metrics')>(
    '@aws-lambda-powertools/metrics',
  );
  return {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    metrics: {
      addMetric: (name: string, _unit: string, value: number) => mockCaptured.push({ name, value }),
      addDimension: vi.fn(),
      publishStoredMetrics: vi.fn(),
      singleMetric: () => ({ addDimension: vi.fn(), addMetric: vi.fn() }),
    },
    MetricUnit: real.MetricUnit,
  };
});

const importHandler = async () => (await import('../src/pricing-refresher/index.js')).handler;
const captured = (): Array<{ name: string; value: number }> => mockCaptured;

const getProductsCalls = (): number =>
  pricingSendMock.mock.calls.filter((c) => (c[0] as { _kind?: string })?._kind === 'GetProductsCommand').length;

const putModels = (): string[] =>
  ddbSendMock.mock.calls
    .filter((c) => (c[0] as { _kind?: string })?._kind === 'PutCommand')
    .map((c) => (c[0] as { input: { Item: { model: string } } }).input.Item.model);

describe('pricing-refresher — bulk-primary contract', () => {
  beforeEach(() => {
    includeOctoberSkus = false;
    includeNovemberSkus = false;
    includeDecemberSkus = false;
    reverseOctoberSkus = false;
    omitLongContextCacheRead = false;
    pricingSendMock.mockReset();
    bedrockSendMock.mockReset();
    ddbSendMock.mockReset();
    loadCalls.length = 0;
    captured().length = 0;
    ddbSendMock.mockResolvedValue({});
    // Query API returns nothing if it's ever reached (it shouldn't be for
    // bulk-priced models).
    pricingSendMock.mockResolvedValue({ PriceList: [], NextToken: undefined });
  });

  it.each([false, true])('retains catalog Astra context and routing tiers (reverse=%s)', async (reverse) => {
    includeOctoberSkus = true;
    reverseOctoberSkus = reverse;
    bedrockSendMock.mockResolvedValue({ modelSummaries: [
      { modelId: 'openai.gpt-6-astra', modelName: 'GPT-6 Astra', providerName: 'OpenAI' },
    ] });
    await (await importHandler())();
    const row = ddbSendMock.mock.calls.find(([c]) =>
      c._kind === 'PutCommand' && c.input.Item.model === 'openai.gpt-6-astra')![0].input.Item;
    expect(row.source).toBe('pricing-api');
    expect(row.dimensions.inputTokens.pricePerUnit).toBe(0.011);
    expect(row.routingDimensions.global.inputTokens.pricePerUnit).toBe(0.01);
    expect(row.contextTiers).toHaveLength(1);
    expect(row.contextTiers[0].minInputTokens).toBe(272001);
    expect(row.contextTiers[0].dimensions.inputTokens.pricePerUnit).toBe(0.022);
    expect(row.contextTiers[0].routingDimensions.global.outputTokens.pricePerUnit).toBe(0.075);
    const { computeCost } = await import('../src/shared/pricing.js');
    expect(computeCost(row, 'us-east-1', { inputTokens: 272000, outputTokens: 1000 },
      0, 'global').spendUsd).toBeCloseTo(2.77, 8);
    expect(computeCost(row, 'us-east-1', { inputTokens: 1001, cacheReadTokens: 270000,
      cacheWriteTokens: 1000, outputTokens: 1000 }, 0, 'global').spendUsd).toBeCloseTo(0.66002, 8);
    expect(row.serviceTierMultipliers.ultrafast).toBe(6);
    expect(row.verifiedAt).toBe('2026-12-31T00:00:00.000Z');
  });

  it('keeps GPT-6.2 Astra catalog long-context and Ultrafast prices with the reviewed card', async () => {
    includeNovemberSkus = true;
    bedrockSendMock.mockResolvedValue({ modelSummaries: [
      { modelId: 'openai.gpt-6.2-astra', modelName: 'GPT-6.2 Astra', providerName: 'OpenAI' },
    ] });
    const result = await (await importHandler())();
    expect(result.gaps).toEqual([]);
    const row = ddbSendMock.mock.calls.find(([c]) =>
      c._kind === 'PutCommand' && c.input.Item.model === 'openai.gpt-6.2-astra')![0].input.Item;
    expect(row.source).toBe('pricing-api');
    expect(row.dimensions.inputTokens.pricePerUnit).toBe(0.0088);
    expect(row.dimensions.cacheWriteTokens.pricePerUnit).toBe(0.011);
    expect(row.routingDimensions.global.outputTokens.pricePerUnit).toBe(0.04);
    // Before this review the catalog's long_ctx SKUs were skipped: no boundary.
    expect(row.contextTiers).toHaveLength(1);
    expect(row.contextTiers[0].minInputTokens).toBe(272001);
    expect(row.contextTiers[0].dimensions.inputTokens.pricePerUnit).toBe(0.0176);
    expect(row.contextTiers[0].dimensions.outputTokens.pricePerUnit).toBe(0.066);
    expect(row.contextTiers[0].routingDimensions.global.cacheReadTokens.pricePerUnit).toBe(0.0008);
    // Ultrafast SKUs never become the Standard rate; the card multiplier prices them.
    expect(row.serviceTierMultipliers).toEqual({ ultrafast: 3 });
    expect(row.sourceUrl).toContain('model-card-openai-gpt-6-2-astra.html');
    const { computeCost } = await import('../src/shared/pricing.js');
    expect(computeCost(row, 'us-east-1', { inputTokens: 300000, outputTokens: 1000 }, 0, 'us').spendUsd)
      .toBeCloseTo(300 * 0.0176 + 0.066, 8);
    expect(computeCost(row, 'us-east-1', { inputTokens: 1000 }, 0, 'us', 'ultrafast').spendUsd)
      .toBeCloseTo(0.0264, 8);
  });

  it('applies a reviewed long-context boundary to catalog-priced Claude Haiku 5.5', async () => {
    includeNovemberSkus = true;
    bedrockSendMock.mockResolvedValue({ modelSummaries: [
      { modelId: 'anthropic.claude-haiku-5-5', modelName: 'Claude Haiku 5.5', providerName: 'Anthropic' },
    ] });
    await (await importHandler())();
    const row = ddbSendMock.mock.calls.find(([c]) =>
      c._kind === 'PutCommand' && c.input.Item.model === 'anthropic.claude-haiku-5-5')![0].input.Item;
    expect(row.source).toBe('pricing-api');
    expect(row.dimensions.inputTokens.pricePerUnit).toBe(0.00011);
    expect(row.contextTiers[0].minInputTokens).toBe(100001);
    expect(row.contextTiers[0].dimensions.inputTokens.pricePerUnit).toBe(0.00055);
    // Same tier, two TTLs: the cheaper 5-minute write stays the default.
    expect(row.contextTiers[0].dimensions.cacheWriteTokens.pricePerUnit).toBe(0.0006875);
    expect(row.contextTiers[0].routingDimensions.global.outputTokens.pricePerUnit).toBe(0.0025);
    expect(row.sourceUrl).toContain('model-card-anthropic-claude-haiku-5-5.html');
    expect(row.serviceTierMultipliers).toBeUndefined();
    const { computeCost } = await import('../src/shared/pricing.js');
    expect(computeCost(row, 'us-east-1', { inputTokens: 100000 }, 0, 'global').spendUsd).toBeCloseTo(0.01, 8);
    expect(computeCost(row, 'us-east-1', { inputTokens: 100001 }, 0, 'global').spendUsd).toBe(0.050001); // microdollars
  });

  it('prices Amazon Ergo 1.0, whose Price List model name adds the provider', async () => {
    includeDecemberSkus = true;
    bedrockSendMock.mockResolvedValue({ modelSummaries: [
      { modelId: 'amazon.ergo-1.0', modelName: 'Ergo 1.0', providerName: 'Amazon' },
    ] });
    const out = await (await importHandler())();
    const row = ddbSendMock.mock.calls.find(([c]) =>
      c._kind === 'PutCommand' && c.input.Item.model === 'amazon.ergo-1.0')![0].input.Item;
    expect(row.source).toBe('pricing-api');
    // In-Region/Geo standard rates; the cheaper Global SKUs must not displace them.
    expect(row.dimensions.inputTokens.pricePerUnit).toBe(0.0011);
    expect(row.dimensions.outputTokens.pricePerUnit).toBe(0.0033);
    expect(row.dimensions.cacheReadTokens.pricePerUnit).toBe(0.000033);
    expect(row.dimensions.cacheWriteTokens.pricePerUnit).toBe(0.001375);
    // Global routing bills the model card rate ($1.00 / $3.00 per 1M tokens).
    expect(row.routingDimensions.global.inputTokens.pricePerUnit).toBe(0.001);
    expect(row.routingDimensions.global.outputTokens.pricePerUnit).toBe(0.003);
    // Priced from the bulk file, not the Query fallback, and no gap remains.
    expect(captured().filter((m) => m.name === 'PricingQueryFallbackUsed')).toHaveLength(0);
    expect(out.gaps).toEqual([]);
  });

  it('prices Kimi K3.2 Flash from its reviewed card, never from the Kimi K3 SKUs', async () => {
    includeDecemberSkus = true;
    bedrockSendMock.mockResolvedValue({ modelSummaries: [
      { modelId: 'moonshotai.kimi-k3.2-flash', modelName: 'Kimi K3.2 Flash', providerName: 'Moonshot AI' },
      { modelId: 'moonshotai.kimi-k3', modelName: 'Kimi K3', providerName: 'Moonshot AI' },
    ] });
    const out = await (await importHandler())();
    expect(out.gaps).toEqual([]);
    const rows = ddbSendMock.mock.calls.filter(([c]) => c._kind === 'PutCommand').map(([c]) => c.input.Item);
    const flash = rows.find((r) => r.model === 'moonshotai.kimi-k3.2-flash');
    expect(flash.source).toBe('aws-website');
    expect(flash.sourceUrl).toContain('model-card-moonshot-ai-kimi-k3-2-flash.html');
    // Card, per 1M tokens: US CRIS $0.396 / $1.584, cache read $0.00792, write $0.594.
    expect(flash.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.000396, 12);
    expect(flash.dimensions.outputTokens.pricePerUnit).toBeCloseTo(0.001584, 12);
    expect(flash.dimensions.cacheReadTokens.pricePerUnit).toBeCloseTo(0.00000792, 12);
    expect(flash.dimensions.cacheWriteTokens.pricePerUnit).toBeCloseTo(0.000594, 12);
    // Global CRIS $0.36 / $1.44, cache read $0.0072, write $0.54.
    expect(flash.routingDimensions.global.inputTokens.pricePerUnit).toBeCloseTo(0.00036, 12);
    expect(flash.routingDimensions.global.outputTokens.pricePerUnit).toBeCloseTo(0.00144, 12);
    expect(flash.serviceTierMultipliers).toEqual({ priority: 1.75, flex: 0.5 });
    // No long-context tier is published, so none is invented.
    expect(flash.contextTiers).toBeUndefined();
    // Kimi K3 keeps its own catalog rates: the similar name is never borrowed.
    const k3 = rows.find((r) => r.model === 'moonshotai.kimi-k3');
    expect(k3.source).toBe('pricing-api');
    expect(k3.dimensions.inputTokens.pricePerUnit).toBe(0.0033);
    const { computeCost } = await import('../src/shared/pricing.js');
    // One million tokens of each kind bills the sum of the card's four rates.
    const usage = { inputTokens: 1e6, cacheWriteTokens: 1e6, cacheReadTokens: 1e6, outputTokens: 1e6 };
    expect(computeCost(flash, 'us-west-2', usage, 0, 'us').spendUsd).toBeCloseTo(2.58192, 6);
    expect(computeCost(flash, 'us-west-2', usage, 0, 'global').spendUsd).toBeCloseTo(2.3472, 6);
  });

  it('prices GPT 5.4 and GPT 5.5 from the catalog, whose names add a hyphen', async () => {
    includeDecemberSkus = true;
    // Live ListFoundationModels names: "GPT 5.4", "GPT 5.5"; the Price List says "OpenAI GPT-5.4".
    bedrockSendMock.mockResolvedValue({ modelSummaries: [
      { modelId: 'openai.gpt-5.4', modelName: 'GPT 5.4', providerName: 'OpenAI' },
      { modelId: 'openai.gpt-5.5', modelName: 'GPT 5.5', providerName: 'OpenAI' },
    ] });
    const out = await (await importHandler())();
    expect(out.gaps).toEqual([]);
    const rows = ddbSendMock.mock.calls.filter(([c]) => c._kind === 'PutCommand').map(([c]) => c.input.Item);
    const g54 = rows.find((r) => r.model === 'openai.gpt-5.4');
    const g55 = rows.find((r) => r.model === 'openai.gpt-5.5');
    // Catalog rates, not the website fallback.
    expect(g54.source).toBe('pricing-api');
    expect(g55.source).toBe('pricing-api');
    expect(g54.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.00275, 12);
    expect(g54.dimensions.cacheReadTokens.pricePerUnit).toBeCloseTo(0.000275, 12);
    expect(g54.dimensions.outputTokens.pricePerUnit).toBeCloseTo(0.0165, 12);
    // `cached_input_tokens` is a cache read: it must not displace the $5.50 input rate.
    expect(g55.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.0055, 12);
    expect(g55.dimensions.cacheReadTokens.pricePerUnit).toBeCloseTo(0.00055, 12);
    expect(g55.dimensions.outputTokens.pricePerUnit).toBeCloseTo(0.033, 12);
    // Neither card publishes an explicit cache write, so none is invented.
    expect(g54.dimensions.cacheWriteTokens).toBeUndefined();
    expect(g55.dimensions.cacheWriteTokens).toBeUndefined();
    // The catalog's long_ctx SKUs apply above the card's 272,000-token boundary.
    expect(g55.contextTiers).toHaveLength(1);
    expect(g55.contextTiers[0].minInputTokens).toBe(272001);
    expect(g55.contextTiers[0].dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.011, 12);
    expect(g55.contextTiers[0].dimensions.cacheReadTokens.pricePerUnit).toBeCloseTo(0.0011, 12);
    expect(g55.contextTiers[0].dimensions.outputTokens.pricePerUnit).toBeCloseTo(0.0495, 12);
    expect(captured().filter((m) => m.name === 'PricingQueryFallbackUsed')).toHaveLength(0);
  });

  describe('re-verifies operator overrides against the live Price List', () => {
    const d = (pricePerUnit: number) => ({ unit: '1K tokens', pricePerUnit });
    // Shape of the live 123456789012 override rows (authored 2026-07-30).
    const override = (model: string, input: number, read: number, output: number,
      long: [number, number, number]) => ({
      model, source: 'override', fetchedAt: '2026-07-30T20:29:06.400Z', verifiedAt: '2026-10-11T12:22:27.055Z',
      displayName: `${model} (operator)`, provider: 'OpenAI (operator)',
      inputPer1k: input, outputPer1k: output, cacheReadPer1k: read,
      dimensions: { inputTokens: d(input), cacheReadTokens: d(read), outputTokens: d(output) },
      contextTiers: [{ minInputTokens: 272001,
        dimensions: { inputTokens: d(long[0]), cacheReadTokens: d(long[1]), outputTokens: d(long[2]) } }],
    });
    const rows: Record<string, Record<string, unknown>> = {
      // Exactly the catalog's rates.
      'openai.gpt-5.4': override('openai.gpt-5.4', 0.00275, 0.000275, 0.0165, [0.0055, 0.00055, 0.02475]),
      // A stale price: input differs from the catalog's $5.50 per 1M.
      'openai.gpt-5.5': override('openai.gpt-5.5', 0.005, 0.00055, 0.033, [0.011, 0.0011, 0.0495]),
      // No Price List entry: only the reviewed website card prices it.
      'moonshotai.kimi-k3.2-flash': override('moonshotai.kimi-k3.2-flash', 0.000396, 0.00000792, 0.001584,
        [0.000396, 0.00000792, 0.001584]),
    };
    const run = async () => {
      includeDecemberSkus = true;
      bedrockSendMock.mockResolvedValue({ modelSummaries: [
        { modelId: 'openai.gpt-5.4', modelName: 'GPT 5.4', providerName: 'OpenAI' },
        { modelId: 'openai.gpt-5.5', modelName: 'GPT 5.5', providerName: 'OpenAI' },
        { modelId: 'moonshotai.kimi-k3.2-flash', modelName: 'Kimi K3.2 Flash', providerName: 'Moonshot AI' },
      ] });
      ddbSendMock.mockImplementation(async (c) => {
        // The refresher's own write never replaces an override.
        if (c._kind === 'PutCommand' && rows[c.input.Item.model]
          && String(c.input.ConditionExpression).includes('<> :override')) {
          throw Object.assign(new Error('operator override'), { name: 'ConditionalCheckFailedException' });
        }
        if (c._kind === 'GetCommand') return { Item: rows[c.input.Key.model] };
        return {};
      });
      const out = await (await importHandler())();
      expect(out.gaps).toEqual([]);
      return ddbSendMock.mock.calls.filter(([c]) => c._kind === 'UpdateCommand').map(([c]) => c.input);
    };
    // Writes that replace an override's rates: conditioned on the same override row.
    const healPuts = (model: string) => ddbSendMock.mock.calls
      .filter(([c]) => c._kind === 'PutCommand' && c.input.Item.model === model
        && String(c.input.ConditionExpression).startsWith('#source = :override AND'))
      .map(([c]) => c.input);

    it('stamps only verifiedAt on an override the catalog matches exactly', async () => {
      const updates = (await run()).filter((u) => u.Key.model === 'openai.gpt-5.4');
      expect(updates).toHaveLength(1);
      const [u] = updates;
      expect(u.UpdateExpression).toBe('SET verifiedAt = :now, verifiedAgainst = :source');
      expect(Date.parse(u.ExpressionAttributeValues[':now'])).toBeGreaterThan(Date.parse('2026-12-31T00:00:00Z'));
      expect(u.ExpressionAttributeValues[':source']).toBe('aws-price-list');
      // Only if the row is still the same override the refresher compared.
      expect(u.ConditionExpression).toContain('#source = :override');
      expect(u.ExpressionAttributeValues[':override']).toBe('override');
      expect(u.ExpressionAttributeValues[':fetchedAt']).toBe('2026-07-30T20:29:06.400Z');
      expect(u.ExpressionAttributeValues[':verifiedAt']).toBe('2026-10-11T12:22:27.055Z');
      // Rates are never written.
      expect(JSON.stringify(u)).not.toMatch(/dimensions|Per1k|contextTiers/);
    });

    it('takes the Price List rate when it is above the override, and records old and new', async () => {
      await run();
      const puts = healPuts('openai.gpt-5.5');
      expect(puts).toHaveLength(1);
      const [p] = puts;
      // Still the operator's row, now at the catalog's $5.50 per 1M input.
      expect(p.Item.source).toBe('override');
      expect(p.Item.displayName).toBe('openai.gpt-5.5 (operator)');
      expect(p.Item.provider).toBe('OpenAI (operator)');
      expect(p.Item.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.0055, 12);
      expect(p.Item.dimensions.outputTokens.pricePerUnit).toBeCloseTo(0.033, 12);
      expect(p.Item.verifiedAgainst).toBe('aws-price-list');
      expect(Date.parse(p.Item.verifiedAt)).toBeGreaterThan(Date.parse('2026-12-31T00:00:00Z'));
      expect(p.Item.lastPriceChange.source).toBe('aws-price-list');
      expect(p.Item.lastPriceChange.changes).toContainEqual({ key: 'us-east-1.base.inputTokens', old: 0.005, new: 0.0055 });
      // Only over the same override row the refresher compared.
      expect(p.ExpressionAttributeValues[':fetchedAt']).toBe('2026-07-30T20:29:06.400Z');
      expect(p.ExpressionAttributeValues[':verifiedAt']).toBe('2026-10-11T12:22:27.055Z');
    });

    it('holds a Price List rate far below the override until a second scheduled read agrees', async () => {
      const base = rows['openai.gpt-5.5'];
      // Twice the catalog's rates: the catalog reads as a 50% cut, past the guard.
      rows['openai.gpt-5.5'] = override('openai.gpt-5.5', 0.011, 0.0011, 0.066, [0.022, 0.0022, 0.099]);
      try {
        const held = (await run()).filter((u) => u.Key.model === 'openai.gpt-5.5');
        expect(held).toHaveLength(1);
        expect(held[0].UpdateExpression).toBe('SET pendingFacts = :pending');
        expect(healPuts('openai.gpt-5.5')).toEqual([]);
        const pending = held[0].ExpressionAttributeValues[':pending'];
        expect(pending.facts['us-east-1.base.inputTokens']).toBeCloseTo(0.0055, 12);
        // The next daily run reads the same price: it lands.
        ddbSendMock.mockClear();
        rows['openai.gpt-5.5'] = { ...rows['openai.gpt-5.5'],
          pendingFacts: { ...pending, seenAt: new Date(Date.now() - 13 * 3600_000).toISOString() } };
        await run();
        const [p] = healPuts('openai.gpt-5.5');
        expect(p.Item.dimensions.inputTokens.pricePerUnit).toBeCloseTo(0.0055, 12);
        expect(p.Item.pendingFacts).toBeUndefined();
      } finally {
        rows['openai.gpt-5.5'] = base;
      }
    });

    it('holds an override whose billed rate the Price List drops', async () => {
      const base = rows['openai.gpt-5.4'];
      // The meter bills a legacy cache-write rate the catalog does not have: a fall to $0.
      rows['openai.gpt-5.4'] = { ...base, cacheWritePer1k: 0.5 };
      try {
        const updates = (await run()).filter((u) => u.Key.model === 'openai.gpt-5.4');
        expect(updates.map((u) => u.UpdateExpression)).toEqual(['SET pendingFacts = :pending']);
        expect(healPuts('openai.gpt-5.4')).toEqual([]);
      } finally {
        rows['openai.gpt-5.4'] = base;
      }
    });

    it('stamps only verifiedAt when the Price List shows the same prices under another unit spelling', async () => {
      const base = rows['openai.gpt-5.4'];
      const dims = base.dimensions as Record<string, { pricePerUnit: number }>;
      rows['openai.gpt-5.4'] = { ...base, dimensions: Object.fromEntries(Object.entries(dims)
        .map(([k, v]) => [k, { unit: '1k tokens', pricePerUnit: v.pricePerUnit }])) };
      try {
        const updates = (await run()).filter((u) => u.Key.model === 'openai.gpt-5.4');
        expect(updates.map((u) => u.UpdateExpression)).toEqual(['SET verifiedAt = :now, verifiedAgainst = :source']);
        expect(healPuts('openai.gpt-5.4')).toEqual([]);
      } finally {
        rows['openai.gpt-5.4'] = base;
      }
    });

    it('leaves an override alone when it carries a rate for a region the catalog does not price', async () => {
      const base = rows['openai.gpt-5.4'];
      rows['openai.gpt-5.4'] = { ...base, regionDimensions: { 'eu-west-1': { inputTokens: d(0.009) } } };
      try {
        expect((await run()).filter((u) => u.Key.model === 'openai.gpt-5.4')).toEqual([]);
        expect(healPuts('openai.gpt-5.4')).toEqual([]);
      } finally {
        rows['openai.gpt-5.4'] = base;
      }
    });

    it('leaves an override alone when the Price List has no entry for the model', async () => {
      expect((await run()).filter((u) => u.Key.model === 'moonshotai.kimi-k3.2-flash')).toEqual([]);
    });
  });

  it('accepts the actual lowercase token unit from Nova 2.5 Sonic SKUs', async () => {
    includeOctoberSkus = true;
    bedrockSendMock.mockResolvedValue({ modelSummaries: [
      { modelId: 'amazon.nova-2-5-sonic', modelName: 'Nova 2.5 Sonic', providerName: 'Amazon' },
    ] });
    const result = await (await importHandler())();
    expect(result.gaps).not.toContain('amazon.nova-2-5-sonic');
    const row = ddbSendMock.mock.calls.find(([c]) =>
      c._kind === 'PutCommand' && c.input.Item.model === 'amazon.nova-2-5-sonic')![0].input.Item;
    // Existing coarse token-meter policy selects the lowest same-tier rate.
    const prices = (direction: string): number[] => capturedSonicSkus
      .filter((s: { product: { attributes: { usagetype: string } } }) =>
        s.product.attributes.usagetype.includes(`-${direction}-tokens`))
      .flatMap((s: { terms: { OnDemand: Record<string, { priceDimensions: Record<string, { pricePerUnit: { USD: string } }> }> } }) =>
        Object.values(s.terms.OnDemand).flatMap(t => Object.values(t.priceDimensions)
          .map(d => Number(d.pricePerUnit.USD))));
    expect(row.dimensions.inputTokens.pricePerUnit).toBe(Math.min(...prices('input')));
    expect(row.dimensions.outputTokens.pricePerUnit).toBe(Math.min(...prices('output')));
    expect(row.dimensions.inputTokens.unit).toBe('1K tokens');
  });

  it('fills a missing catalog context dimension without replacing the remaining catalog rates', async () => {
    includeOctoberSkus = true;
    omitLongContextCacheRead = true;
    bedrockSendMock.mockResolvedValue({ modelSummaries: [
      { modelId: 'openai.gpt-6-astra', modelName: 'GPT-6 Astra', providerName: 'OpenAI' },
    ] });
    await (await importHandler())();
    const row = ddbSendMock.mock.calls.find(([c]) =>
      c._kind === 'PutCommand' && c.input.Item.model === 'openai.gpt-6-astra')![0].input.Item;
    const global = row.contextTiers[0].routingDimensions.global;
    expect(global.cacheReadTokens.pricePerUnit).toBe(0.002);
    expect(global.outputTokens.pricePerUnit).toBe(0.075);
    expect(row.source).toBe('aws-website');
    const { computeCost } = await import('../src/shared/pricing.js');
    expect(computeCost(row, 'us-east-1', { cacheReadTokens: 272001 }, 0, 'global').spendUsd)
      .toBeCloseTo(0.544002, 8);
  });

  it('automatically writes discovered Sol 6.1 with reviewed context and service tiers', async () => {
    bedrockSendMock.mockResolvedValue({ modelSummaries: [
      { modelId: 'openai.gpt-6.1-sol', modelName: 'GPT-6.1 Sol', providerName: 'OpenAI' },
    ] });
    const result = await (await importHandler())();
    expect(result.gaps).toEqual([]);
    const put = ddbSendMock.mock.calls.find(([c]) =>
      c._kind === 'PutCommand' && c.input.Item.model === 'openai.gpt-6.1-sol')![0].input;
    expect(put.Item.dimensions.cacheReadTokens.pricePerUnit).toBe(0.00011);
    expect(put.Item.contextTiers[0].routingDimensions.global.cacheReadTokens.pricePerUnit).toBe(0.0002);
    expect(put.Item.serviceTierMultipliers.ultrafast).toBe(6);
    expect(put.Item.source).toBe('aws-website');
    expect(put.ConditionExpression).toContain('#source <> :override');
    const queried = pricingSendMock.mock.calls.map(([c]) => c.input.Filters);
    expect(JSON.stringify(queried)).not.toContain('GPT-6.1 Sol');
  });

  it('retains both captured Ray v2 resolution SKUs in the stored pricing row', async () => {
    bedrockSendMock.mockResolvedValue({ modelSummaries: [
      { modelId: 'luma.ray-v2:0', modelName: 'Ray v2', providerName: 'Luma AI' },
    ] });
    const result = await (await importHandler())();
    expect(result.gaps).toEqual([]);
    const row = ddbSendMock.mock.calls.find(([c]) =>
      c._kind === 'PutCommand' && c.input.Item.model === 'luma.ray-v2:0')![0].input.Item;
    // Test loader is scoped to us-east-1; fixture carries the real Oregon SKUs.
    expect(row.videoOutputPricing.regionRates['us-east-1']).toMatchObject({
      HD: { pricePerUnit: 1.5 }, Standard: { pricePerUnit: 0.75 },
    });
    expect(row.dimensions.outputVideoSeconds.pricePerUnit).toBe(0.75);
  });

  it('matches Grok by stable model ID and interprets the documented Nova Reel seconds unit', async () => {
    bedrockSendMock.mockResolvedValue({ modelSummaries: [
      { modelId: 'xai.grok-4.6', modelName: 'Grok 4.6', providerName: 'xAI' },
      { modelId: 'amazon.nova-reel-v1:0', modelName: 'Nova Reel', providerName: 'Amazon' },
    ] });
    const result = await (await importHandler())();
    expect(result.gaps).toEqual([]);
    const rows = ddbSendMock.mock.calls.filter(([c]) => c._kind === 'PutCommand').map(([c]) => c.input.Item);
    const grok = rows.find((r) => r.model === 'xai.grok-4.6');
    expect(grok.dimensions.inputTokens.pricePerUnit).toBe(0.0022);
    expect(grok.routingDimensions.global.outputTokens.pricePerUnit).toBe(0.006);
    const reel = rows.find((r) => r.model === 'amazon.nova-reel-v1:0');
    expect(reel.dimensions.outputVideoSeconds).toMatchObject({ unit: 'seconds', pricePerUnit: 0.08 });
  });

  it('writes reviewed Astra pricing with context tiers and preserves operator overrides', async () => {
    bedrockSendMock.mockResolvedValue({ modelSummaries: [
      { modelId: 'openai.gpt-6-astra', modelName: 'GPT-6 Astra', providerName: 'OpenAI' },
    ] });
    const result = await (await importHandler())();
    expect(result.gaps).toEqual([]);
    const put = ddbSendMock.mock.calls.find(([c]) => c._kind === 'PutCommand' && c.input.Item.model === 'openai.gpt-6-astra')![0].input;
    expect(put.Item.source).toBe('aws-website');
    expect(put.Item.contextTiers[0].minInputTokens).toBe(272001);
    expect(put.ConditionExpression).toContain('#source <> :override');
    expect(captured().find((m) => m.name === 'PricingGapCount')?.value).toBe(0);
    ddbSendMock.mockImplementation(async (c) => {
      if (c._kind === 'PutCommand') throw Object.assign(new Error('operator override'), { name: 'ConditionalCheckFailedException' });
      return {};
    });
    await expect((await importHandler())()).resolves.toMatchObject({ gaps: [] });
  });

  it('prices from bulk WITHOUT any GetProducts calls, and loads BOTH service codes', async () => {
    bedrockSendMock.mockResolvedValue({
      modelSummaries: [
        { modelId: 'openai.gpt-oss-120b-1:0', modelName: 'gpt-oss-120b', providerName: 'OpenAI', modelLifecycle: { status: 'ACTIVE' } },
        { modelId: 'anthropic.claude-opus-4-7-v1:0', modelName: 'Claude Opus 4.7', providerName: 'Anthropic', modelLifecycle: { status: 'ACTIVE' } },
      ],
    });

    const handler = await importHandler();
    const out = await handler();

    // Both models priced entirely from bulk — no per-model Query fallback.
    // (The precise signal is PricingQueryFallbackUsed, which fires inside
    // resolveModelPricing only when bulk misses a model+region. Raw GetProducts
    // call count is NOT a valid proxy here: the handler's separate Nova
    // short-name reconciliation pass always issues a few GetProducts calls.)
    expect(captured().filter((m) => m.name === 'PricingQueryFallbackUsed')).toHaveLength(0);
    expect(out.gaps).toEqual([]);

    // Both offer files loaded for the region (the FoundationModels half is the
    // one that used to be dropped).
    const codes = loadCalls.filter((c) => c.region === 'us-east-1').map((c) => c.serviceCode).sort();
    expect(codes).toEqual(['AmazonBedrock', 'AmazonBedrockFoundationModels']);

    // Both models written (gpt-oss via AmazonBedrock `model`, Claude via
    // FoundationModels `servicename`).
    expect(putModels()).toContain('openai.gpt-oss-120b-1:0');
    expect(putModels()).toContain('anthropic.claude-opus-4-7-v1:0');
  });

  it('falls back to GetProducts (and emits PricingQueryFallbackUsed) only for a model bulk cannot price', async () => {
    // A model neither offer file knows about → bulk misses → Query fallback.
    bedrockSendMock.mockResolvedValue({
      modelSummaries: [
        { modelId: 'vendor.unknown-model-v9:0', modelName: 'Unknown Model 9', providerName: 'Vendor', modelLifecycle: { status: 'ACTIVE' } },
      ],
    });

    const handler = await importHandler();
    await handler();

    // Bulk missed → the Query API was consulted at least once for this region.
    expect(getProductsCalls()).toBeGreaterThan(0);
    const fb = captured().filter((m) => m.name === 'PricingQueryFallbackUsed');
    expect(fb.length).toBeGreaterThan(0);
    expect(fb[0].value).toBe(1);
  });
});
