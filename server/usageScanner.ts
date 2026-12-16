/**
 * Local session transcript & DB usage scanners ported from pingdotgg/t3code:
 *  - Claude Code (`~/.claude/projects/**\/*.jsonl`)
 *  - Codex (`~/.codex/sessions/**\/*.jsonl`)
 *  - Antigravity (`~/.gemini/antigravity-cli/conversations/*.db` via node:sqlite)
 *  - Pi (`~/.pi/agent/sessions/**\/*.jsonl`, covering GLM & Alibaba plans)
 *
 * Uses per-file stat fingerprints (`size:mtimeMs`) so repeated scans only
 * re-parse files that actually changed.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync as NodeDatabaseSync } from "node:sqlite";
import type { UsageSpeed, UsageTokenTotals } from "./usagePricing";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });
const CLAUDE_NEEDLES = [Buffer.from('"usage"')];
const CODEX_NEEDLES = [
  Buffer.from('"token_count"'),
  Buffer.from('"token_usage_record"'),
  Buffer.from('"turn_context"'),
  Buffer.from('"thread_settings_applied"'),
  Buffer.from('"session_meta"'),
];
const PI_NEEDLES = [Buffer.from('"usage"'), Buffer.from('"session"')];

type DatabaseSyncCtor = typeof NodeDatabaseSync;
let sqliteCtorPromise: Promise<DatabaseSyncCtor | null> | null = null;

async function loadDatabaseSync(): Promise<DatabaseSyncCtor | null> {
  if (!sqliteCtorPromise) {
    sqliteCtorPromise = import("node:sqlite")
      .then((mod) => mod.DatabaseSync)
      .catch(() => null);
  }
  return sqliteCtorPromise;
}

export type UsageProvider = "claude" | "codex" | "antigravity" | "pi";

export interface UsageRecord {
  readonly provider: UsageProvider;
  readonly timestampMs: number;
  readonly model: string;
  readonly rateModel?: string;
  readonly sessionId: string;
  readonly totals: UsageTokenTotals;
  readonly cacheCreation1hTokens?: number;
  readonly reportedCostUsd: number | null;
  readonly speed: UsageSpeed;
  readonly dedupeKey: string | null;
}

function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function totalTokens(totals: UsageTokenTotals): number {
  return (
    totals.uncachedInputTokens +
    totals.cachedInputTokens +
    totals.cacheCreationTokens +
    totals.outputTokens
  );
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === "string" && value.length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function expandHome(raw: string): string {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

// ---------------------------------------------------------------------------
// 1. Claude Code JSONL parser (ported from t3code/claudeUsage.ts)
// ---------------------------------------------------------------------------

const CLAUDE_SYNTHETIC_MODEL = "<synthetic>";

function cacheCreation1h(usage: Record<string, unknown>): { cacheCreation1hTokens?: number } {
  const split = usage["cache_creation"];
  if (typeof split !== "object" || split === null) return {};
  const tokens = tokenCount((split as Record<string, unknown>)["ephemeral_1h_input_tokens"]);
  return tokens > 0 ? { cacheCreation1hTokens: tokens } : {};
}

export function parseClaudeLine(line: string): readonly UsageRecord[] {
  if (!line.includes('"usage"')) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];

  const record = parsed as Record<string, unknown>;
  if (record["type"] !== "assistant") return [];

  const message = record["message"];
  if (typeof message !== "object" || message === null) return [];
  const messageRecord = message as Record<string, unknown>;

  const usage = messageRecord["usage"];
  if (typeof usage !== "object" || usage === null) return [];
  const usageRecord = usage as Record<string, unknown>;

  const timestampMs = parseTimestampMs(record["timestamp"]);
  if (timestampMs === null) return [];

  const model = typeof messageRecord["model"] === "string" ? messageRecord["model"] : "";
  if (model.length === 0 || model === CLAUDE_SYNTHETIC_MODEL) return [];

  const messageId = typeof messageRecord["id"] === "string" ? messageRecord["id"] : null;
  const requestId = typeof record["requestId"] === "string" ? record["requestId"] : null;
  const dedupeKey =
    messageId === null && requestId === null ? null : `claude:${messageId ?? ""}:${requestId ?? ""}`;

  const cost = record["costUSD"];

  const executor: UsageRecord = {
    provider: "claude",
    timestampMs,
    model,
    sessionId: typeof record["sessionId"] === "string" ? record["sessionId"] : "",
    totals: {
      uncachedInputTokens: tokenCount(usageRecord["input_tokens"]),
      cachedInputTokens: tokenCount(usageRecord["cache_read_input_tokens"]),
      cacheCreationTokens: tokenCount(usageRecord["cache_creation_input_tokens"]),
      outputTokens: tokenCount(usageRecord["output_tokens"]),
      reasoningTokens: 0,
    },
    ...cacheCreation1h(usageRecord),
    reportedCostUsd: typeof cost === "number" && Number.isFinite(cost) ? cost : null,
    speed: usageRecord["speed"] === "fast" ? "fast" : "standard",
    dedupeKey,
  };

  const records: UsageRecord[] = [executor];
  const iterations: readonly unknown[] = Array.isArray(usageRecord["iterations"])
    ? usageRecord["iterations"]
    : [];
  for (const [index, iteration] of iterations.entries()) {
    if (typeof iteration !== "object" || iteration === null) continue;
    const advisor = iteration as Record<string, unknown>;
    if (advisor["type"] !== "advisor_message") continue;

    const advisorModel = typeof advisor["model"] === "string" ? advisor["model"] : "";
    if (advisorModel.length === 0 || advisorModel === CLAUDE_SYNTHETIC_MODEL) continue;

    records.push({
      provider: "claude",
      timestampMs,
      model: advisorModel,
      sessionId: executor.sessionId,
      totals: {
        uncachedInputTokens: tokenCount(advisor["input_tokens"]),
        cachedInputTokens: tokenCount(advisor["cache_read_input_tokens"]),
        cacheCreationTokens: tokenCount(advisor["cache_creation_input_tokens"]),
        outputTokens: tokenCount(advisor["output_tokens"]),
        reasoningTokens: 0,
      },
      ...cacheCreation1h(advisor),
      reportedCostUsd: null,
      speed: executor.speed,
      dedupeKey: dedupeKey === null ? null : `${dedupeKey}:advisor:${index}`,
    });
  }
  return records;
}

// ---------------------------------------------------------------------------
// 2. Codex JSONL parser (ported from t3code/codexUsage.ts)
// ---------------------------------------------------------------------------

interface CodexTokenUsage {
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  total_tokens: number;
}

const CODEX_USAGE_FIELDS: (keyof CodexTokenUsage)[] = [
  "input_tokens",
  "cached_input_tokens",
  "cache_write_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
];

function isNonNegInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

function readCodexTokenUsage(value: unknown): CodexTokenUsage | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const input = raw["input_tokens"];
  const output = raw["output_tokens"];
  if (!isNonNegInt(input) || !isNonNegInt(output)) return null;
  const cached = raw["cached_input_tokens"] === undefined ? 0 : raw["cached_input_tokens"];
  const cacheWrite =
    raw["cache_write_input_tokens"] === undefined ? 0 : raw["cache_write_input_tokens"];
  const reasoning =
    raw["reasoning_output_tokens"] === undefined ? 0 : raw["reasoning_output_tokens"];
  const total = raw["total_tokens"] === undefined ? input + output : raw["total_tokens"];
  if (!isNonNegInt(cached) || !isNonNegInt(cacheWrite) || !isNonNegInt(reasoning) || !isNonNegInt(total)) {
    return null;
  }
  if (cached + cacheWrite > input || reasoning > output || total < input + output) {
    return null;
  }
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    cache_write_input_tokens: cacheWrite,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: total,
  };
}

interface CodexPendingRequest {
  timestampMs: number;
  model: string;
  speed: UsageSpeed;
  usage: CodexTokenUsage;
}

export interface CodexScanState {
  model: string;
  speed: UsageSpeed;
  sessionId: string;
  lastUsageSignature: string | null;
  lastCumulativeUsage: CodexTokenUsage | null;
  sequenceStartSignature?: string;
  latestCumulativeAtMs?: number;
  unreportedRequests?: CodexPendingRequest[];
  requestLedgerActive?: boolean;
  sawSessionMeta: boolean;
  suppressingForkCopies: boolean;
  forkCopyAnchorMs: number;
}

export function initialCodexScanState(): CodexScanState {
  return {
    model: "",
    speed: "standard",
    sessionId: "",
    lastUsageSignature: null,
    lastCumulativeUsage: null,
    sawSessionMeta: false,
    suppressingForkCopies: false,
    forkCopyAnchorMs: 0,
  };
}

const FORK_COPY_MAX_GAP_MS = 1000;

function codexSpeed(serviceTier: unknown): UsageSpeed {
  if (serviceTier === "priority" || serviceTier === "fast") return "fast";
  if (serviceTier === "ultrafast") return "ultrafast";
  return "standard";
}

function isForkedSessionMeta(payload: Record<string, unknown>): boolean {
  if (typeof payload["forked_from_id"] === "string") return true;
  const source = payload["source"];
  if (typeof source !== "object" || source === null) return false;
  const subagent = (source as Record<string, unknown>)["subagent"];
  if (typeof subagent !== "object" || subagent === null) return false;
  const spawn = (subagent as Record<string, unknown>)["thread_spawn"];
  if (typeof spawn !== "object" || spawn === null) return false;
  return typeof (spawn as Record<string, unknown>)["parent_thread_id"] === "string";
}

function isForkCopy(state: CodexScanState, timestampMs: number): boolean {
  if (!state.suppressingForkCopies) return false;
  if (timestampMs - state.forkCopyAnchorMs < FORK_COPY_MAX_GAP_MS) {
    state.forkCopyAnchorMs = timestampMs;
    return true;
  }
  state.suppressingForkCopies = false;
  state.lastUsageSignature = null;
  return false;
}

function dateCodexBaseline(state: CodexScanState, timestampMs: number): void {
  state.latestCumulativeAtMs = Math.max(state.latestCumulativeAtMs ?? timestampMs, timestampMs);
}

function rebaseCodexUsage(state: CodexScanState, cumulative: CodexTokenUsage, timestampMs: number): void {
  state.lastCumulativeUsage = cumulative;
  dateCodexBaseline(state, timestampMs);
  delete state.unreportedRequests;
  if (cumulative.input_tokens + cumulative.output_tokens === 0) delete state.sequenceStartSignature;
}

function codexUsageSig(u: CodexTokenUsage): string {
  return `${u.input_tokens}|${u.cached_input_tokens}|${u.cache_write_input_tokens}|${u.output_tokens}|${u.reasoning_output_tokens}|${u.total_tokens}`;
}

function sameCodexUsage(a: CodexTokenUsage, b: CodexTokenUsage): boolean {
  return (
    a.input_tokens === b.input_tokens &&
    a.cached_input_tokens === b.cached_input_tokens &&
    a.cache_write_input_tokens === b.cache_write_input_tokens &&
    a.output_tokens === b.output_tokens &&
    a.reasoning_output_tokens === b.reasoning_output_tokens &&
    a.total_tokens === b.total_tokens
  );
}

function makeValidatedCodexUsage(
  input: number,
  cached: number,
  cacheWrite: number,
  output: number,
  reasoning: number,
  total: number
): CodexTokenUsage | null {
  if (
    input < 0 ||
    cached < 0 ||
    cacheWrite < 0 ||
    output < 0 ||
    reasoning < 0 ||
    total < 0 ||
    cached + cacheWrite > input ||
    reasoning > output ||
    total < input + output
  ) {
    return null;
  }
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    cache_write_input_tokens: cacheWrite,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: total,
  };
}

function advanceCodexUsage(previous: CodexTokenUsage | null, last: CodexTokenUsage): CodexTokenUsage | null {
  if (previous === null) {
    return makeValidatedCodexUsage(
      last.input_tokens,
      last.cached_input_tokens,
      last.cache_write_input_tokens,
      last.output_tokens,
      last.reasoning_output_tokens,
      last.total_tokens
    );
  }
  return makeValidatedCodexUsage(
    previous.input_tokens + last.input_tokens,
    previous.cached_input_tokens + last.cached_input_tokens,
    previous.cache_write_input_tokens + last.cache_write_input_tokens,
    previous.output_tokens + last.output_tokens,
    previous.reasoning_output_tokens + last.reasoning_output_tokens,
    previous.total_tokens + last.total_tokens
  );
}

function unreportedRequests(
  previous: CodexTokenUsage | null,
  cumulative: CodexTokenUsage,
  last: CodexTokenUsage,
  pending: readonly CodexPendingRequest[] | undefined
): CodexPendingRequest[] | null {
  if (previous === null || pending === undefined || pending.length === 0) {
    return null;
  }
  let sumIn = 0;
  let sumCached = 0;
  let sumWrite = 0;
  let sumOut = 0;
  let sumReason = 0;
  let sumTotal = 0;
  for (let i = 0; i < pending.length; i++) {
    const u = pending[i]!.usage;
    sumIn += u.input_tokens;
    sumCached += u.cached_input_tokens;
    sumWrite += u.cache_write_input_tokens;
    sumOut += u.output_tokens;
    sumReason += u.reasoning_output_tokens;
    sumTotal += u.total_tokens;
  }
  if (
    cumulative.input_tokens - previous.input_tokens !== sumIn ||
    cumulative.cached_input_tokens - previous.cached_input_tokens !== sumCached ||
    cumulative.cache_write_input_tokens - previous.cache_write_input_tokens !== sumWrite ||
    cumulative.output_tokens - previous.output_tokens !== sumOut ||
    cumulative.reasoning_output_tokens - previous.reasoning_output_tokens !== sumReason ||
    cumulative.total_tokens - previous.total_tokens !== sumTotal
  ) {
    return null;
  }
  const final = pending[pending.length - 1]!;
  const fu = final.usage;
  const remainder = makeValidatedCodexUsage(
    fu.input_tokens - last.input_tokens,
    fu.cached_input_tokens - last.cached_input_tokens,
    fu.cache_write_input_tokens - last.cache_write_input_tokens,
    fu.output_tokens - last.output_tokens,
    fu.reasoning_output_tokens - last.reasoning_output_tokens,
    fu.total_tokens - last.total_tokens
  );
  if (remainder === null) return null;
  return [...pending.slice(0, -1), { ...final, usage: remainder }].filter(
    (req) => req.usage.input_tokens + req.usage.output_tokens > 0
  );
}

function codexRequestRecord(
  sessionId: string,
  usage: CodexTokenUsage,
  timestampMs: number,
  model: string,
  speed: UsageSpeed,
  dedupeKey: string | null = null
): UsageRecord {
  const inputTokens = usage.input_tokens;
  const cachedInputTokens = usage.cached_input_tokens;
  const cacheCreationTokens = usage.cache_write_input_tokens;
  return {
    provider: "codex",
    timestampMs,
    model,
    sessionId,
    totals: {
      uncachedInputTokens: inputTokens - cachedInputTokens - cacheCreationTokens,
      cachedInputTokens,
      cacheCreationTokens,
      outputTokens: usage.output_tokens,
      reasoningTokens: usage.reasoning_output_tokens,
    },
    reportedCostUsd: null,
    speed,
    dedupeKey,
  };
}

export function parseCodexLine(line: string, state: CodexScanState): readonly UsageRecord[] {
  if (
    !line.includes('"token_count"') &&
    !line.includes('"token_usage_record"') &&
    !line.includes('"turn_context"') &&
    !line.includes('"thread_settings_applied"') &&
    !line.includes('"session_meta"')
  ) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];

  const record = parsed as Record<string, unknown>;
  const payload = record["payload"];
  if (typeof payload !== "object" || payload === null) return [];
  const payloadRecord = payload as Record<string, unknown>;
  const payloadType = payloadRecord["type"];

  if (record["type"] === "session_meta") {
    if (state.sawSessionMeta) return [];
    state.sawSessionMeta = true;
    const id = payloadRecord["id"] ?? payloadRecord["session_id"];
    if (typeof id === "string") state.sessionId = id;
    const metaTimestampMs = parseTimestampMs(record["timestamp"]);
    if (metaTimestampMs !== null && isForkedSessionMeta(payloadRecord)) {
      state.suppressingForkCopies = true;
      state.forkCopyAnchorMs = metaTimestampMs;
    }
    return [];
  }

  if (record["type"] === "turn_context") {
    state.requestLedgerActive = false;
    if (typeof payloadRecord["model"] === "string") state.model = payloadRecord["model"];
    return [];
  }

  if (record["type"] === "token_usage_record") {
    const timestampMs = parseTimestampMs(record["timestamp"]);
    const usage = readCodexTokenUsage(payloadRecord["usage"]);
    if (timestampMs === null || usage === null || state.model.length === 0) return [];
    if (isForkCopy(state, timestampMs)) return [];
    const responseId = payloadRecord["response_id"];
    if (typeof responseId === "string" && responseId.length > 0) {
      const pending = state.unreportedRequests ?? [];
      state.requestLedgerActive = true;
      for (const req of pending) {
        state.lastCumulativeUsage = advanceCodexUsage(state.lastCumulativeUsage, req.usage);
      }
      state.lastCumulativeUsage = advanceCodexUsage(state.lastCumulativeUsage, usage);
      dateCodexBaseline(state, timestampMs);
      delete state.unreportedRequests;
      return [
        ...pending.map((req) =>
          codexRequestRecord(state.sessionId, req.usage, req.timestampMs, req.model, req.speed)
        ),
        codexRequestRecord(
          state.sessionId,
          usage,
          timestampMs,
          state.model,
          state.speed,
          JSON.stringify(["codex", state.sessionId, responseId])
        ),
      ];
    }
    state.requestLedgerActive = false;
    (state.unreportedRequests ??= []).push({
      timestampMs,
      model: state.model,
      speed: state.speed,
      usage,
    });
    return [];
  }

  if (payloadType === "thread_settings_applied") {
    const settings = payloadRecord["thread_settings"];
    if (typeof settings === "object" && settings !== null) {
      state.speed = codexSpeed((settings as Record<string, unknown>)["service_tier"]);
    }
    return [];
  }

  if (payloadType !== "token_count") return [];
  const info = payloadRecord["info"];
  if (typeof info !== "object" || info === null) return [];
  const infoRecord = info as Record<string, unknown>;

  const timestampMs = parseTimestampMs(record["timestamp"]);
  if (timestampMs === null || state.model.length === 0) return [];

  const last = readCodexTokenUsage(infoRecord["last_token_usage"]);
  const rawCumulative = infoRecord["total_token_usage"];
  const hasCumulative = rawCumulative !== undefined && rawCumulative !== null;
  const cumulative = hasCumulative ? readCodexTokenUsage(rawCumulative) : null;

  if (isForkCopy(state, timestampMs)) {
    const signature = last === null ? null : codexUsageSig(last);
    if (cumulative !== null) rebaseCodexUsage(state, cumulative, timestampMs);
    else if (!hasCumulative && last !== null && signature !== state.lastUsageSignature) {
      state.lastCumulativeUsage = advanceCodexUsage(state.lastCumulativeUsage, last);
      dateCodexBaseline(state, timestampMs);
    }
    state.lastUsageSignature = signature;
    return [];
  }

  if (state.requestLedgerActive) {
    if (cumulative !== null) rebaseCodexUsage(state, cumulative, timestampMs);
    return [];
  }

  const previous = state.lastCumulativeUsage;
  const latestCumulativeAtMs = state.latestCumulativeAtMs;
  const pending = state.unreportedRequests;
  if (cumulative !== null) rebaseCodexUsage(state, cumulative, timestampMs);
  if (last === null || (hasCumulative && cumulative === null)) return [];

  if (last.input_tokens + last.output_tokens === 0) {
    state.lastUsageSignature = null;
    return [];
  }
  if (cumulative !== null && previous !== null && sameCodexUsage(cumulative, previous)) {
    return [];
  }
  if (last.total_tokens !== last.input_tokens + last.output_tokens) return [];

  const signature = codexUsageSig(last);
  let unreported: readonly CodexPendingRequest[] = [];
  if (cumulative !== null) {
    const restarted = sameCodexUsage(cumulative, last);
    const sequenceStart = `${timestampMs}:${signature}`;
    if (restarted && sequenceStart === state.sequenceStartSignature) {
      state.lastCumulativeUsage = previous;
      if (latestCumulativeAtMs === undefined) delete state.latestCumulativeAtMs;
      return [];
    }
    const lowered =
      previous !== null &&
      (cumulative.input_tokens < previous.input_tokens ||
        cumulative.cached_input_tokens < previous.cached_input_tokens ||
        cumulative.cache_write_input_tokens < previous.cache_write_input_tokens ||
        cumulative.output_tokens < previous.output_tokens ||
        cumulative.reasoning_output_tokens < previous.reasoning_output_tokens ||
        cumulative.total_tokens < previous.total_tokens);
    const rewound =
      lowered && latestCumulativeAtMs !== undefined && timestampMs > latestCumulativeAtMs;
    const reconciled =
      previous === null || rewound
        ? makeValidatedCodexUsage(
            cumulative.input_tokens - last.input_tokens,
            cumulative.cached_input_tokens - last.cached_input_tokens,
            cumulative.cache_write_input_tokens - last.cache_write_input_tokens,
            cumulative.output_tokens - last.output_tokens,
            cumulative.reasoning_output_tokens - last.reasoning_output_tokens,
            cumulative.total_tokens - last.total_tokens
          ) !== null
        : cumulative.input_tokens - previous.input_tokens === last.input_tokens &&
          cumulative.cached_input_tokens - previous.cached_input_tokens === last.cached_input_tokens &&
          cumulative.cache_write_input_tokens - previous.cache_write_input_tokens === last.cache_write_input_tokens &&
          cumulative.output_tokens - previous.output_tokens === last.output_tokens &&
          cumulative.reasoning_output_tokens - previous.reasoning_output_tokens === last.reasoning_output_tokens &&
          cumulative.total_tokens - previous.total_tokens === last.total_tokens;
    if (!restarted && !reconciled) {
      const bridged = unreportedRequests(previous, cumulative, last, pending);
      if (bridged === null) {
        const replayed =
          latestCumulativeAtMs !== undefined &&
          (timestampMs < latestCumulativeAtMs ||
            (timestampMs === latestCumulativeAtMs &&
              lowered &&
              cumulative.input_tokens + cumulative.output_tokens > 0));
        if (replayed) {
          state.lastCumulativeUsage = previous;
          if (pending !== undefined) state.unreportedRequests = pending;
        }
        return [];
      }
      unreported = bridged;
    }
    if (restarted) state.sequenceStartSignature = sequenceStart;
  } else {
    if (signature === state.lastUsageSignature) return [];
    const advanced = advanceCodexUsage(previous, last);
    if (advanced === null) return [];
    state.lastCumulativeUsage = advanced;
    dateCodexBaseline(state, timestampMs);
  }
  state.lastUsageSignature = signature;

  return [
    ...unreported.map((req) =>
      codexRequestRecord(state.sessionId, req.usage, req.timestampMs, req.model, req.speed)
    ),
    codexRequestRecord(state.sessionId, last, timestampMs, state.model, state.speed),
  ];
}

// ---------------------------------------------------------------------------
// 3. Pi JSONL parser (ported from t3code/packages/provider-pi/src/server/usage.ts)
// ---------------------------------------------------------------------------

export interface PiScanState {
  sessionId: string;
}

export function parsePiLine(line: string, state: PiScanState): readonly UsageRecord[] {
  if (!line.includes('"usage"') && !line.includes('"session"')) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const entry = parsed as Record<string, unknown>;
  const type = entry["type"];

  if (type === "session" && typeof entry["id"] === "string" && entry["id"].length > 0) {
    state.sessionId = entry["id"];
    return [];
  }

  const id = typeof entry["id"] === "string" ? entry["id"] : "";
  const tsRaw = typeof entry["timestamp"] === "string" ? entry["timestamp"] : "";
  const timestampMs = parseTimestampMs(tsRaw);
  if (!id || timestampMs === null) return [];

  let source: Record<string, unknown> | null = null;
  if (type === "message") {
    const msg = entry["message"];
    if (typeof msg !== "object" || msg === null) return [];
    const msgRec = msg as Record<string, unknown>;
    if (msgRec["role"] !== "assistant" && msgRec["role"] !== "toolResult") return [];
    source = msgRec;
  } else if (type === "usage" || type === "compaction" || type === "branch_summary") {
    source = entry;
  } else {
    return [];
  }

  const usage = source["usage"];
  if (typeof usage !== "object" || usage === null) return [];
  const usageRec = usage as Record<string, unknown>;

  const rawProvider = typeof source["provider"] === "string" ? source["provider"] : "";
  const rawModel = typeof source["model"] === "string" ? source["model"] : "";
  const responseModel =
    typeof source["responseModel"] === "string" && source["responseModel"].length > 0
      ? source["responseModel"]
      : undefined;

  const rateModel = rawModel ? (responseModel ?? rawModel) : undefined;
  const model = rawProvider && rateModel ? `${rawProvider}/${rateModel}` : "Tools/summaries";

  const outputTokens = tokenCount(usageRec["output"]);
  const totals: UsageTokenTotals = {
    uncachedInputTokens: tokenCount(usageRec["input"]),
    cachedInputTokens: tokenCount(usageRec["cacheRead"]),
    cacheCreationTokens: tokenCount(usageRec["cacheWrite"]),
    outputTokens,
    reasoningTokens: Math.min(outputTokens, tokenCount(usageRec["reasoning"])),
  };

  const costObj = usageRec["cost"];
  const rawCost =
    typeof costObj === "object" && costObj !== null
      ? (costObj as Record<string, unknown>)["total"]
      : undefined;
  const reportedCostUsd =
    typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost > 0 ? rawCost : null;

  if (totalTokens(totals) === 0 && reportedCostUsd === null) return [];

  return [
    {
      provider: "pi",
      timestampMs,
      model,
      ...(rateModel ? { rateModel } : {}),
      sessionId: state.sessionId,
      totals,
      reportedCostUsd,
      speed: "standard",
      dedupeKey: JSON.stringify(["pi", id, tsRaw, model]),
    },
  ];
}

// ---------------------------------------------------------------------------
// 4. Antigravity SQLite + protobuf reader (ported from t3code/antigravityUsageReader.ts)
// ---------------------------------------------------------------------------

type FieldValue = number | bigint | Uint8Array;
type Fields = Map<number, FieldValue[]>;

function decodeProtobufFields(bytes: Uint8Array, wantedMask = 0x7fffffff): Fields {
  let offset = 0;
  const len = bytes.length;
  const result: Fields = new Map();
  const varint = (): number | bigint => {
    // Fast path for 1-byte varints (most tags and small ints)
    if (offset >= len) throw new Error("Invalid protobuf varint");
    let b = bytes[offset++]!;
    if (b < 128) return b;

    // Fast path for 2..7 byte varints (up to 49 bits, exact in IEEE-754 double)
    let low = b & 127;
    if (offset >= len) throw new Error("Invalid protobuf varint");
    b = bytes[offset++]!;
    low |= (b & 127) << 7;
    if (b < 128) return low;

    if (offset >= len) throw new Error("Invalid protobuf varint");
    b = bytes[offset++]!;
    low |= (b & 127) << 14;
    if (b < 128) return low;

    if (offset >= len) throw new Error("Invalid protobuf varint");
    b = bytes[offset++]!;
    low |= (b & 127) << 21;
    if (b < 128) return low;

    // 5+ bytes: accumulate with multiplication up to 7 bytes (49 bits), else BigInt
    let numVal = low;
    let mult = 268435456; // 2^28
    for (let i = 4; i < 7; i++) {
      if (offset >= len) throw new Error("Invalid protobuf varint");
      b = bytes[offset++]!;
      numVal += (b & 127) * mult;
      if (b < 128) return numVal;
      mult *= 128;
    }

    // Fallback to BigInt for 8..10 byte varints
    let value = BigInt(numVal);
    for (let shift = 49n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) {
        throw new Error("Invalid protobuf varint");
      }
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) {
        return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
      }
    }
    throw new Error("Invalid protobuf varint");
  };
  while (offset < len) {
    const tag = varint();
    if (typeof tag !== "number") throw new Error("Invalid protobuf field");
    const number = Math.floor(tag / 8);
    const wire = tag & 7;
    if (number === 0) throw new Error("Invalid protobuf field");
    const want = number <= 30 && (wantedMask & (1 << number)) !== 0;
    let value: FieldValue;
    if (wire === 0) {
      const v = varint();
      if (!want) continue;
      value = v;
    } else if (wire === 1 || wire === 5 || wire === 2) {
      const length = wire === 2 ? varint() : wire === 1 ? 8 : 4;
      if (typeof length !== "number" || length > len - offset) {
        throw new Error("Truncated protobuf field");
      }
      if (wire !== 2 || !want) {
        offset += length;
        continue;
      }
      value = bytes.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error("Unsupported protobuf wire type");
    }
    let entries = result.get(number);
    if (entries === undefined) {
      entries = [value];
      result.set(number, entries);
    } else {
      entries.push(value);
    }
  }
  return result;
}

const MASK_GEN_ROOT = 1 << 1;
const MASK_GEN_DATA = (1 << 3) | (1 << 4) | (1 << 9) | (1 << 17) | (1 << 19) | (1 << 21);
const MASK_STEP_ROOT = (1 << 1) | (1 << 8) | (1 << 9) | (1 << 24) | (1 << 28);
const MASK_STEP_MODEL = (1 << 1) | (1 << 8) | (1 << 12);
const MASK_USAGE = (1 << 1) | (1 << 2) | (1 << 3) | (1 << 4) | (1 << 5) | (1 << 7) | (1 << 9) | (1 << 10) | (1 << 11) | (1 << 12);
const MASK_RETRY = 1 << 2;
const MASK_TS = (1 << 1) | (1 << 2);
const MASK_GEN_TS_WRAP = 1 << 4;

const EMPTY_FIELDS: Fields = new Map();
const pbNum = (f: Fields, k: number) => {
  const e = f.get(k)?.[0];
  return typeof e === "number" ? e : 0;
};
const pbBytes = (f: Fields, k: number) => {
  const e = f.get(k)?.[0];
  return e instanceof Uint8Array ? e : undefined;
};
const pbNested = (f: Fields, k: number, mask = 0x7fffffff) => {
  const b = pbBytes(f, k);
  return b === undefined ? EMPTY_FIELDS : decodeProtobufFields(b, mask);
};
const pbText = (f: Fields, k: number) => {
  const b = pbBytes(f, k);
  return b === undefined ? "" : UTF8_DECODER.decode(b).trim();
};
const pbTimestamp = (f: Fields) => {
  const seconds = pbNum(f, 1);
  return seconds > 0 ? seconds * 1000 + Math.floor(pbNum(f, 2) / 1_000_000) : null;
};

const ANTIGRAVITY_MODEL_IDS: Record<number, string> = {
  246: "gemini-2.5-pro",
  312: "gemini-2.5-flash",
  313: "gemini-2.5-flash-thinking",
  329: "gemini-2.5-flash-thinking",
  330: "gemini-2.5-flash-lite",
  281: "claude-sonnet-4",
  282: "claude-sonnet-4",
  290: "claude-opus-4",
  291: "claude-opus-4",
  333: "claude-sonnet-4-5",
  334: "claude-sonnet-4-5",
  340: "claude-haiku-4-5",
  341: "claude-haiku-4-5",
  342: "gpt-oss-120b-medium",
  1026: "claude-opus-4-6",
  1035: "claude-sonnet-4-6",
  1016: "gemini-3.1-pro",
  1036: "gemini-3.1-pro",
  1037: "gemini-3.1-pro",
  1018: "gemini-3-flash-preview",
  1084: "gemini-3-flash-preview",
  1047: "gemini-3-flash-preview",
  1020: "gemini-3.5-flash-medium",
  1021: "gemini-3.1-flash-image",
  1050: "gemini-3.1-flash-lite",
  1071: "gemini-3.6-flash-high",
  1072: "gemini-3.6-flash-medium",
  1073: "gemini-3.6-flash-low",
  1132: "gemini-3.5-flash-high",
  1133: "gemini-3.5-flash-high",
  1187: "gemini-3.5-flash-extra-low",
  1196: "gemini-3.6-flash",
  1266: "gemini-3.6-flash",
  1298: "gemini-3.7-flash-high",
  1299: "gemini-3.7-flash-medium",
  1300: "gemini-3.7-flash-low",
  1301: "gemini-3.7-flash-tiered",
  1318: "gemini-3.8-flash-high",
  1319: "gemini-3.8-flash-medium",
  1320: "gemini-3.8-flash-low",
  1322: "gemini-3.8-flash-tiered",
  1402: "claude-opus-5-5",
  1417: "gemini-4-argon",
  1418: "gemini-4-argon",
  1419: "gemini-4-argon",
  1427: "gemini-4-carbon",
  1437: "gemini-4-carbon",
  1525: "gemini-4-hydrogen",
  1526: "gemini-4-hydrogen",
  1527: "gemini-4-hydrogen",
  1532: "gemini-4-neon",
  1533: "gemini-4-neon",
  1537: "gemini-pro-orchestrator-neon",
  1667: "gemini-pro-orchestrator",
  1669: "gemini-4-hydrogen-orchestrator",
};

export function antigravityRateModel(model: string): string {
  const base = model.replace(
    /(?:-(?:extra-low|low|medium|high|tiered|control|thinking|agent|orchestrator|trial|n|r))+$/,
    ""
  );
  if (/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)) return "gemini-3.5-flash";
  if (model === "gemini-3.7-flash-safety-le") return "gemini-3.7-flash";
  if (model === "gemini-pro-orchestrator-neon") return "gemini-4-neon";
  if (model === "gemini-pro-orchestrator-g1-pro") return "gemini-4-argon";
  if (model === "gemini-pro-orchestrator") return "gemini-4-carbon";
  if (base === "gemini-3-flash") return "gemini-3-flash-preview";
  return base;
}

function normalizeAgModelName(name: string): string {
  if (!name) return "";
  const normalized = name
    .toLowerCase()
    .replace(/\s*\(([^)]*)\)\s*$/, "-$1")
    .replace(/\s+/g, "-");
  if (normalized.startsWith("claude-")) {
    return normalized
      .replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, "claude-$2-$1")
      .replaceAll(".", "-");
  }
  return normalized;
}

function isConcreteAgModel(model: string): boolean {
  return (
    /^(?:gemini-\d|claude-(?:sonnet|opus|haiku|fable)-\d|gpt-)/.test(model) &&
    !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
  );
}

interface AgMetadata {
  model: string;
  modelId: number;
  timestampMs: number | null;
  usages: Fields[];
}

function decodeAgMetadata(bytes: Uint8Array, step: boolean): AgMetadata {
  const root = decodeProtobufFields(bytes, step ? MASK_STEP_ROOT : MASK_GEN_ROOT);
  const data = step ? root : pbNested(root, 1, MASK_GEN_DATA);
  const modelField = step ? pbNested(data, 24, MASK_STEP_MODEL) : data;
  const usageBytes = pbBytes(data, step ? 9 : 4);
  const primaryUsage = usageBytes ? decodeProtobufFields(usageBytes, MASK_USAGE) : undefined;
  const usages: Fields[] = primaryUsage ? [primaryUsage] : [];
  for (const retry of data.get(step ? 28 : 17) ?? []) {
    if (retry instanceof Uint8Array) {
      const retryUsage = pbBytes(decodeProtobufFields(retry, MASK_RETRY), 2);
      if (retryUsage) usages.push(decodeProtobufFields(retryUsage, MASK_USAGE));
    }
  }
  const hasUsages = usages.length > 0;
  const names = [pbText(modelField, step ? 12 : 19), pbText(modelField, step ? 8 : 21)].map(
    normalizeAgModelName
  );
  return {
    model:
      names.find(isConcreteAgModel) ?? names.find((n) => n && !/^model[_-]/.test(n)) ?? "",
    modelId:
      pbNum(modelField, step ? 1 : 3) || (primaryUsage ? pbNum(primaryUsage, 1) : 0),
    timestampMs: !hasUsages
      ? null
      : step
        ? (pbTimestamp(pbNested(data, 8, MASK_TS)) ?? pbTimestamp(pbNested(data, 1, MASK_TS)))
        : pbTimestamp(pbNested(pbNested(data, 9, MASK_GEN_TS_WRAP), 4, MASK_TS)),
    usages,
  };
}

interface AgDbCacheEntry {
  fingerprint: string;
  records: UsageRecord[];
}

function readAntigravityDb(
  DatabaseSync: DatabaseSyncCtor,
  dbPath: string,
  fallbackTimestamp: number
): UsageRecord[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 100");
    const tables = new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name: string;
        }[]
      ).map((r) => r.name)
    );
    if (!tables.has("gen_metadata") && !tables.has("steps")) return [];

    const sessionId = path.basename(dbPath, ".db");
    const readRows = (sql: string, step: boolean): Array<{ idx: number; entry: AgMetadata }> => {
      const out: Array<{ idx: number; entry: AgMetadata }> = [];
      const rows = db.prepare(sql).all() as Array<{ idx: number; data: Uint8Array | null }>;
      for (const row of rows) {
        if (!row.data || !(row.data instanceof Uint8Array)) continue;
        try {
          out.push({ idx: Number(row.idx), entry: decodeAgMetadata(row.data, step) });
        } catch {
          // Ignore malformed row
        }
      }
      return out.sort((a, b) => a.idx - b.idx);
    };

    const generations = tables.has("gen_metadata")
      ? readRows("SELECT idx, data FROM gen_metadata ORDER BY rowid", false)
      : [];
    const steps = tables.has("steps")
      ? readRows("SELECT idx, metadata AS data FROM steps WHERE metadata IS NOT NULL ORDER BY rowid", true)
      : [];

    let trajectoryTimestamp: number | null = null;
    if (tables.has("trajectory_metadata_blob")) {
      const rows = db.prepare("SELECT data FROM trajectory_metadata_blob LIMIT 1").all() as Array<{
        data: Uint8Array | null;
      }>;
      const first = rows[0]?.data;
      if (first instanceof Uint8Array) {
        try {
          trajectoryTimestamp = pbTimestamp(pbNested(decodeProtobufFields(first), 2));
        } catch {
          // Ignore
        }
      }
    }

    const learnedModels = new Map<number, string>();
    for (const { entry } of [...generations, ...steps]) {
      if (entry.modelId > 0 && isConcreteAgModel(entry.model)) {
        learnedModels.set(entry.modelId, entry.model);
      }
    }

    const genByIdx = new Map(generations.map((g) => [g.idx, g.entry]));
    const byKey = new Map<string, UsageRecord>();

    for (const [source, entries] of [
      ["step", steps],
      ["generation", generations],
    ] as const) {
      for (const [index, { idx, entry }] of entries.entries()) {
        for (const [usageIndex, usage] of entry.usages.entries()) {
          const modelId = pbNum(usage, 1) || entry.modelId;
          const gen = source === "step" ? genByIdx.get(idx) : undefined;
          const matches = (m: AgMetadata) => modelId === 0 || m.modelId === modelId;
          const rawModel =
            (matches(entry) && entry.model) ||
            (gen && matches(gen) && gen.model) ||
            learnedModels.get(modelId) ||
            ANTIGRAVITY_MODEL_IDS[modelId] ||
            (modelId > 0 ? `antigravity-model-${modelId}` : "antigravity-unknown");

          const outputTokens = Math.max(pbNum(usage, 3), pbNum(usage, 9) + pbNum(usage, 10));
          const totals: UsageTokenTotals = {
            uncachedInputTokens: pbNum(usage, 2),
            cachedInputTokens: pbNum(usage, 5),
            cacheCreationTokens: pbNum(usage, 4),
            outputTokens,
            reasoningTokens: Math.min(outputTokens, pbNum(usage, 9)),
          };
          if (totalTokens(totals) === 0) continue;

          const idKey =
            ([11, 12, 7] as const)
              .map((k) => {
                const v = pbText(usage, k);
                return v ? `antigravity:${k}:${v}` : "";
              })
              .find(Boolean) ?? `antigravity:${sessionId}:${source}:${index}:${usageIndex}`;

          const rateModel = antigravityRateModel(rawModel);
          const candidate: UsageRecord = {
            provider: "antigravity",
            sessionId,
            timestampMs: entry.timestampMs ?? trajectoryTimestamp ?? fallbackTimestamp,
            model: rawModel,
            ...(rateModel !== rawModel ? { rateModel } : {}),
            totals,
            reportedCostUsd: null,
            speed: "standard",
            dedupeKey: idKey,
          };

          const prev = byKey.get(idKey);
          if (!prev) {
            byKey.set(idKey, candidate);
          } else {
            byKey.set(idKey, {
              ...prev,
              model: isConcreteAgModel(candidate.model) ? candidate.model : prev.model,
              rateModel: isConcreteAgModel(candidate.model) ? candidate.rateModel : prev.rateModel,
              timestampMs: Math.min(prev.timestampMs, candidate.timestampMs),
              totals: {
                uncachedInputTokens: Math.max(
                  prev.totals.uncachedInputTokens,
                  candidate.totals.uncachedInputTokens
                ),
                cachedInputTokens: Math.max(
                  prev.totals.cachedInputTokens,
                  candidate.totals.cachedInputTokens
                ),
                cacheCreationTokens: Math.max(
                  prev.totals.cacheCreationTokens,
                  candidate.totals.cacheCreationTokens
                ),
                outputTokens: Math.max(prev.totals.outputTokens, candidate.totals.outputTokens),
                reasoningTokens: Math.max(
                  prev.totals.reasoningTokens,
                  candidate.totals.reasoningTokens
                ),
              },
            });
          }
        }
      }
    }

    return [...byKey.values()];
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// 5. Incremental file walker & scanner cache
// ---------------------------------------------------------------------------

interface CachedJsonl {
  fingerprint: string;
  records: UsageRecord[];
}

const MTIME_SLACK_MS = 36 * 60 * 60 * 1000;
const MAX_CACHE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000 + MTIME_SLACK_MS;
const FULL_READ_MAX_BYTES = 32 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 4 * 1024 * 1024;
const SCAN_CONCURRENCY = 8;

interface WalkedFile {
  filePath: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  hasWal?: boolean;
}

async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  const count = Math.min(concurrency, items.length);
  const runners: Promise<void>[] = new Array(count);
  for (let i = 0; i < count; i++) {
    runners[i] = (async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= items.length) return;
        await worker(items[idx]!);
      }
    })();
  }
  await Promise.all(runners);
}

function walkFiles(
  root: string,
  ext: string,
  sinceMs: number,
  trackWal = false
): { files: WalkedFile[]; retainedPaths: Set<string> } {
  const files: WalkedFile[] = [];
  const retainedPaths = new Set<string>();
  const cutoffMs = sinceMs - MTIME_SLACK_MS;
  const retentionCutoffMs = Math.min(cutoffMs, Date.now() - MAX_CACHE_RETENTION_MS);
  const stack: string[] = [root];

  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    let walSet: Set<string> | null = null;
    if (trackWal) {
      for (let i = 0; i < entries.length; i++) {
        const name = entries[i]!.name;
        if (name.endsWith("-wal")) {
          if (!walSet) walSet = new Set();
          walSet.add(name);
        }
      }
    }
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (entry.isDirectory()) {
        stack.push(path.join(dir, entry.name));
      } else if (entry.isFile() && entry.name.endsWith(ext)) {
        const full = path.join(dir, entry.name);
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs >= retentionCutoffMs) {
            retainedPaths.add(full);
          }
          if (st.mtimeMs >= cutoffMs) {
            files.push({
              filePath: full,
              size: st.size,
              mtimeMs: st.mtimeMs,
              ctimeMs: st.ctimeMs,
              hasWal: walSet !== null && walSet.has(`${entry.name}-wal`),
            });
          }
        } catch {
          // Ignore vanished files
        }
      }
    }
  }
  return { files, retainedPaths };
}

function scanBufferWithNeedles(
  buf: Buffer,
  needles: readonly Buffer[],
  parse: (line: string) => readonly UsageRecord[],
  out: UsageRecord[]
): void {
  const len = buf.length;
  if (len === 0) return;

  if (needles.length === 1) {
    const needle = needles[0]!;
    const nLen = needle.length;
    let pos = 0;
    while (pos < len) {
      const hit = buf.indexOf(needle, pos);
      if (hit === -1) break;
      const lineStart = hit > 0 ? buf.lastIndexOf(0x0a, hit - 1) + 1 : 0;
      let lineEnd = buf.indexOf(0x0a, hit + nLen);
      if (lineEnd === -1) lineEnd = len;
      const trimEnd = lineEnd > lineStart && buf[lineEnd - 1] === 0x0d ? lineEnd - 1 : lineEnd;
      if (trimEnd > lineStart) {
        const parsed = parse(buf.toString("utf8", lineStart, trimEnd));
        for (let i = 0; i < parsed.length; i++) out.push(parsed[i]!);
      }
      pos = lineEnd + 1;
    }
    return;
  }

  const nCount = needles.length;
  const nextHits = new Int32Array(nCount);
  for (let k = 0; k < nCount; k++) {
    nextHits[k] = buf.indexOf(needles[k]!, 0);
  }

  let pos = 0;
  while (pos < len) {
    let minHit = -1;
    let minIdx = -1;
    for (let k = 0; k < nCount; k++) {
      const h = nextHits[k]!;
      if (h !== -1 && (minHit === -1 || h < minHit)) {
        minHit = h;
        minIdx = k;
      }
    }
    if (minHit === -1) break;

    const lineStart = minHit > 0 ? buf.lastIndexOf(0x0a, minHit - 1) + 1 : 0;
    let lineEnd = buf.indexOf(0x0a, minHit + needles[minIdx]!.length);
    if (lineEnd === -1) lineEnd = len;
    const trimEnd = lineEnd > lineStart && buf[lineEnd - 1] === 0x0d ? lineEnd - 1 : lineEnd;
    if (trimEnd > lineStart) {
      const parsed = parse(buf.toString("utf8", lineStart, trimEnd));
      for (let i = 0; i < parsed.length; i++) out.push(parsed[i]!);
    }
    pos = lineEnd + 1;
    for (let k = 0; k < nCount; k++) {
      const h = nextHits[k]!;
      if (h !== -1 && h < pos) {
        nextHits[k] = pos < len ? buf.indexOf(needles[k]!, pos) : -1;
      }
    }
  }
}

async function scanJsonlFile(
  filePath: string,
  fileSize: number,
  needles: readonly Buffer[],
  parse: (line: string) => readonly UsageRecord[]
): Promise<UsageRecord[]> {
  const records: UsageRecord[] = [];
  if (fileSize <= FULL_READ_MAX_BYTES) {
    const buf = await fsp.readFile(filePath);
    scanBufferWithNeedles(buf, needles, parse, records);
    return records;
  }

  // Stream very large JSONL files (> 32 MB) in 4 MB chunks, copying only boundary-spanning lines
  const fh = await fsp.open(filePath, "r");
  try {
    const chunkBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    while (true) {
      const { bytesRead } = await fh.read(chunkBuf, 0, STREAM_CHUNK_BYTES, null);
      if (bytesRead === 0) break;
      const slice = chunkBuf.subarray(0, bytesRead);
      let scanStart = 0;
      if (carry.length > 0) {
        const firstNl = slice.indexOf(0x0a);
        if (firstNl === -1) {
          carry = Buffer.concat([carry, slice]);
          continue;
        }
        scanBufferWithNeedles(Buffer.concat([carry, slice.subarray(0, firstNl + 1)]), needles, parse, records);
        carry = Buffer.alloc(0);
        scanStart = firstNl + 1;
      }
      if (scanStart < bytesRead) {
        const lastNl = slice.lastIndexOf(0x0a);
        if (lastNl < scanStart) {
          carry = Buffer.from(slice.subarray(scanStart));
        } else {
          scanBufferWithNeedles(slice.subarray(scanStart, lastNl + 1), needles, parse, records);
          if (lastNl + 1 < bytesRead) {
            carry = Buffer.from(slice.subarray(lastNl + 1));
          }
        }
      }
    }
    if (carry.length > 0) {
      scanBufferWithNeedles(carry, needles, parse, records);
    }
  } finally {
    await fh.close();
  }
  return records;
}

export interface UsageScanRoots {
  claudeProjectsDir?: string;
  codexSessionsDir?: string;
  piSessionsDir?: string;
  antigravityConversationsDir?: string;
}

export function defaultUsageScanRoots(): UsageScanRoots {
  const home = os.homedir();
  const claudeHome = process.env.CLAUDE_CONFIG_DIR?.trim()
    ? expandHome(process.env.CLAUDE_CONFIG_DIR.trim())
    : path.join(home, ".claude");
  const codexHome = process.env.CODEX_HOME?.trim()
    ? expandHome(process.env.CODEX_HOME.trim())
    : path.join(home, ".codex");
  const piSessions = process.env.PI_CODING_AGENT_SESSION_DIR?.trim()
    ? expandHome(process.env.PI_CODING_AGENT_SESSION_DIR.trim())
    : path.join(
        process.env.PI_CODING_AGENT_DIR?.trim()
          ? expandHome(process.env.PI_CODING_AGENT_DIR.trim())
          : path.join(home, ".pi", "agent"),
        "sessions"
      );
  const agyDir = process.env.ANTIGRAVITY_DATA_DIR?.trim()
    ? expandHome(process.env.ANTIGRAVITY_DATA_DIR.trim())
    : path.join(home, ".gemini", "antigravity-cli", "conversations");

  return {
    claudeProjectsDir: path.join(claudeHome, "projects"),
    codexSessionsDir: path.join(codexHome, "sessions"),
    piSessionsDir: piSessions,
    antigravityConversationsDir: agyDir,
  };
}

const DISK_CACHE_VERSION = 1;

interface PersistedScanCache {
  version: number;
  jsonl: Record<string, CachedJsonl>;
  agy: Record<string, AgDbCacheEntry>;
}

export class LocalUsageScanner {
  private readonly jsonlCache = new Map<string, CachedJsonl>();
  private readonly agyCache = new Map<string, AgDbCacheEntry>();
  private readonly roots: UsageScanRoots;
  private readonly cachePath: string | null;
  private diskCacheLoaded = false;
  private dirty = false;
  private saveInflight: Promise<void> | null = null;

  constructor(roots: UsageScanRoots = defaultUsageScanRoots(), options?: { cachePath?: string }) {
    this.roots = roots;
    this.cachePath = options?.cachePath ?? null;
  }

  private async ensureDiskCacheLoaded(): Promise<void> {
    if (this.diskCacheLoaded || !this.cachePath) return;
    this.diskCacheLoaded = true;
    try {
      const raw = await fsp.readFile(this.cachePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedScanCache>;
      if (parsed.version !== DISK_CACHE_VERSION) return;
      if (parsed.jsonl && typeof parsed.jsonl === "object") {
        for (const [k, v] of Object.entries(parsed.jsonl)) {
          if (v && typeof v.fingerprint === "string" && Array.isArray(v.records)) {
            this.jsonlCache.set(k, v);
          }
        }
      }
      if (parsed.agy && typeof parsed.agy === "object") {
        for (const [k, v] of Object.entries(parsed.agy)) {
          if (v && typeof v.fingerprint === "string" && Array.isArray(v.records)) {
            this.agyCache.set(k, v);
          }
        }
      }
    } catch {
      // Cache miss or corrupt; rebuild cleanly
    }
  }

  private scheduleDiskCacheSave(): void {
    if (!this.cachePath || !this.dirty || this.saveInflight) return;
    const targetPath = this.cachePath;
    this.dirty = false;
    const payload: PersistedScanCache = {
      version: DISK_CACHE_VERSION,
      jsonl: Object.fromEntries(this.jsonlCache),
      agy: Object.fromEntries(this.agyCache),
    };
    this.saveInflight = (async () => {
      try {
        await fsp.mkdir(path.dirname(targetPath), { recursive: true });
        const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
        await fsp.writeFile(tmpPath, JSON.stringify(payload), "utf8");
        await fsp.rename(tmpPath, targetPath);
      } catch {
        // Best-effort cache persistence
      } finally {
        this.saveInflight = null;
        if (this.dirty) this.scheduleDiskCacheSave();
      }
    })();
  }

  async flushCache(): Promise<void> {
    this.scheduleDiskCacheSave();
    if (this.saveInflight) await this.saveInflight;
  }

  async scanSince(sinceMs: number): Promise<UsageRecord[]> {
    await this.ensureDiskCacheLoaded();
    const [claude, codex, pi, agy] = await Promise.all([
      this.scanJsonlRoot(this.roots.claudeProjectsDir, sinceMs, CLAUDE_NEEDLES, () => parseClaudeLine),
      this.scanJsonlRoot(this.roots.codexSessionsDir, sinceMs, CODEX_NEEDLES, () => {
        const state = initialCodexScanState();
        return (line) => parseCodexLine(line, state);
      }),
      this.scanJsonlRoot(this.roots.piSessionsDir, sinceMs, PI_NEEDLES, () => {
        const state: PiScanState = { sessionId: "" };
        return (line) => parsePiLine(line, state);
      }),
      this.scanAntigravity(sinceMs),
    ]);
    this.scheduleDiskCacheSave();
    return [...claude, ...codex, ...pi, ...agy];
  }

  private async scanJsonlRoot(
    root: string | undefined,
    sinceMs: number,
    needles: readonly Buffer[],
    makeParser: () => (line: string) => readonly UsageRecord[]
  ): Promise<UsageRecord[]> {
    if (!root) return [];
    const { files, retainedPaths } = walkFiles(root, ".jsonl", sinceMs);
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    for (const cachedPath of this.jsonlCache.keys()) {
      if (cachedPath.startsWith(prefix) && !retainedPaths.has(cachedPath)) {
        this.jsonlCache.delete(cachedPath);
        this.dirty = true;
      }
    }
    const perFile: Array<UsageRecord[] | undefined> = new Array(files.length);
    const toScan: Array<{ idx: number; file: WalkedFile; fp: string }> = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i]!;
      const fp = `${f.size}:${f.mtimeMs}`;
      const cached = this.jsonlCache.get(f.filePath);
      if (cached && cached.fingerprint === fp) {
        perFile[i] = cached.records;
      } else {
        toScan.push({ idx: i, file: f, fp });
      }
    }
    await runPool(toScan, SCAN_CONCURRENCY, async ({ idx, file, fp }) => {
      try {
        const records = await scanJsonlFile(file.filePath, file.size, needles, makeParser());
        this.jsonlCache.set(file.filePath, { fingerprint: fp, records });
        this.dirty = true;
        perFile[idx] = records;
      } catch {
        // Ignore vanished or unreadable file
      }
    });
    const out: UsageRecord[] = [];
    for (let i = 0; i < perFile.length; i++) {
      const recs = perFile[i];
      if (!recs) continue;
      for (let j = 0; j < recs.length; j++) {
        const r = recs[j]!;
        if (r.timestampMs >= sinceMs) out.push(r);
      }
    }
    return out;
  }

  private async scanAntigravity(sinceMs: number): Promise<UsageRecord[]> {
    if (!this.roots.antigravityConversationsDir) return [];
    const DatabaseSync = await loadDatabaseSync();
    if (!DatabaseSync) return [];
    const { files, retainedPaths } = walkFiles(
      this.roots.antigravityConversationsDir,
      ".db",
      sinceMs,
      true
    );
    for (const cachedPath of this.agyCache.keys()) {
      if (!retainedPaths.has(cachedPath)) {
        this.agyCache.delete(cachedPath);
        this.dirty = true;
      }
    }

    const out: UsageRecord[] = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i]!;
      let walPart = "-";
      if (f.hasWal) {
        try {
          const walStat = fs.statSync(`${f.filePath}-wal`);
          walPart = `${walStat.size}:${walStat.mtimeMs}:${walStat.ctimeMs}`;
        } catch {
          // WAL disappeared
        }
      }
      const fp = `${f.size}:${f.mtimeMs}:${f.ctimeMs}/${walPart}`;
      const cached = this.agyCache.get(f.filePath);
      if (cached && cached.fingerprint === fp) {
        const recs = cached.records;
        for (let j = 0; j < recs.length; j++) {
          const r = recs[j]!;
          if (r.timestampMs >= sinceMs) out.push(r);
        }
        continue;
      }
      try {
        const records = readAntigravityDb(DatabaseSync, f.filePath, f.mtimeMs);
        this.agyCache.set(f.filePath, { fingerprint: fp, records });
        this.dirty = true;
        for (let j = 0; j < records.length; j++) {
          const r = records[j]!;
          if (r.timestampMs >= sinceMs) out.push(r);
        }
      } catch {
        // Skip locked or unreadable DB
      }
    }
    return out;
  }
}
