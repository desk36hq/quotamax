/**
 * QuotaMax performance benchmark suite.
 *
 * Covers the hot paths that dominate UI responsiveness and startup latency:
 *   1. LocalUsageScanner JSONL scanning (Claude / Codex / Pi): cold, warm, and window-switch
 *   2. LocalUsageScanner Antigravity SQLite + Protobuf decoding
 *   3. Rate table parsing (LiteLLM 2,500-model catalog) + 50k-record cost aggregation
 *   4. QuotaAdvisorService snapshot polling, catalog loading, peak evaluation & banked reset edits
 *   5. Optional real-world local data benchmark (pass `--real`)
 *
 * Run: `npx tsx bench/perf.bench.mts` (or `npx tsx bench/perf.bench.mts --real`)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { QuotaAdvisorService } from "../server/advisor";
import { aggregateCostSummary } from "../server/costEstimator";
import { evaluatePeakSchedule } from "../server/peakHours";
import type { UsageReportEntry } from "../server/quotaSource";
import { parseRateTable } from "../server/usagePricing";
import { LocalUsageScanner, type UsageRecord } from "../server/usageScanner";

const REAL_MODE = process.argv.includes("--real");

interface BenchResult {
  name: string;
  ms: number;
  detail: string;
}

const results: BenchResult[] = [];

async function bench(name: string, fn: () => Promise<string> | string): Promise<number> {
  const t0 = performance.now();
  const detail = await fn();
  const ms = performance.now() - t0;
  results.push({ name, ms, detail });
  console.log(`  ${name.padEnd(46)} ${ms.toFixed(1).padStart(9)} ms   ${detail}`);
  return ms;
}

// ---------------------------------------------------------------------------
// Helpers to build realistic synthetic fixtures in /tmp
// ---------------------------------------------------------------------------

function makeSyntheticJsonlCorpus(rootDir: string): {
  claudeDir: string;
  codexDir: string;
  piDir: string;
  totalBytes: number;
} {
  const claudeDir = path.join(rootDir, "claude");
  const codexDir = path.join(rootDir, "codex");
  const piDir = path.join(rootDir, "pi");
  fs.mkdirSync(path.join(claudeDir, "proj-a"), { recursive: true });
  fs.mkdirSync(path.join(codexDir, "2026", "12"), { recursive: true });
  fs.mkdirSync(path.join(piDir, "sess"), { recursive: true });

  const now = Date.now();
  const noisePayload = "x".repeat(4_000);
  let totalBytes = 0;

  // 20 Claude files (~20 MB total): ~90% non-usage lines (user/tool_result/progress), ~10% assistant usage
  for (let f = 0; f < 20; f++) {
    const lines: string[] = [];
    const baseTs = now - (f * 18 + 1) * 3_600_000;
    for (let i = 0; i < 250; i++) {
      const ts = new Date(baseTs + i * 5000).toISOString();
      if (i % 10 === 0) {
        lines.push(
          JSON.stringify({
            type: "assistant",
            timestamp: ts,
            requestId: `req_${f}_${i}`,
            sessionId: `cs_${f}`,
            message: {
              id: `msg_${f}_${i}`,
              model: i % 20 === 0 ? "claude-opus-5-5" : "claude-sonnet-5-5",
              content: [{ type: "text", text: "Analysis result " + "a".repeat(300) }],
              usage: {
                input_tokens: 1200 + i,
                cache_read_input_tokens: 45_000 + i * 10,
                cache_creation_input_tokens: 3000,
                output_tokens: 450,
              },
            },
          })
        );
      } else {
        lines.push(
          JSON.stringify({
            type: "user",
            timestamp: ts,
            sessionId: `cs_${f}`,
            message: { role: "user", content: noisePayload },
          })
        );
      }
    }
    const content = lines.join("\n") + "\n";
    const filePath = path.join(claudeDir, "proj-a", `session-${f}.jsonl`);
    fs.writeFileSync(filePath, content, "utf8");
    const mtime = new Date(baseTs + 2_000_000);
    fs.utimesSync(filePath, mtime, mtime);
    totalBytes += Buffer.byteLength(content);
  }

  // 30 Codex files (~30 MB total)
  for (let f = 0; f < 30; f++) {
    const lines: string[] = [];
    const baseTs = now - (f * 14 + 1) * 3_600_000;
    lines.push(
      JSON.stringify({
        type: "session_meta",
        timestamp: new Date(baseTs).toISOString(),
        payload: { id: `cx_${f}`, model_provider: "openai" },
      })
    );
    lines.push(
      JSON.stringify({
        type: "turn_context",
        timestamp: new Date(baseTs + 1000).toISOString(),
        payload: { model: "gpt-6.2-sol", turn_id: `t_${f}` },
      })
    );
    let cumIn = 0;
    let cumCached = 0;
    let cumOut = 0;
    let cumReason = 0;
    for (let i = 0; i < 240; i++) {
      const ts = new Date(baseTs + (i + 2) * 5000).toISOString();
      if (i % 8 === 0) {
        const lastIn = 12_000;
        const lastCached = 9_500;
        const lastOut = 800;
        const lastReason = 250;
        cumIn += lastIn;
        cumCached += lastCached;
        cumOut += lastOut;
        cumReason += lastReason;
        lines.push(
          JSON.stringify({
            type: "event_msg",
            timestamp: ts,
            payload: {
              type: "token_count",
              info: {
                last_token_usage: {
                  input_tokens: lastIn,
                  cached_input_tokens: lastCached,
                  output_tokens: lastOut,
                  reasoning_output_tokens: lastReason,
                  total_tokens: lastIn + lastOut,
                },
                total_token_usage: {
                  input_tokens: cumIn,
                  cached_input_tokens: cumCached,
                  output_tokens: cumOut,
                  reasoning_output_tokens: cumReason,
                  total_tokens: cumIn + cumOut,
                },
              },
            },
          })
        );
      } else {
        lines.push(
          JSON.stringify({
            type: "response_item",
            timestamp: ts,
            payload: { type: "function_call_output", output: noisePayload },
          })
        );
      }
    }
    const content = lines.join("\n") + "\n";
    const filePath = path.join(codexDir, "2026", "12", `codex-${f}.jsonl`);
    fs.writeFileSync(filePath, content, "utf8");
    const mtime = new Date(baseTs + 2_000_000);
    fs.utimesSync(filePath, mtime, mtime);
    totalBytes += Buffer.byteLength(content);
  }

  // 15 Pi files (~10 MB total)
  for (let f = 0; f < 15; f++) {
    const lines: string[] = [];
    const baseTs = now - (f * 20 + 1) * 3_600_000;
    lines.push(JSON.stringify({ type: "session", id: `pi_${f}` }));
    for (let i = 0; i < 160; i++) {
      const ts = new Date(baseTs + (i + 1) * 5000).toISOString();
      if (i % 6 === 0) {
        lines.push(
          JSON.stringify({
            type: "message",
            id: `pm_${f}_${i}`,
            timestamp: ts,
            message: {
              role: "assistant",
              provider: "zai-coding-cn",
              model: "glm-5.4",
              content: "Reply text",
              usage: { input: 4000, cacheRead: 12000, cacheWrite: 500, output: 600, cost: { total: 0 } },
            },
          })
        );
      } else {
        lines.push(
          JSON.stringify({
            type: "message",
            id: `pu_${f}_${i}`,
            timestamp: ts,
            message: { role: "user", content: noisePayload },
          })
        );
      }
    }
    const content = lines.join("\n") + "\n";
    const filePath = path.join(piDir, "sess", `pi-${f}.jsonl`);
    fs.writeFileSync(filePath, content, "utf8");
    const mtime = new Date(baseTs + 2_000_000);
    fs.utimesSync(filePath, mtime, mtime);
    totalBytes += Buffer.byteLength(content);
  }

  return { claudeDir, codexDir, piDir, totalBytes };
}

function encodeVarint(n: number): number[] {
  const out: number[] = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

function encodeFieldVarint(fieldNum: number, val: number): number[] {
  return [...encodeVarint((fieldNum << 3) | 0), ...encodeVarint(val)];
}

function encodeFieldBytes(fieldNum: number, data: Uint8Array): number[] {
  return [...encodeVarint((fieldNum << 3) | 2), ...encodeVarint(data.length), ...data];
}

function encodeFieldText(fieldNum: number, text: string): number[] {
  return encodeFieldBytes(fieldNum, Buffer.from(text, "utf8"));
}

async function makeSyntheticAntigravityDbs(rootDir: string, dbCount = 30, rowsPerDb = 80): Promise<string> {
  const agyDir = path.join(rootDir, "agy");
  fs.mkdirSync(agyDir, { recursive: true });
  const { DatabaseSync } = await import("node:sqlite");
  const nowSec = Math.floor(Date.now() / 1000);

  for (let d = 0; d < dbCount; d++) {
    const dbPath = path.join(agyDir, `conv-${d}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
    const stmt = db.prepare("INSERT INTO steps (idx, metadata) VALUES (?, ?)");
    db.exec("BEGIN");
    for (let r = 0; r < rowsPerDb; r++) {
      const usage = new Uint8Array([
        ...encodeFieldVarint(1, 1532),
        ...encodeFieldVarint(2, 2500 + r),
        ...encodeFieldVarint(3, 600),
        ...encodeFieldVarint(4, 1000),
        ...encodeFieldVarint(5, 35_000),
        ...encodeFieldVarint(9, 200),
        ...encodeFieldText(11, `req-${d}-${r}`),
      ]);
      const modelField = new Uint8Array([
        ...encodeFieldVarint(1, 1532),
        ...encodeFieldText(12, "Gemini 4 Neon (Medium)"),
      ]);
      const tsField = new Uint8Array([...encodeFieldVarint(1, nowSec - d * 3600 + r * 10)]);
      const stepBytes = new Uint8Array([
        ...encodeFieldBytes(8, tsField),
        ...encodeFieldBytes(9, usage),
        ...encodeFieldBytes(24, modelField),
      ]);
      stmt.run(r, stepBytes);
    }
    db.exec("COMMIT");
    db.close();
  }
  return agyDir;
}

function makeSyntheticLiteLlmDoc(modelCount = 2500): Record<string, unknown> {
  const doc: Record<string, unknown> = {};
  const providers = ["openai", "anthropic", "gemini", "vertex_ai", "bedrock", "openrouter", "zai", "dashscope"];
  for (let i = 0; i < modelCount; i++) {
    const prov = providers[i % providers.length]!;
    const key = `${prov}/model-family-${Math.floor(i / 4)}-v${i % 4}`;
    const entry: Record<string, unknown> = {
      max_tokens: 16384,
      max_input_tokens: 200000,
      max_output_tokens: 16384,
      input_cost_per_token: 2.5e-6 + (i % 10) * 1e-7,
      output_cost_per_token: 10e-6 + (i % 10) * 5e-7,
      cache_read_input_token_cost: 0.25e-6,
      cache_creation_input_token_cost: 3.125e-6,
      litellm_provider: prov,
      mode: "chat",
      supports_function_calling: true,
      supports_vision: true,
      supports_prompt_caching: true,
      supports_system_messages: true,
      supports_response_schema: true,
      supports_tool_choice: true,
      supports_parallel_function_calling: true,
      extra_field_a: "value",
      extra_field_b: 123,
      extra_field_c: false,
      extra_field_d: "another",
    };
    if (i % 15 === 0) {
      entry.input_cost_per_token_above_200k_tokens = 5e-6;
      entry.output_cost_per_token_above_200k_tokens = 15e-6;
    }
    doc[key] = entry;
  }
  // Ensure our benchmark record models exist
  doc["anthropic/claude-sonnet-5-5"] = {
    input_cost_per_token: 3e-6,
    output_cost_per_token: 15e-6,
    cache_read_input_token_cost: 0.3e-6,
    cache_creation_input_token_cost: 3.75e-6,
  };
  doc["anthropic/claude-opus-5-5"] = {
    input_cost_per_token: 15e-6,
    output_cost_per_token: 75e-6,
    cache_read_input_token_cost: 1.5e-6,
    cache_creation_input_token_cost: 18.75e-6,
  };
  doc["openai/gpt-6.2-sol"] = {
    input_cost_per_token: 2.5e-6,
    output_cost_per_token: 10e-6,
    cache_read_input_token_cost: 0.25e-6,
  };
  doc["gemini/gemini-4-neon"] = {
    input_cost_per_token: 2.5e-6,
    output_cost_per_token: 15e-6,
    cache_read_input_token_cost: 0.25e-6,
  };
  return doc;
}

function makeSyntheticUsageRecords(count = 50_000): UsageRecord[] {
  const models = [
    { provider: "claude" as const, model: "claude-sonnet-5-5" },
    { provider: "claude" as const, model: "claude-opus-5-5" },
    { provider: "codex" as const, model: "gpt-6.2-sol" },
    { provider: "antigravity" as const, model: "gemini-4-neon-medium", rateModel: "gemini-4-neon" },
    { provider: "pi" as const, model: "zai-coding-cn/glm-5.4", rateModel: "glm-5.4" },
  ];
  const now = Date.now();
  const out: UsageRecord[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const spec = models[i % models.length]!;
    out[i] = {
      provider: spec.provider,
      timestampMs: now - i * 1000,
      model: spec.model,
      ...(spec.rateModel ? { rateModel: spec.rateModel } : {}),
      sessionId: `s-${i % 100}`,
      totals: {
        uncachedInputTokens: 2000 + (i % 500),
        cachedInputTokens: 40_000 + (i % 10_000),
        cacheCreationTokens: 1500,
        outputTokens: 600 + (i % 200),
        reasoningTokens: 100,
      },
      reportedCostUsd: null,
      speed: i % 10 === 0 ? "fast" : "standard",
      dedupeKey: `k:${i % Math.floor(count * 0.9)}`,
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Run benchmarks
// ---------------------------------------------------------------------------

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "quotamax-bench-"));
  try {
    console.log("Setting up synthetic fixtures...");
    const corpus = makeSyntheticJsonlCorpus(tmpDir);
    const agyDir = await makeSyntheticAntigravityDbs(tmpDir, 30, 80);
    const liteLlmDoc = makeSyntheticLiteLlmDoc(2500);
    const syntheticRecords = makeSyntheticUsageRecords(50_000);
    const bundledCatalog = JSON.parse(
      fs.readFileSync(new URL("../server/default-models.json", import.meta.url), "utf8")
    );

    console.log("\n=== 1. LocalUsageScanner (Synthetic 65 JSONL files ~60 MB + 30 SQLite DBs) ===");
    const scanner = new LocalUsageScanner({
      claudeProjectsDir: corpus.claudeDir,
      codexSessionsDir: corpus.codexDir,
      piSessionsDir: corpus.piDir,
      antigravityConversationsDir: agyDir,
    });
    const now = Date.now();
    const ms30d = 30 * 24 * 3_600_000;
    const ms24h = 24 * 3_600_000;

    await bench("scanner.scanSince(30d) [cold]", async () => {
      const recs = await scanner.scanSince(now - ms30d);
      return `${recs.length} records (${(corpus.totalBytes / 1024 / 1024).toFixed(1)} MB JSONL + 30 DBs)`;
    });

    await bench("scanner.scanSince(30d) [warm]", async () => {
      const recs = await scanner.scanSince(now - ms30d);
      return `${recs.length} records`;
    });

    await bench("scanner.scanSince(24h -> 30d) [window switch]", async () => {
      const r24 = await scanner.scanSince(now - ms24h);
      const r30 = await scanner.scanSince(now - ms30d);
      return `24h=${r24.length}, 30d=${r30.length}`;
    });

    const diskCachePath = path.join(tmpDir, "usage-scan-cache.json");
    const primingScanner = new LocalUsageScanner(
      {
        claudeProjectsDir: corpus.claudeDir,
        codexSessionsDir: corpus.codexDir,
        piSessionsDir: corpus.piDir,
        antigravityConversationsDir: agyDir,
      },
      { cachePath: diskCachePath }
    );
    await primingScanner.scanSince(now - ms30d);
    if ("flushCache" in primingScanner && typeof primingScanner.flushCache === "function") {
      await primingScanner.flushCache();
      await bench("scanner.scanSince(30d) [cold restart w/ cache]", async () => {
        const restarted = new LocalUsageScanner(
          {
            claudeProjectsDir: corpus.claudeDir,
            codexSessionsDir: corpus.codexDir,
            piSessionsDir: corpus.piDir,
            antigravityConversationsDir: agyDir,
          },
          { cachePath: diskCachePath }
        );
        const recs = await restarted.scanSince(now - ms30d);
        return `${recs.length} records (persisted index)`;
      });
    }

    console.log("\n=== 2. Rate Table Parsing & Cost Aggregation ===");
    let rateTable = parseRateTable({});
    await bench("parseRateTable(2500 models)", () => {
      rateTable = parseRateTable(liteLlmDoc);
      return `${rateTable.size} entries`;
    });

    await bench("aggregateCostSummary(50,000 records)", () => {
      const summary = aggregateCostSummary(syntheticRecords, rateTable, "30d", null);
      return `${summary.records} deduped, $${summary.totalCostUsd.toFixed(2)}`;
    });

    console.log("\n=== 3. QuotaAdvisorService & Peak Hours ===");
    const dataDir = path.join(tmpDir, "advisor-data");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "models.json"), JSON.stringify(bundledCatalog));
    const mockReports: UsageReportEntry[] = [
      {
        sourceId: "claude",
        report: {
          status: "available",
          planLabel: "Max",
          windows: [
            { id: "five_hour", usedPct: 22, remainingPct: 78, resetsAt: new Date(now + 3 * 3600_000).toISOString(), durationSeconds: 18_000 },
            { id: "weekly", usedPct: 35, remainingPct: 65, resetsAt: new Date(now + 48 * 3600_000).toISOString(), durationSeconds: 604_800 },
            { id: "weekly_model_fable", usedPct: 10, remainingPct: 90, resetsAt: new Date(now + 48 * 3600_000).toISOString(), durationSeconds: 604_800 },
          ],
        },
      },
      {
        sourceId: "codex",
        report: {
          status: "available",
          planLabel: "Pro",
          windows: [
            { id: "five_hour", usedPct: 15, remainingPct: 85, resetsAt: new Date(now + 4 * 3600_000).toISOString(), durationSeconds: 18_000 },
            { id: "weekly", usedPct: 20, remainingPct: 80, resetsAt: new Date(now + 72 * 3600_000).toISOString(), durationSeconds: 604_800 },
          ],
        },
      },
      {
        sourceId: "zai",
        report: {
          status: "available",
          planLabel: "GLM Coding Plan",
          windows: [
            { id: "five_hour", usedPct: 40, remainingPct: 60, resetsAt: new Date(now + 2 * 3600_000).toISOString(), durationSeconds: 18_000 },
            { id: "weekly", usedPct: 50, remainingPct: 50, resetsAt: new Date(now + 60 * 3600_000).toISOString(), durationSeconds: 604_800 },
          ],
        },
      },
    ];
    let fetchCount = 0;
    const advisor = new QuotaAdvisorService({
      readSettings: async () => ({ aaApiKey: "", recalibrateOnSync: true, peakAware: true, cacheStickThresholdK: 50 }),
      quotaSource: {
        name: "bench",
        displayName: "bench",
        fetch: async () => {
          fetchCount++;
          return mockReports;
        },
      },
      bundledCatalog,
      dataDir,
      disableBankedResetApi: true,
    });

    await bench("advisor.getSnapshot(refresh=true) x200", async () => {
      for (let i = 0; i < 200; i++) {
        await advisor.getSnapshot(true);
      }
      return `fetches=${fetchCount}`;
    });

    // Simulate a realistic 150ms `paseo usage` subprocess for interactive banked reset edits
    let slowFetchCount = 0;
    const interactiveAdvisor = new QuotaAdvisorService({
      readSettings: async () => ({ aaApiKey: "", recalibrateOnSync: true, peakAware: true, cacheStickThresholdK: 50 }),
      quotaSource: {
        name: "bench-slow",
        displayName: "bench-slow",
        fetch: async () => {
          slowFetchCount++;
          await new Promise((r) => setTimeout(r, 150));
          return mockReports;
        },
      },
      bundledCatalog,
      dataDir: path.join(tmpDir, "advisor-interactive"),
      disableBankedResetApi: true,
    });
    await interactiveAdvisor.getSnapshot(true);
    const fetchesBefore = slowFetchCount;
    await bench("advisor.add + consumeBankedReset (10 edits)", async () => {
      for (let i = 0; i < 5; i++) {
        const snap = await interactiveAdvisor.addBankedReset({
          pool: "codex",
          kind: "weekly",
          count: 1,
          expiresAt: new Date(now + 48 * 3600_000).toISOString(),
        });
        const id = snap.pools.find((p) => p.pool === "codex")!.bankedResets![0]!.id;
        await interactiveAdvisor.consumeBankedReset(id, 1);
      }
      return `extra subprocess fetches=${slowFetchCount - fetchesBefore}`;
    });

    const glmPeak = bundledCatalog.pools.glm.peakSchedule;
    await bench("evaluatePeakSchedule x5,000", () => {
      let peakCount = 0;
      for (let i = 0; i < 5000; i++) {
        const res = evaluatePeakSchedule(glmPeak, now + i * 60_000, 50);
        if (res?.status === "peak") peakCount++;
      }
      return `peakHits=${peakCount}`;
    });

    if (REAL_MODE) {
      console.log("\n=== 4. Real-World Local Machine Benchmark ===");
      const realCachePath = path.join(tmpDir, "real-usage-cache.json");
      const realScanner = new LocalUsageScanner(undefined, { cachePath: realCachePath });
      const tNow = Date.now();
      let realRecs: UsageRecord[] = [];
      await bench("REAL scanner.scanSince(7d) [cold]", async () => {
        realRecs = await realScanner.scanSince(tNow - 7 * 24 * 3_600_000);
        return `${realRecs.length} records`;
      });
      if ("flushCache" in realScanner && typeof realScanner.flushCache === "function") {
        await realScanner.flushCache();
        await bench("REAL scanner.scanSince(7d) [cold restart]", async () => {
          const restarted = new LocalUsageScanner(undefined, { cachePath: realCachePath });
          const r = await restarted.scanSince(tNow - 7 * 24 * 3_600_000);
          return `${r.length} records (persisted index)`;
        });
      }
      await bench("REAL scanner.scanSince(7d) [warm]", async () => {
        const r = await realScanner.scanSince(tNow - 7 * 24 * 3_600_000);
        return `${r.length} records`;
      });
      await bench("REAL scanner.scanSince(24h -> 7d) [switch]", async () => {
        const r24 = await realScanner.scanSince(tNow - 24 * 3_600_000);
        const r7 = await realScanner.scanSince(tNow - 7 * 24 * 3_600_000);
        return `24h=${r24.length}, 7d=${r7.length}`;
      });

      const realRatesPath = path.join(os.homedir(), ".paseo", "plugin-data", "quota-advisor", "litellm-rates-cache.json");
      if (fs.existsSync(realRatesPath)) {
        let realTable = parseRateTable({});
        await bench("REAL read + parseRateTable(litellm cache)", () => {
          const parsed = JSON.parse(fs.readFileSync(realRatesPath, "utf8")) as {
            version?: number;
            rates?: unknown[];
            keys?: Array<[string, number]>;
            document?: unknown;
          };
          if (parsed.version === 2 && Array.isArray(parsed.rates) && Array.isArray(parsed.keys)) {
            const map = new Map<string, any>();
            for (const [k, idx] of parsed.keys) {
              const rate = parsed.rates[idx];
              if (rate) map.set(k, rate);
            }
            realTable = map;
          } else {
            realTable = parseRateTable(parsed.document);
          }
          if (realTable.size === 0) throw new Error("Empty rate table loaded from cache");
          return `${realTable.size} entries`;
        });
        await bench("REAL aggregateCostSummary(7d)", () => {
          const s = aggregateCostSummary(realRecs, realTable, "7d", null);
          return `${s.records} deduped, $${s.totalCostUsd.toFixed(2)}`;
        });
      }
    }

    const totalMs = results.reduce((acc, r) => acc + r.ms, 0);
    console.log(`\nTotal benchmark time: ${totalMs.toFixed(1)} ms`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
