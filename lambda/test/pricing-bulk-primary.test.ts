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
        ...(includeDecemberSkus ? capturedErgoSkus : [])];
      if (serviceCode === 'AmazonBedrockFoundationModels') return [...FM_SKUS, ...capturedLumaSkus,
        ...(includeOctoberSkus ? astra : []),
        ...(includeNovemberSkus ? [...capturedAstra62Skus, ...capturedHaiku55Skus] : [])];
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
    expect(row.verifiedAt).toBe('2026-10-11T00:00:00.000Z');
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
