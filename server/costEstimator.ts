/**
 * Cost estimation service ported from pingdotgg/t3code's UsageService + UsageAggregator.
 *
 * Scans local Claude Code, Codex, Antigravity, and Pi session logs, deduplicates
 * records across resumed/forked transcripts, prices them against LiteLLM's live
 * model rate table (cached 24h on disk), and aggregates API-equivalent costs,
 * cache savings, category splits, and per-pool / per-model breakdowns.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  CostEstimateSummary,
  CostRatesSource,
  CostWindow,
  ModelCostBreakdown,
  PoolCostBreakdown,
} from "../shared/types";
import {
  createOverrideRateTable,
  lookupRate,
  parseOpenRouterRateTable,
  parseRateTable,
  ratesAt,
  type ModelRate,
  type RateTable,
  type UsageCategoryCost,
  type UsageModelPriceOverride,
  type UsageTokenTotals,
} from "./usagePricing";
import { LocalUsageScanner, type UsageRecord, type UsageScanRoots } from "./usageScanner";

const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const OPENROUTER_RATES_URL = "https://openrouter.ai/api/v1/models";
const RATES_TTL_MS = 24 * 60 * 60 * 1000;
const RATES_FAILURE_BACKOFF_MS = 10 * 60 * 1000;
const MAX_RATES_RESPONSE_BYTES = 15 * 1024 * 1024;
const SUMMARY_CACHE_TTL_MS = 60_000;

const WINDOW_MS: Record<CostWindow, number> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

const POOL_LABELS: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  "antigravity:gemini": "Antigravity (Gemini)",
  "antigravity:3p": "Antigravity (Claude & GPT)",
  glm: "GLM Coding Plan",
  alibaba: "Alibaba Token Plan",
  pi: "Pi (Other)",
};

/**
 * Fallback rates (USD per 1M tokens) used ONLY when a model is not yet listed
 * in LiteLLM's live table. LiteLLM always wins when present.
 */
const FALLBACK_MODEL_PRICES: Record<string, UsageModelPriceOverride> = {
  "claude-opus-5-5": {
    inputCostPerMillionTokens: 15,
    outputCostPerMillionTokens: 75,
    cacheReadCostPerMillionTokens: 1.5,
    cacheWriteCostPerMillionTokens: 18.75,
  },
  "claude-sonnet-5-5": {
    inputCostPerMillionTokens: 3,
    outputCostPerMillionTokens: 15,
    cacheReadCostPerMillionTokens: 0.3,
    cacheWriteCostPerMillionTokens: 3.75,
  },
  "claude-haiku-5-5": {
    inputCostPerMillionTokens: 0.8,
    outputCostPerMillionTokens: 4,
    cacheReadCostPerMillionTokens: 0.08,
    cacheWriteCostPerMillionTokens: 1.0,
  },
  "claude-fable-5-2": {
    inputCostPerMillionTokens: 20,
    outputCostPerMillionTokens: 100,
    cacheReadCostPerMillionTokens: 2.0,
    cacheWriteCostPerMillionTokens: 25.0,
  },
  "gpt-6.2-astra": {
    inputCostPerMillionTokens: 10,
    outputCostPerMillionTokens: 40,
    cacheReadCostPerMillionTokens: 1.0,
    cacheWriteCostPerMillionTokens: 10,
  },
  "gpt-6.2-sol": {
    inputCostPerMillionTokens: 2.5,
    outputCostPerMillionTokens: 10,
    cacheReadCostPerMillionTokens: 0.25,
    cacheWriteCostPerMillionTokens: 2.5,
  },
  "gpt-6.1-terra": {
    inputCostPerMillionTokens: 2.0,
    outputCostPerMillionTokens: 8,
    cacheReadCostPerMillionTokens: 0.2,
    cacheWriteCostPerMillionTokens: 2.0,
  },
  "gemini-4-neon": {
    inputCostPerMillionTokens: 2.5,
    outputCostPerMillionTokens: 15,
    cacheReadCostPerMillionTokens: 0.25,
    cacheWriteCostPerMillionTokens: 2.5,
  },
  "gemini-4-carbon": {
    inputCostPerMillionTokens: 1.25,
    outputCostPerMillionTokens: 10,
    cacheReadCostPerMillionTokens: 0.125,
    cacheWriteCostPerMillionTokens: 1.25,
  },
  "gemini-3.8-flash": {
    inputCostPerMillionTokens: 0.3,
    outputCostPerMillionTokens: 2.5,
    cacheReadCostPerMillionTokens: 0.03,
    cacheWriteCostPerMillionTokens: 0.3,
  },
  "glm-5.4": {
    inputCostPerMillionTokens: 1.0,
    outputCostPerMillionTokens: 3.2,
    cacheReadCostPerMillionTokens: 0.2,
    cacheWriteCostPerMillionTokens: 1.0,
  },
  "glm-5.3": {
    inputCostPerMillionTokens: 0.6,
    outputCostPerMillionTokens: 2.2,
    cacheReadCostPerMillionTokens: 0.12,
    cacheWriteCostPerMillionTokens: 0.6,
  },
  "glm-5.3-flash": {
    inputCostPerMillionTokens: 0.15,
    outputCostPerMillionTokens: 0.6,
    cacheReadCostPerMillionTokens: 0.03,
    cacheWriteCostPerMillionTokens: 0.15,
  },
};

const FALLBACK_RATE_TABLE = createOverrideRateTable(FALLBACK_MODEL_PRICES);

function defaultRatesCachePath(): string {
  return path.join(
    os.homedir(),
    ".paseo",
    "plugin-data",
    "quota-advisor",
    "litellm-rates-cache.json"
  );
}

export function mapRecordToPool(record: Pick<UsageRecord, "provider" | "model">): string {
  if (record.provider === "claude") return "claude";
  if (record.provider === "codex") return "codex";
  if (record.provider === "antigravity") {
    return record.model.toLowerCase().startsWith("gemini") ? "antigravity:gemini" : "antigravity:3p";
  }
  const lower = record.model.toLowerCase();
  if (lower.startsWith("zai") || lower.startsWith("glm-")) {
    return "glm";
  }
  if (lower.startsWith("alibaba") || lower.startsWith("dashscope") || lower.startsWith("qwen")) {
    return "alibaba";
  }
  return "pi";
}

/**
 * Deduplicate records sharing a billed message key by keeping each token channel's
 * maximum and the larger reported cost (ported from t3code's `mergeUsageCopies`).
 */
export function deduplicateRecords(records: readonly UsageRecord[]): UsageRecord[] {
  const seen = new Map<string, UsageRecord>();
  let cloned: Set<string> | null = null;
  const unkeyed: UsageRecord[] = [];

  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    const key = record.dedupeKey;
    if (key === null) {
      unkeyed.push(record);
      continue;
    }
    const prev = seen.get(key);
    if (prev === undefined) {
      seen.set(key, record);
      continue;
    }
    const a = prev.totals;
    const b = record.totals;
    const reportedCostUsd =
      prev.reportedCostUsd === null || record.reportedCostUsd === null
        ? (prev.reportedCostUsd ?? record.reportedCostUsd)
        : Math.max(prev.reportedCostUsd, record.reportedCostUsd);
    const cacheCreation1hTokens = Math.max(
      prev.cacheCreation1hTokens ?? 0,
      record.cacheCreation1hTokens ?? 0
    );

    // Fast path: prev already dominates record in every channel
    if (
      b.uncachedInputTokens <= a.uncachedInputTokens &&
      b.cachedInputTokens <= a.cachedInputTokens &&
      b.cacheCreationTokens <= a.cacheCreationTokens &&
      b.outputTokens <= a.outputTokens &&
      b.reasoningTokens <= a.reasoningTokens &&
      reportedCostUsd === prev.reportedCostUsd &&
      cacheCreation1hTokens === (prev.cacheCreation1hTokens ?? 0)
    ) {
      continue;
    }

    if (cloned !== null && cloned.has(key)) {
      const mPrev = prev as {
        totals: { -readonly [K in keyof UsageTokenTotals]: number };
        reportedCostUsd: number | null;
        cacheCreation1hTokens?: number;
      };
      if (b.uncachedInputTokens > mPrev.totals.uncachedInputTokens) mPrev.totals.uncachedInputTokens = b.uncachedInputTokens;
      if (b.cachedInputTokens > mPrev.totals.cachedInputTokens) mPrev.totals.cachedInputTokens = b.cachedInputTokens;
      if (b.cacheCreationTokens > mPrev.totals.cacheCreationTokens) mPrev.totals.cacheCreationTokens = b.cacheCreationTokens;
      if (b.outputTokens > mPrev.totals.outputTokens) mPrev.totals.outputTokens = b.outputTokens;
      if (b.reasoningTokens > mPrev.totals.reasoningTokens) mPrev.totals.reasoningTokens = b.reasoningTokens;
      mPrev.reportedCostUsd = reportedCostUsd;
      if (cacheCreation1hTokens > 0) mPrev.cacheCreation1hTokens = cacheCreation1hTokens;
    } else {
      if (cloned === null) cloned = new Set();
      cloned.add(key);
      seen.set(key, {
        ...prev,
        ...(cacheCreation1hTokens > 0 ? { cacheCreation1hTokens } : {}),
        totals: {
          uncachedInputTokens: Math.max(a.uncachedInputTokens, b.uncachedInputTokens),
          cachedInputTokens: Math.max(a.cachedInputTokens, b.cachedInputTokens),
          cacheCreationTokens: Math.max(a.cacheCreationTokens, b.cacheCreationTokens),
          outputTokens: Math.max(a.outputTokens, b.outputTokens),
          reasoningTokens: Math.max(a.reasoningTokens, b.reasoningTokens),
        },
        reportedCostUsd,
      });
    }
  }

  const out: UsageRecord[] = new Array(seen.size + unkeyed.length);
  let idx = 0;
  for (const r of seen.values()) out[idx++] = r;
  for (let i = 0; i < unkeyed.length; i++) out[idx++] = unkeyed[i]!;
  return out;
}

function emptyTotals(): { -readonly [K in keyof UsageTokenTotals]: number } {
  return {
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  };
}

function sumTokens(t: UsageTokenTotals): number {
  return t.uncachedInputTokens + t.cachedInputTokens + t.cacheCreationTokens + t.outputTokens;
}

function computeCacheHitPct(t: UsageTokenTotals): number {
  const prompt = t.uncachedInputTokens + t.cachedInputTokens + t.cacheCreationTokens;
  if (prompt <= 0) return 0;
  return Math.round((t.cachedInputTokens / prompt) * 1000) / 10;
}

function roundUsd(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}

export function aggregateCostSummary(
  records: readonly UsageRecord[],
  rates: RateTable,
  window: CostWindow,
  ratesUpdatedAt: string | null,
  nowIso: string = new Date().toISOString(),
  ratesSource: CostRatesSource = "litellm"
): CostEstimateSummary {
  const deduped = deduplicateRecords(records);

  const totals = emptyTotals();
  const category: { -readonly [K in keyof UsageCategoryCost]: number } = {
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
  };
  let totalCostUsd = 0;
  let totalCacheSavingsUsd = 0;
  let totalSpeedPremiumUsd = 0;
  let unpricedRecords = 0;
  const unpricedModels = new Set<string>();

  type PoolAcc = {
    pool: string;
    label: string;
    costUsd: number;
    cacheSavingsUsd: number;
    totals: ReturnType<typeof emptyTotals>;
    records: number;
    unpricedRecords: number;
  };
  type ModelAcc = {
    model: string;
    provider: string;
    pool: string;
    costUsd: number;
    cacheSavingsUsd: number;
    totals: ReturnType<typeof emptyTotals>;
    records: number;
    unpriced: boolean;
  };

  const poolMap = new Map<string, PoolAcc>();
  const modelMap = new Map<string, ModelAcc>();
  // Per-call cache for (rateModel, model) -> resolved ModelRate | null, avoiding 3-6x Map/normalize lookups per record
  const rateCache = new Map<string, ModelRate | null>();
  const poolNameCache = new Map<string, string>();

  for (let i = 0; i < deduped.length; i++) {
    const record = deduped[i]!;
    const rModel = record.rateModel;
    const rateKey = rModel !== undefined ? `${rModel}\0${record.model}` : record.model;
    let rate = rateCache.get(rateKey);
    if (rate === undefined) {
      rate =
        (rModel !== undefined ? lookupRate(rates, rModel) : null) ??
        lookupRate(rates, record.model) ??
        (rModel !== undefined ? lookupRate(FALLBACK_RATE_TABLE, rModel) : null) ??
        lookupRate(FALLBACK_RATE_TABLE, record.model);
      rateCache.set(rateKey, rate);
    }

    const rt = record.totals;
    const reported =
      record.reportedCostUsd !== null && Number.isFinite(record.reportedCostUsd)
        ? record.reportedCostUsd
        : null;

    let recCostUsd = 0;
    let recSavedUsd = 0;
    let recSpeedPremiumUsd = 0;
    let recUnpriced = false;

    if (rate === null) {
      if (reported !== null) {
        recCostUsd = reported;
      } else {
        recUnpriced = true;
      }
    } else {
      const tr = ratesAt(rate, record.speed, rt);
      const oneHour = Math.min(record.cacheCreation1hTokens ?? 0, rt.cacheCreationTokens);
      const cIn = rt.uncachedInputTokens * tr.inputCostPerToken;
      const cRead = rt.cachedInputTokens * tr.cacheReadCostPerToken;
      const cWrite =
        (rt.cacheCreationTokens - oneHour) * tr.cacheCreationCostPerToken +
        oneHour * tr.cacheCreation1hCostPerToken;
      const cOut = rt.outputTokens * tr.outputCostPerToken;
      const listCostUsd = cIn + cRead + cWrite + cOut;

      const diffRate = tr.inputCostPerToken - tr.cacheReadCostPerToken;
      if (diffRate > 0 && rt.cachedInputTokens > 0) {
        recSavedUsd = rt.cachedInputTokens * diffRate;
      }

      if (reported !== null && listCostUsd <= 0) {
        recCostUsd = reported;
      } else {
        let premiumUsd = 0;
        if (record.speed !== "standard") {
          const stdTr = ratesAt(rate, "standard", rt);
          const stdCostUsd =
            rt.uncachedInputTokens * stdTr.inputCostPerToken +
            rt.cachedInputTokens * stdTr.cacheReadCostPerToken +
            (rt.cacheCreationTokens - oneHour) * stdTr.cacheCreationCostPerToken +
            oneHour * stdTr.cacheCreation1hCostPerToken +
            rt.outputTokens * stdTr.outputCostPerToken;
          premiumUsd = listCostUsd - stdCostUsd;
        }
        const scale = reported === null ? 1 : reported / listCostUsd;
        recCostUsd = reported ?? listCostUsd;
        recSpeedPremiumUsd = premiumUsd * scale;
        category.input += cIn * scale;
        category.cacheRead += cRead * scale;
        category.cacheWrite += cWrite * scale;
        category.output += cOut * scale;
      }
    }

    totalCostUsd += recCostUsd;
    totalCacheSavingsUsd += recSavedUsd;
    totalSpeedPremiumUsd += recSpeedPremiumUsd;

    if (recUnpriced) {
      unpricedRecords += 1;
      unpricedModels.add(record.model);
    }

    totals.uncachedInputTokens += rt.uncachedInputTokens;
    totals.cachedInputTokens += rt.cachedInputTokens;
    totals.cacheCreationTokens += rt.cacheCreationTokens;
    totals.outputTokens += rt.outputTokens;
    totals.reasoningTokens += rt.reasoningTokens;

    const mKey = `${record.provider}\0${record.model}`;
    let pool = poolNameCache.get(mKey);
    if (pool === undefined) {
      pool = mapRecordToPool(record);
      poolNameCache.set(mKey, pool);
    }

    let pAcc = poolMap.get(pool);
    if (!pAcc) {
      pAcc = {
        pool,
        label: POOL_LABELS[pool] ?? pool,
        costUsd: 0,
        cacheSavingsUsd: 0,
        totals: emptyTotals(),
        records: 0,
        unpricedRecords: 0,
      };
      poolMap.set(pool, pAcc);
    }
    pAcc.costUsd += recCostUsd;
    pAcc.cacheSavingsUsd += recSavedUsd;
    pAcc.records += 1;
    if (recUnpriced) pAcc.unpricedRecords += 1;
    pAcc.totals.uncachedInputTokens += rt.uncachedInputTokens;
    pAcc.totals.cachedInputTokens += rt.cachedInputTokens;
    pAcc.totals.cacheCreationTokens += rt.cacheCreationTokens;
    pAcc.totals.outputTokens += rt.outputTokens;
    pAcc.totals.reasoningTokens += rt.reasoningTokens;

    let mAcc = modelMap.get(mKey);
    if (!mAcc) {
      mAcc = {
        model: record.model,
        provider: record.provider,
        pool,
        costUsd: 0,
        cacheSavingsUsd: 0,
        totals: emptyTotals(),
        records: 0,
        unpriced: recUnpriced,
      };
      modelMap.set(mKey, mAcc);
    }
    mAcc.costUsd += recCostUsd;
    mAcc.cacheSavingsUsd += recSavedUsd;
    mAcc.records += 1;
    if (!recUnpriced) mAcc.unpriced = false;
    mAcc.totals.uncachedInputTokens += rt.uncachedInputTokens;
    mAcc.totals.cachedInputTokens += rt.cachedInputTokens;
    mAcc.totals.cacheCreationTokens += rt.cacheCreationTokens;
    mAcc.totals.outputTokens += rt.outputTokens;
    mAcc.totals.reasoningTokens += rt.reasoningTokens;
  }

  const byPool: PoolCostBreakdown[] = [...poolMap.values()]
    .map((p) => ({
      pool: p.pool,
      label: p.label,
      costUsd: roundUsd(p.costUsd),
      cacheSavingsUsd: roundUsd(p.cacheSavingsUsd),
      totalTokens: sumTokens(p.totals),
      cacheHitPct: computeCacheHitPct(p.totals),
      records: p.records,
      unpricedRecords: p.unpricedRecords,
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

  const byModel: ModelCostBreakdown[] = [...modelMap.values()]
    .map((m) => ({
      model: m.model,
      provider: m.provider,
      pool: m.pool,
      costUsd: roundUsd(m.costUsd),
      cacheSavingsUsd: roundUsd(m.cacheSavingsUsd),
      totalTokens: sumTokens(m.totals),
      cacheHitPct: computeCacheHitPct(m.totals),
      records: m.records,
      unpriced: m.unpriced,
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens)
    .slice(0, 15);

  return {
    window,
    generatedAt: nowIso,
    ratesUpdatedAt,
    ratesSource,
    ratesCount: rates.size,
    totalCostUsd: roundUsd(totalCostUsd),
    cacheSavingsUsd: roundUsd(totalCacheSavingsUsd),
    speedPremiumUsd: roundUsd(totalSpeedPremiumUsd),
    cacheHitPct: computeCacheHitPct(totals),
    totalTokens: sumTokens(totals),
    totals,
    categoryCostUsd: {
      input: roundUsd(category.input),
      cacheRead: roundUsd(category.cacheRead),
      cacheWrite: roundUsd(category.cacheWrite),
      output: roundUsd(category.output),
    },
    records: deduped.length,
    unpricedRecords,
    unpricedModels: [...unpricedModels].sort(),
    byPool,
    byModel,
  };
}

export class CostEstimatorService {
  private readonly scanner: LocalUsageScanner;
  private readonly ratesCachePath: string;
  private rateTable: RateTable | null = null;
  private ratesSource: CostRatesSource = "fallback";
  private ratesFetchedAtMs: number | null = null;
  private lastRateFetchFailureMs: number | null = null;
  private ratesInflight: Promise<RateTable> | null = null;
  private readonly summaryCache = new Map<
    CostWindow,
    { cachedAtMs: number; summary: CostEstimateSummary }
  >();
  private readonly summaryInflight = new Map<CostWindow, Promise<CostEstimateSummary>>();

  constructor(options?: { roots?: UsageScanRoots; ratesCachePath?: string; scanCachePath?: string }) {
    this.ratesCachePath = options?.ratesCachePath ?? defaultRatesCachePath();
    const scanCachePath =
      options?.scanCachePath ??
      (options?.roots ? undefined : path.join(path.dirname(this.ratesCachePath), "usage-scan-cache.json"));
    this.scanner = new LocalUsageScanner(options?.roots, scanCachePath ? { cachePath: scanCachePath } : undefined);
  }

  async getSummary(window: CostWindow = "7d", refresh = false): Promise<CostEstimateSummary> {
    const nowMs = Date.now();
    const cached = this.summaryCache.get(window);
    if (!refresh && cached && nowMs - cached.cachedAtMs < SUMMARY_CACHE_TTL_MS) {
      return cached.summary;
    }

    const existing = this.summaryInflight.get(window);
    if (existing && !refresh) return existing;

    const run = this.computeSummary(window, refresh).finally(() => {
      if (this.summaryInflight.get(window) === run) {
        this.summaryInflight.delete(window);
      }
    });
    this.summaryInflight.set(window, run);
    return run;
  }

  private async computeSummary(window: CostWindow, refresh: boolean): Promise<CostEstimateSummary> {
    const nowMs = Date.now();
    const [rates, records] = await Promise.all([
      this.loadRates(refresh),
      this.scanner.scanSince(nowMs - WINDOW_MS[window]),
    ]);

    const summary = aggregateCostSummary(
      records,
      rates,
      window,
      this.ratesFetchedAtMs ? new Date(this.ratesFetchedAtMs).toISOString() : null,
      new Date(nowMs).toISOString(),
      this.ratesSource
    );
    this.summaryCache.set(window, { cachedAtMs: nowMs, summary });
    return summary;
  }

  private async loadRates(forceRefresh: boolean): Promise<RateTable> {
    const nowMs = Date.now();
    if (
      !forceRefresh &&
      this.rateTable &&
      this.ratesFetchedAtMs !== null &&
      nowMs - this.ratesFetchedAtMs < RATES_TTL_MS
    ) {
      return this.rateTable;
    }
    if (
      !forceRefresh &&
      this.lastRateFetchFailureMs !== null &&
      nowMs - this.lastRateFetchFailureMs < RATES_FAILURE_BACKOFF_MS
    ) {
      return this.rateTable ?? FALLBACK_RATE_TABLE;
    }
    if (this.ratesInflight) return this.ratesInflight;

    this.ratesInflight = this.fetchOrReadRates(forceRefresh).finally(() => {
      this.ratesInflight = null;
    });
    return this.ratesInflight;
  }

  private async fetchJsonWithTimeout(url: string, timeoutMs = 15_000): Promise<unknown | null> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(url, {
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        if (!res.ok) return null;
        const contentLength = Number(res.headers.get("content-length") ?? "0");
        if (Number.isFinite(contentLength) && contentLength > MAX_RATES_RESPONSE_BYTES) {
          return null;
        }
        const text = await res.text();
        if (text.length > MAX_RATES_RESPONSE_BYTES) return null;
        return JSON.parse(text) as unknown;
      } finally {
        clearTimeout(timeout);
      }
    } catch {
      return null;
    }
  }

  private async writeRatesCache(
    fetchedAtMs: number,
    source: "litellm" | "openrouter",
    table: RateTable
  ): Promise<void> {
    try {
      fs.mkdirSync(path.dirname(this.ratesCachePath), { recursive: true });
      // Deduplicate shared ModelRate objects (bare aliases point to the same rate object)
      const uniqueRates: ModelRate[] = [];
      const rateIds = new Map<ModelRate, number>();
      const keys: Array<[string, number]> = [];
      for (const [k, rate] of table) {
        let id = rateIds.get(rate);
        if (id === undefined) {
          id = uniqueRates.length;
          rateIds.set(rate, id);
          uniqueRates.push(rate);
        }
        keys.push([k, id]);
      }
      const tmpPath = `${this.ratesCachePath}.${process.pid}.${Date.now()}.tmp`;
      await fsp.writeFile(
        tmpPath,
        JSON.stringify({ version: 2, fetchedAtMs, source, rates: uniqueRates, keys }),
        "utf8"
      );
      await fsp.rename(tmpPath, this.ratesCachePath);
    } catch {
      // Best-effort cache write
    }
  }

  private async fetchOrReadRates(forceRefresh: boolean): Promise<RateTable> {
    const nowMs = Date.now();
    let staleTable: RateTable | null = this.rateTable;
    let staleFetchedAt: number | null = this.ratesFetchedAtMs;
    let staleSource: CostRatesSource = this.ratesSource;

    // 1. Try disk cache first (supports both compact v2 parsed cache and legacy v1 raw document)
    if (!staleTable) {
      try {
        const raw = await fsp.readFile(this.ratesCachePath, "utf8");
        const parsed = JSON.parse(raw) as {
          version?: number;
          fetchedAtMs?: number;
          source?: "litellm" | "openrouter";
          rates?: ModelRate[];
          keys?: Array<[string, number]>;
          document?: unknown;
        };
        if (typeof parsed.fetchedAtMs === "number") {
          const src: "litellm" | "openrouter" =
            parsed.source === "openrouter" ? "openrouter" : "litellm";
          let table: RateTable | null = null;
          if (parsed.version === 2 && Array.isArray(parsed.rates) && Array.isArray(parsed.keys)) {
            const map = new Map<string, ModelRate>();
            for (let i = 0; i < parsed.keys.length; i++) {
              const pair = parsed.keys[i]!;
              const rate = parsed.rates[pair[1]];
              if (rate) map.set(pair[0], rate);
            }
            table = map;
          } else if (parsed.document) {
            table =
              src === "openrouter"
                ? parseOpenRouterRateTable(parsed.document)
                : parseRateTable(parsed.document);
            // Upgrade legacy 4MB raw cache to compact v2 in background
            if (table.size > 0) {
              void this.writeRatesCache(parsed.fetchedAtMs, src, table);
            }
          }
          if (table && table.size > 0) {
            staleTable = table;
            staleFetchedAt = parsed.fetchedAtMs;
            staleSource = src;
            if (!forceRefresh && nowMs - parsed.fetchedAtMs < RATES_TTL_MS) {
              this.rateTable = table;
              this.ratesSource = src;
              this.ratesFetchedAtMs = parsed.fetchedAtMs;
              return table;
            }
          }
        }
      } catch {
        // Cache miss or unreadable
      }
    }

    // 2. Primary: LiteLLM public pricing catalog
    const litellmDoc = await this.fetchJsonWithTimeout(LITELLM_RATES_URL);
    if (litellmDoc !== null) {
      const table = parseRateTable(litellmDoc);
      if (table.size > 0) {
        this.rateTable = table;
        this.ratesSource = "litellm";
        this.ratesFetchedAtMs = nowMs;
        this.lastRateFetchFailureMs = null;
        await this.writeRatesCache(nowMs, "litellm", table);
        return table;
      }
    }

    // 3. Fallback: OpenRouter public models API
    const openRouterDoc = await this.fetchJsonWithTimeout(OPENROUTER_RATES_URL);
    if (openRouterDoc !== null) {
      const table = parseOpenRouterRateTable(openRouterDoc);
      if (table.size > 0) {
        this.rateTable = table;
        this.ratesSource = "openrouter";
        this.ratesFetchedAtMs = nowMs;
        this.lastRateFetchFailureMs = null;
        await this.writeRatesCache(nowMs, "openrouter", table);
        return table;
      }
    }

    // 4. Both remote fetches failed: record backoff so offline calls don't re-hang
    this.lastRateFetchFailureMs = nowMs;
    if (staleTable) {
      this.rateTable = staleTable;
      this.ratesSource = staleSource;
      this.ratesFetchedAtMs = staleFetchedAt;
      return staleTable;
    }
    this.rateTable = FALLBACK_RATE_TABLE;
    this.ratesSource = "fallback";
    return FALLBACK_RATE_TABLE;
  }
}
