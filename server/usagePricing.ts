/**
 * Ported from pingdotgg/t3code (apps/server/src/usage/usagePricing.ts).
 *
 * Parses LiteLLM's `model_prices_and_context_window.json` into a normalized
 * rate table supporting:
 *  - standard / fast (_priority or provider_specific_entry.fast) / ultrafast speeds
 *  - tiered context pricing (`input_cost_per_token_above_<N>k_tokens`)
 *  - 5-minute and 1-hour cache creation rates + cache read rates
 *  - first-party bare-model alias resolution & safe reseller merging
 *  - API-equivalent cost breakdown by category + cache savings USD
 */

export type UsageSpeed = "standard" | "fast" | "ultrafast";
export type UsageCostSource = "modelPriced" | "providerReported" | "unpriced";

export interface UsageTokenTotals {
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
}

export interface UsageCategoryCost {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
}

export interface UsageModelPriceOverride {
  readonly inputCostPerMillionTokens: number;
  readonly outputCostPerMillionTokens: number;
  readonly cacheReadCostPerMillionTokens?: number;
  readonly cacheWriteCostPerMillionTokens?: number;
}

export interface TokenRates {
  readonly inputCostPerToken: number;
  readonly outputCostPerToken: number;
  readonly cacheReadCostPerToken: number;
  readonly cacheCreationCostPerToken: number;
  /** Cache writes with a 1-hour TTL; falls back to the 5-minute rate when unpublished. */
  readonly cacheCreation1hCostPerToken: number;
}

interface SpeedRates extends TokenRates {
  readonly fast: TokenRates | null;
  readonly ultrafast: TokenRates | null;
}

/** A request whose prompt exceeds `thresholdTokens` bills every token at this tier. */
interface ContextTier {
  readonly thresholdTokens: number;
  readonly rate: SpeedRates;
}

/** Omits LiteLLM's flex and batches variants, which transcripts do not record. */
export interface ModelRate extends SpeedRates {
  /** Sorted by descending threshold. */
  readonly contextTiers: readonly ContextTier[];
}

export type RateTable = ReadonlyMap<string, ModelRate>;

export interface PricedRecord {
  readonly model: string;
  readonly rateModel?: string;
  readonly totals: UsageTokenTotals;
  readonly cacheCreation1hTokens?: number;
  readonly speed: UsageSpeed;
  readonly reportedCostUsd: number | null;
}

export interface PricedUsage {
  readonly costUsd: number;
  readonly costSource: UsageCostSource;
  readonly categoryCostUsd: UsageCategoryCost | null;
  readonly speedPremiumUsd: number;
}

export function createOverrideRateTable(
  overrides: Readonly<Record<string, UsageModelPriceOverride>>
): RateTable {
  return new Map(
    Object.entries(overrides).map(([model, prices]) => {
      const cacheCreationCostPerToken =
        (prices.cacheWriteCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1_000_000;
      return [
        model.trim().toLowerCase(),
        {
          inputCostPerToken: prices.inputCostPerMillionTokens / 1_000_000,
          outputCostPerToken: prices.outputCostPerMillionTokens / 1_000_000,
          cacheReadCostPerToken:
            (prices.cacheReadCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1_000_000,
          cacheCreationCostPerToken,
          cacheCreation1hCostPerToken: cacheCreationCostPerToken,
          fast: null,
          ultrafast: null,
          contextTiers: [],
        },
      ];
    })
  );
}

type LiteLlmEntry = Readonly<Record<string, unknown>>;

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

const EMPTY_CONTEXT_TIERS: readonly ContextTier[] = [];
const CONTEXT_TIER_PREFIX = "input_cost_per_token_above_";

// Missing cache rates fall back to input pricing, and a missing 1-hour write rate to the 5-minute one.
function readTokenRates(
  entry: LiteLlmEntry,
  suffix: string,
  standard?: TokenRates,
  outputFallback?: number
): TokenRates | null {
  const isBase = suffix.length === 0;
  const input = finiteNumber(
    isBase ? entry["input_cost_per_token"] : entry[`input_cost_per_token${suffix}`]
  );
  const output =
    finiteNumber(
      isBase ? entry["output_cost_per_token"] : entry[`output_cost_per_token${suffix}`]
    ) ??
    outputFallback ??
    null;
  if (input === null || output === null) return null;

  const hasStdRatio = standard !== undefined && standard.inputCostPerToken > 0;
  const rawRead = finiteNumber(
    isBase ? entry["cache_read_input_token_cost"] : entry[`cache_read_input_token_cost${suffix}`]
  );
  const cacheReadCostPerToken =
    rawRead !== null
      ? rawRead
      : hasStdRatio
        ? (standard.cacheReadCostPerToken / standard.inputCostPerToken) * input
        : input;

  const rawCreate = finiteNumber(
    isBase
      ? entry["cache_creation_input_token_cost"]
      : entry[`cache_creation_input_token_cost${suffix}`]
  );
  const cacheCreationCostPerToken =
    rawCreate !== null
      ? rawCreate
      : hasStdRatio
        ? (standard.cacheCreationCostPerToken / standard.inputCostPerToken) * input
        : input;

  const rawCreate1h = finiteNumber(
    isBase
      ? entry["cache_creation_input_token_cost_above_1hr"]
      : entry[`cache_creation_input_token_cost_above_1hr${suffix}`]
  );
  const cacheCreation1hCostPerToken =
    rawCreate1h !== null
      ? rawCreate1h
      : hasStdRatio
        ? (standard.cacheCreation1hCostPerToken / standard.inputCostPerToken) * input
        : cacheCreationCostPerToken;

  return {
    inputCostPerToken: input,
    outputCostPerToken: output,
    cacheReadCostPerToken,
    cacheCreationCostPerToken,
    cacheCreation1hCostPerToken,
  };
}

function scaleTokenRates(rates: TokenRates, multiple: number): TokenRates {
  return {
    inputCostPerToken: rates.inputCostPerToken * multiple,
    outputCostPerToken: rates.outputCostPerToken * multiple,
    cacheReadCostPerToken: rates.cacheReadCostPerToken * multiple,
    cacheCreationCostPerToken: rates.cacheCreationCostPerToken * multiple,
    cacheCreation1hCostPerToken: rates.cacheCreation1hCostPerToken * multiple,
  };
}

function fastMultiplier(entry: LiteLlmEntry): number | null {
  const specific = entry["provider_specific_entry"];
  if (typeof specific !== "object" || specific === null) return null;
  const fast = finiteNumber((specific as Record<string, unknown>)["fast"]);
  return fast !== null && fast > 0 ? fast : null;
}

function readSpeedRates(entry: LiteLlmEntry, standard: TokenRates, suffix = ""): SpeedRates {
  const multiple = fastMultiplier(entry);
  return {
    ...standard,
    fast:
      multiple === null
        ? readTokenRates(entry, `${suffix}_priority`, standard)
        : scaleTokenRates(standard, multiple),
    ultrafast: readTokenRates(entry, `${suffix}_ultrafast`, standard),
  };
}

const CONTEXT_TIER_INPUT_KEY =
  /^input_cost_per_token_above_(\d{1,7})k_tokens(?:_priority|_ultrafast)?$/;

// Fields a tier omits fall back to base rates, so a priority-only tier still prices standard requests at base.
function readContextTiers(entry: LiteLlmEntry, base: TokenRates): readonly ContextTier[] {
  let thresholds: Set<string> | null = null;
  for (const key in entry) {
    if (!key.startsWith(CONTEXT_TIER_PREFIX)) continue;
    const match = CONTEXT_TIER_INPUT_KEY.exec(key);
    if (match !== null) {
      if (thresholds === null) thresholds = new Set();
      thresholds.add(match[1]!);
    }
  }
  if (thresholds === null) return EMPTY_CONTEXT_TIERS;
  const tiers: ContextTier[] = [];
  for (const threshold of thresholds) {
    const suffix = `_above_${threshold}k_tokens`;
    const standard = readTokenRates(entry, suffix, base, base.outputCostPerToken) ?? base;
    tiers.push({
      thresholdTokens: Number(threshold) * 1_000,
      rate: readSpeedRates(entry, standard, suffix),
    });
  }
  if (tiers.length > 1) tiers.sort((a, b) => b.thresholdTokens - a.thresholdTokens);
  return tiers;
}

// LiteLLM prefixes for the model makers' own APIs; their price beats a cloud's or reseller's for a bare name.
const FIRST_PARTY_PROVIDERS = new Set([
  "anthropic",
  "dashscope",
  "deepseek",
  "gemini",
  "meta",
  "mistral",
  "openai",
  "xai",
  "zai",
]);

function parseNumericString(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

/**
 * Parses OpenRouter's `/api/v1/models` response into a RateTable as a fallback
 * when LiteLLM's pricing JSON is unavailable. Skips suffixed variants like
 * `:batch` or `:free` so canonical model names keep standard list prices.
 */
export function parseOpenRouterRateTable(document: unknown): RateTable {
  const table = new Map<string, ModelRate>();
  if (typeof document !== "object" || document === null) return table;
  const data = (document as { data?: unknown }).data;
  if (!Array.isArray(data)) return table;

  const parsePricingObj = (
    pricing: Record<string, unknown>,
    base?: TokenRates
  ): TokenRates | null => {
    const input = parseNumericString(pricing["prompt"]);
    const output = parseNumericString(pricing["completion"]) ?? base?.outputCostPerToken ?? null;
    if (input === null || output === null) return null;
    const cacheRead =
      parseNumericString(pricing["input_cache_read"]) ??
      (base && base.inputCostPerToken > 0
        ? (base.cacheReadCostPerToken / base.inputCostPerToken) * input
        : input);
    const cacheWrite =
      parseNumericString(pricing["input_cache_write"]) ??
      (base && base.inputCostPerToken > 0
        ? (base.cacheCreationCostPerToken / base.inputCostPerToken) * input
        : input);
    return {
      inputCostPerToken: input,
      outputCostPerToken: output,
      cacheReadCostPerToken: cacheRead,
      cacheCreationCostPerToken: cacheWrite,
      cacheCreation1hCostPerToken: cacheWrite,
    };
  };

  for (const item of data) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    const rawId = typeof rec["id"] === "string" ? rec["id"].trim() : "";
    if (!rawId || rawId.includes(":")) continue;

    const pricing = rec["pricing"];
    if (typeof pricing !== "object" || pricing === null) continue;
    const pricingRec = pricing as Record<string, unknown>;
    const standard = parsePricingObj(pricingRec);
    if (standard === null) continue;

    const contextTiers: ContextTier[] = [];
    if (Array.isArray(pricingRec["overrides"])) {
      for (const ov of pricingRec["overrides"]) {
        if (typeof ov !== "object" || ov === null) continue;
        const ovRec = ov as Record<string, unknown>;
        const threshold = parseNumericString(ovRec["min_prompt_tokens"]);
        if (threshold === null || threshold <= 0) continue;
        const tierRates = parsePricingObj(ovRec, standard);
        if (tierRates === null) continue;
        contextTiers.push({
          thresholdTokens: threshold,
          rate: { ...tierRates, fast: null, ultrafast: null },
        });
      }
      contextTiers.sort((a, b) => b.thresholdTokens - a.thresholdTokens);
    }

    const rate: ModelRate = {
      ...standard,
      fast: null,
      ultrafast: null,
      contextTiers,
    };

    const key = normalizeRateKey(rawId);
    table.set(key, rate);
    const bare = bareModelName(key);
    if (bare.length > 0 && bare !== key && !table.has(bare)) {
      table.set(bare, rate);
    }
  }

  return table;
}

/** Drops models missing input or output rates to avoid understating cost. */
export function parseRateTable(document: unknown): RateTable {
  const table = new Map<string, ModelRate>();
  if (typeof document !== "object" || document === null) return table;

  for (const [name, raw] of Object.entries(document as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as LiteLlmEntry;
    const standard = readTokenRates(entry, "");
    if (standard === null) continue;

    const key = normalizeRateKey(name);
    if (key.length === 0) continue;
    table.set(key, {
      ...readSpeedRates(entry, standard),
      contextTiers: readContextTiers(entry, standard),
    });
  }

  const aliasCandidates = new Map<string, { rate: ModelRate | null; firstParty: boolean }>();
  for (const [key, rate] of table) {
    const slash = key.indexOf("/");
    const alias = slash === -1 ? bedrockBaseModelName(key) : bareModelName(key);
    if (alias.length === 0 || alias === key || table.has(alias)) continue;
    const firstParty = slash !== -1 && FIRST_PARTY_PROVIDERS.has(key.slice(0, slash));
    const held = aliasCandidates.get(alias);
    if (held === undefined || (firstParty && !held.firstParty)) {
      aliasCandidates.set(alias, { rate, firstParty });
    } else if (held.rate !== null && firstParty === held.firstParty) {
      aliasCandidates.set(alias, { rate: mergeAliasRate(held.rate, rate), firstParty });
    }
  }
  for (const [alias, { rate }] of aliasCandidates) {
    if (rate !== null) table.set(alias, rate);
  }

  return table;
}

function sameTokenRates(a: TokenRates | null, b: TokenRates | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.inputCostPerToken === b.inputCostPerToken &&
    a.outputCostPerToken === b.outputCostPerToken &&
    a.cacheReadCostPerToken === b.cacheReadCostPerToken &&
    a.cacheCreationCostPerToken === b.cacheCreationCostPerToken &&
    a.cacheCreation1hCostPerToken === b.cacheCreation1hCostPerToken
  );
}

// Resellers often omit speed and context tiers, so a missing tier fills from the other entry instead of conflicting.
function mergeSpeedRates(a: SpeedRates, b: SpeedRates): SpeedRates | null {
  const fast = a.fast ?? b.fast;
  const ultrafast = a.ultrafast ?? b.ultrafast;
  if (
    !sameTokenRates(a, b) ||
    !sameTokenRates(fast, b.fast ?? fast) ||
    !sameTokenRates(ultrafast, b.ultrafast ?? ultrafast)
  ) {
    return null;
  }
  return { ...a, fast, ultrafast };
}

function mergeContextTiers(
  a: readonly ContextTier[],
  b: readonly ContextTier[]
): readonly ContextTier[] | null {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  if (a.length !== b.length) return null;
  const merged: ContextTier[] = [];
  for (const [index, tier] of a.entries()) {
    const other = b[index]!;
    const rate = mergeSpeedRates(tier.rate, other.rate);
    if (tier.thresholdTokens !== other.thresholdTokens || rate === null) return null;
    merged.push({ thresholdTokens: tier.thresholdTokens, rate });
  }
  return merged;
}

function mergeAliasRate(a: ModelRate, b: ModelRate): ModelRate | null {
  const speeds = mergeSpeedRates(a, b);
  const contextTiers = mergeContextTiers(a.contextTiers, b.contextTiers);
  return speeds === null || contextTiers === null ? null : { ...speeds, contextTiers };
}

function promptTokens(totals: UsageTokenTotals): number {
  return totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens;
}

// A tier without the requested speed keeps the base tier's rate for that speed.
export function ratesAt(rate: ModelRate, speed: UsageSpeed, totals: UsageTokenTotals): TokenRates {
  const tiers = rate.contextTiers;
  let tier: SpeedRates | undefined;
  if (tiers.length > 0) {
    const prompt = promptTokens(totals);
    for (let i = 0; i < tiers.length; i++) {
      if (prompt > tiers[i]!.thresholdTokens) {
        tier = tiers[i]!.rate;
        break;
      }
    }
  }
  if (speed === "standard") return tier ?? rate;
  return tier?.[speed] ?? rate[speed] ?? tier ?? rate;
}

function normalizeRateKey(model: string): string {
  return model.trim().toLowerCase();
}

function bareModelName(key: string): string {
  const slash = key.lastIndexOf("/");
  return slash === -1 ? key : key.slice(slash + 1);
}

// Only Bedrock's base ID gives a bare alias; its regional (us., eu.) and GovCloud IDs carry markups.
function bedrockBaseModelName(key: string): string {
  return key.startsWith("anthropic.") ? key.slice("anthropic.".length) : key;
}

// Price Claude's bracketed context variants at the base tier, the only name the rate table knows.
function stripVariantSuffix(key: string): string {
  const bracket = key.indexOf("[");
  return bracket === -1 ? key : key.slice(0, bracket);
}

// Synthetic messages are unbilled; bare family names are generation-ambiguous and remain unpriced.
const UNPRICEABLE_MODELS = new Set([
  "<synthetic>",
  "synthetic",
  "opus",
  "sonnet",
  "haiku",
  "fable",
]);

// Immutable tables permit caching rates across twice-per-record pricing lookups.
const resolvedRates = new WeakMap<RateTable, Map<string, ModelRate | null>>();

export function lookupRate(table: RateTable, model: string): ModelRate | null {
  let resolved = resolvedRates.get(table);
  if (resolved === undefined) {
    resolved = new Map();
    resolvedRates.set(table, resolved);
  }
  let rate = resolved.get(model);
  if (rate === undefined) {
    rate = resolveRate(table, model);
    resolved.set(model, rate);
  }
  return rate;
}

export function isUnlistedModel(table: RateTable, model: string): boolean {
  const bareName = bareModelName(stripVariantSuffix(normalizeRateKey(model)));
  return (
    bareName.length > 0 && !UNPRICEABLE_MODELS.has(bareName) && lookupRate(table, model) === null
  );
}

function resolveRate(table: RateTable, model: string): ModelRate | null {
  const key = stripVariantSuffix(normalizeRateKey(model));
  const bareName = bareModelName(key);
  if (bareName.length === 0 || UNPRICEABLE_MODELS.has(bareName)) return null;
  return table.get(key) ?? table.get(bareName) ?? null;
}

function recordRate(table: RateTable, record: PricedRecord): ModelRate | null {
  const rate = record.rateModel === undefined ? null : lookupRate(table, record.rateModel);
  return rate ?? lookupRate(table, record.model);
}

function costByCategory(record: PricedRecord, rates: TokenRates): UsageCategoryCost {
  const { totals } = record;
  const oneHour = Math.min(record.cacheCreation1hTokens ?? 0, totals.cacheCreationTokens);
  return {
    input: totals.uncachedInputTokens * rates.inputCostPerToken,
    cacheRead: totals.cachedInputTokens * rates.cacheReadCostPerToken,
    cacheWrite:
      (totals.cacheCreationTokens - oneHour) * rates.cacheCreationCostPerToken +
      oneHour * rates.cacheCreation1hCostPerToken,
    output: totals.outputTokens * rates.outputCostPerToken,
  };
}

function sumCategories(cost: UsageCategoryCost): number {
  return cost.input + cost.cacheRead + cost.cacheWrite + cost.output;
}

/** Reasoning tokens are already included in outputTokens; do not charge twice. */
export function priceUsage(
  table: RateTable,
  record: PricedRecord,
  overrides?: RateTable
): PricedUsage {
  const { model, totals, reportedCostUsd } = record;
  const override = overrides?.get(model.trim().toLowerCase());
  const reported =
    override === undefined && reportedCostUsd !== null && Number.isFinite(reportedCostUsd)
      ? reportedCostUsd
      : null;
  const unsplit = (costUsd: number, costSource: UsageCostSource): PricedUsage => ({
    costUsd,
    costSource,
    categoryCostUsd: null,
    speedPremiumUsd: 0,
  });
  const rate = override ?? recordRate(table, record);
  if (rate === null) {
    return reported === null ? unsplit(0, "unpriced") : unsplit(reported, "providerReported");
  }

  const listCost = costByCategory(record, ratesAt(rate, record.speed, totals));
  const listCostUsd = sumCategories(listCost);
  if (reported !== null && listCostUsd <= 0) return unsplit(reported, "providerReported");
  const premiumUsd =
    record.speed === "standard"
      ? 0
      : listCostUsd - sumCategories(costByCategory(record, ratesAt(rate, "standard", totals)));
  const scale = reported === null ? 1 : reported / listCostUsd;
  return {
    costUsd: reported ?? listCostUsd,
    costSource: reported === null ? "modelPriced" : "providerReported",
    categoryCostUsd: {
      input: listCost.input * scale,
      cacheRead: listCost.cacheRead * scale,
      cacheWrite: listCost.cacheWrite * scale,
      output: listCost.output * scale,
    },
    speedPremiumUsd: premiumUsd * scale,
  };
}

export function cacheSavingsUsd(
  table: RateTable,
  record: PricedRecord,
  overrides?: RateTable
): number {
  const rate = overrides?.get(record.model.trim().toLowerCase()) ?? recordRate(table, record);
  if (rate === null) return 0;
  const rates = ratesAt(rate, record.speed, record.totals);
  return Math.max(
    0,
    record.totals.cachedInputTokens * (rates.inputCostPerToken - rates.cacheReadCostPerToken)
  );
}
