/**
 * Host-agnostic auto-resume core for 5-hour / short-window quota exhaustion.
 *
 * Zero Paseo or Zod imports so both Paseo and Orca adapters can share it.
 * Responsibilities:
 *  - Classify provider turn-failure errors as short-window quota/rate-limit hits
 *  - Extract model id and reset timestamp from provider error messages
 *  - Match an agent (provider + modelId) to its QuotaMax pool
 *  - Persist a crash-safe queue of pending resumes, stagger same-pool wakes,
 *    verify quota cleared before waking, cancel on manual turn or archive,
 *    and cap consecutive auto-resumes per agent.
 */

import fs from "node:fs";
import path from "node:path";
import type { PoolStatus, QuotaAdvisorSnapshot } from "../shared/types";

export const DEFAULT_BUFFER_MS = 2 * 60_000; // 2 min after reset
export const DEFAULT_STAGGER_MS = 90_000; // 90s between agents on the same pool
export const DEFAULT_MAX_WAIT_MS = 6 * 3_600_000; // 6h cap (5h window + buffer; skips weekly)
export const DEFAULT_MAX_ATTEMPTS_PER_AGENT = 2;
export const DEFAULT_RECHECK_DELAY_MS = 5 * 60_000;
export const DEFAULT_MAX_RECHECKS = 3;
export const DEFAULT_STALE_OVERDUE_MS = 12 * 3_600_000;
const SELF_WAKE_GRACE_MS = 30_000;

export interface QuotaLimitDetection {
  isQuotaLimit: boolean;
  parsedResetsAtMs: number | null;
  parsedModelId: string | null;
}

export interface PendingAutoResume {
  agentId: string;
  provider: string;
  modelId: string | null;
  pool: string | null;
  poolLabel: string | null;
  resetAtMs: number;
  scheduledForMs: number;
  createdAtMs: number;
  rechecks: number;
  errorSummary: string;
}

export interface PersistedAutoResumeState {
  version: 1;
  pending: PendingAutoResume[];
  attemptsByAgent: Record<string, number>;
}

export interface TurnFailedInput {
  agentId: string;
  provider: string;
  modelId?: string | null;
  background?: boolean;
  errorMessage: string;
  errorCode?: string;
}

export interface AgentRuntimeState {
  exists: boolean;
  archived: boolean;
  running: boolean;
  provider?: string;
  modelId?: string | null;
}

export interface AutoResumeHost {
  isEnabled: () => Promise<boolean> | boolean;
  getSnapshot: (refresh: boolean) => Promise<QuotaAdvisorSnapshot>;
  inspectAgent?: (agentId: string) => Promise<AgentRuntimeState | null>;
  sendResumePrompt: (agentId: string, prompt: string) => Promise<void>;
  notify?: (title: string, body: string, agentId: string) => void;
  log?: (message: string) => void;
}

export interface AutoResumeOptions {
  queuePath: string;
  host: AutoResumeHost;
  now?: () => number;
  bufferMs?: number;
  staggerMs?: number;
  maxWaitMs?: number;
  maxAttemptsPerAgent?: number;
  recheckDelayMs?: number;
  maxRechecks?: number;
}

/**
 * Narrow tracked QuotaMax pools to those matching an agent's provider and optional model id.
 * Shared between `quotamax_my_quota` and auto-resume.
 */
export function matchPoolsForAgent(
  snapshot: QuotaAdvisorSnapshot,
  provider: string,
  modelId: string | null
): PoolStatus[] {
  const tracked = snapshot.pools.filter((p) => p.tracked);
  const direct = tracked.filter((p) => p.paseoProvider === provider);
  if (direct.length <= 1 || !modelId) return direct;

  const lower = modelId.toLowerCase();
  if (provider === "antigravity") {
    const isGemini = lower.includes("gemini");
    const hit = direct.find((p) => p.pool === (isGemini ? "antigravity:gemini" : "antigravity:3p"));
    if (hit) return [hit];
  }
  if (provider === "pi") {
    if (lower.includes("glm") || lower.includes("zai") || lower.includes("z.ai")) {
      const hit = direct.find((p) => p.pool === "glm");
      if (hit) return [hit];
    }
    if (lower.includes("qwen") || lower.includes("alibaba") || lower.includes("bailian")) {
      const hit = direct.find((p) => p.pool === "alibaba");
      if (hit) return [hit];
    }
    if (lower.includes("minimax")) {
      const hit = direct.find((p) => p.pool === "minimax");
      if (hit) return [hit];
    }
  }
  return direct;
}

/** Extract `model=<provider>/<model>` or `model=<model>` appended by Paseo's pi provider. */
export function extractModelFromError(message: string): string | null {
  const m = message.match(/\bmodel=([^\s,)]+)/i);
  return m?.[1]?.trim() || null;
}

const QUOTA_ERROR_PATTERNS: RegExp[] = [
  /\busage[_\s-]?limit(?:[_\s-]?reached)?\b/i,
  /\brate[_\s-]?limit(?:[_\s-]?(?:error|exceeded|reached))?\b/i,
  /\bquota[_\s-]?(?:exceeded|exhausted|limit)\b/i,
  /\bhit your (?:usage )?limit\b/i,
  /\breached your (?:usage |5[- ]?hour )?limit\b/i,
  /\b5[- ]?hour(?:s)?\s+(?:usage\s+)?limit\b/i,
  /\btoo many requests\b/i,
];

const NON_QUOTA_EXCLUSION_PATTERNS: RegExp[] = [
  /\bcontext[_\s-]?length\b/i,
  /\bmaximum context\b/i,
  /\binvalid[_\s-]?api[_\s-]?key\b/i,
  /\bunauthorized\b/i,
  /\bauthentication\b/i,
  /\bforbidden\b/i,
];

/**
 * Parse a future reset timestamp from provider error text (best-effort fallback when
 * QuotaMax's live snapshot doesn't already have `short.resetsAt`).
 */
export function parseResetTimeFromError(message: string, nowMs: number): number | null {
  // 1. ISO or SQL-style datetime: "reset at 2026-04-10 10:13:10" or "2026-04-10T10:13:10Z"
  const isoMatch = message.match(
    /\b(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)(Z|[+-]\d{2}:?\d{2})?\b/
  );
  if (isoMatch) {
    const [, datePart, timePart, tzPart] = isoMatch;
    const normalizedTime = timePart.length === 5 ? `${timePart}:00` : timePart;
    const hasUtcHint = !tzPart && /\bUTC\b/i.test(message);
    const candidate = tzPart
      ? `${datePart}T${normalizedTime}${tzPart}`
      : hasUtcHint
        ? `${datePart}T${normalizedTime}Z`
        : `${datePart}T${normalizedTime}`;
    const parsed = Date.parse(candidate);
    if (Number.isFinite(parsed) && parsed > nowMs) {
      return parsed;
    }
  }

  // 2. Human-readable date/time: "try again at Nov 4th, 2026 9:03 AM."
  const humanMatch = message.match(
    /\b(?:at|after|until)\s+([A-Z][a-z]{2,8}\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}\s+\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?(?:\s*(?:UTC|GMT|[+-]\d{2}:?\d{2}))?)/i
  );
  if (humanMatch) {
    const cleaned = humanMatch[1].replace(/(\d)(?:st|nd|rd|th)\b/gi, "$1");
    const parsed = Date.parse(cleaned);
    if (Number.isFinite(parsed) && parsed > nowMs) {
      return parsed;
    }
  }

  // 3. Relative duration: "resets in 2h 15m", "try again in 45 minutes", "in 1.5 hours"
  const relMatch = message.match(
    /\b(?:reset(?:s)?|try again|wait|available)\s+in\s+(?:(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours))?(?:\s*(?:and\s*)?(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes))?(?:\s*(?:and\s*)?(\d+)\s*(?:s|sec|secs|second|seconds))?/i
  );
  if (relMatch && (relMatch[1] || relMatch[2] || relMatch[3])) {
    const hours = relMatch[1] ? Number(relMatch[1]) : 0;
    const mins = relMatch[2] ? Number(relMatch[2]) : 0;
    const secs = relMatch[3] ? Number(relMatch[3]) : 0;
    const deltaMs = Math.round((hours * 3600 + mins * 60 + secs) * 1000);
    if (deltaMs > 0) {
      return nowMs + deltaMs;
    }
  }

  return null;
}

export function detectQuotaLimitError(
  message: string,
  code?: string,
  nowMs: number = Date.now()
): QuotaLimitDetection {
  const combined = `${code ? `${code} ` : ""}${message}`.trim();
  if (!combined) {
    return { isQuotaLimit: false, parsedResetsAtMs: null, parsedModelId: null };
  }

  for (const excl of NON_QUOTA_EXCLUSION_PATTERNS) {
    if (excl.test(combined)) {
      return { isQuotaLimit: false, parsedResetsAtMs: null, parsedModelId: null };
    }
  }

  const matchedPattern = QUOTA_ERROR_PATTERNS.some((re) => re.test(combined));
  const has429WithHint =
    /\b429\b/.test(combined) && /\b(limit|quota|reset|try again|throttle|exhaust)/i.test(combined);
  const isQuotaLimit = matchedPattern || has429WithHint;

  return {
    isQuotaLimit,
    parsedResetsAtMs: isQuotaLimit ? parseResetTimeFromError(combined, nowMs) : null,
    parsedModelId: extractModelFromError(combined),
  };
}

/**
 * Format a UTC 5-field cron expression for `resetsAtIso + offsetMinutes` (for proactive
 * `create_heartbeat` hints in `quotamax_my_quota`).
 */
export function formatResumeCronUtc(
  resetsAtIso: string | null | undefined,
  offsetMinutes: number = 5
): string | null {
  if (!resetsAtIso) return null;
  const ms = Date.parse(resetsAtIso);
  if (!Number.isFinite(ms)) return null;
  const target = new Date(ms + offsetMinutes * 60_000);
  return `${target.getUTCMinutes()} ${target.getUTCHours()} * * *`;
}

export function buildAutoResumePrompt(entry: PendingAutoResume): string {
  const poolDesc = entry.poolLabel ? `${entry.poolLabel} ` : "";
  return (
    `[QuotaMax auto-resume] Your ${poolDesc}5h quota window has reset and QuotaMax verified headroom is available. ` +
    `Continue your previous task from where the turn failed.`
  );
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

function readPersistedState(filePath: string): PersistedAutoResumeState {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedAutoResumeState>;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.pending)) {
      return {
        version: 1,
        pending: parsed.pending.filter(
          (e): e is PendingAutoResume =>
            Boolean(e) &&
            typeof e.agentId === "string" &&
            typeof e.scheduledForMs === "number" &&
            Number.isFinite(e.scheduledForMs)
        ),
        attemptsByAgent:
          parsed.attemptsByAgent && typeof parsed.attemptsByAgent === "object"
            ? { ...parsed.attemptsByAgent }
            : {},
      };
    }
  } catch {
    // Missing or corrupt queue file starts empty.
  }
  return { version: 1, pending: [], attemptsByAgent: {} };
}

export class AutoResumeManager {
  private readonly queuePath: string;
  private readonly host: AutoResumeHost;
  private readonly now: () => number;
  private readonly bufferMs: number;
  private readonly staggerMs: number;
  private readonly maxWaitMs: number;
  private readonly maxAttemptsPerAgent: number;
  private readonly recheckDelayMs: number;
  private readonly maxRechecks: number;

  private pending = new Map<string, PendingAutoResume>();
  private attemptsByAgent = new Map<string, number>();
  private recentlyWokenAt = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private ticking = false;

  constructor(options: AutoResumeOptions) {
    this.queuePath = options.queuePath;
    this.host = options.host;
    this.now = options.now ?? (() => Date.now());
    this.bufferMs = options.bufferMs ?? DEFAULT_BUFFER_MS;
    this.staggerMs = options.staggerMs ?? DEFAULT_STAGGER_MS;
    this.maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.maxAttemptsPerAgent = options.maxAttemptsPerAgent ?? DEFAULT_MAX_ATTEMPTS_PER_AGENT;
    this.recheckDelayMs = options.recheckDelayMs ?? DEFAULT_RECHECK_DELAY_MS;
    this.maxRechecks = options.maxRechecks ?? DEFAULT_MAX_RECHECKS;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const loaded = readPersistedState(this.queuePath);
    const nowMs = this.now();
    this.pending.clear();
    for (const entry of loaded.pending) {
      if (nowMs - entry.scheduledForMs <= DEFAULT_STALE_OVERDUE_MS) {
        this.pending.set(entry.agentId, entry);
      }
    }
    this.attemptsByAgent.clear();
    for (const [id, count] of Object.entries(loaded.attemptsByAgent)) {
      if (typeof count === "number" && count > 0) {
        this.attemptsByAgent.set(id, count);
      }
    }
    if (this.pending.size !== loaded.pending.length) {
      this.persist();
    }
    this.armTimer();
  }

  stop(): void {
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  listPending(): PendingAutoResume[] {
    return [...this.pending.values()].sort((a, b) => a.scheduledForMs - b.scheduledForMs);
  }

  /**
   * Call when an agent's turn starts. Cancels any pending auto-resume and resets the
   * consecutive-attempt counter unless this turn was just triggered by us.
   */
  onTurnStarted(agentId: string): boolean {
    const wokenAt = this.recentlyWokenAt.get(agentId);
    if (wokenAt != null && this.now() - wokenAt <= SELF_WAKE_GRACE_MS) {
      this.recentlyWokenAt.delete(agentId);
      return false;
    }
    const hadPending = this.pending.delete(agentId);
    const hadAttempts = this.attemptsByAgent.delete(agentId);
    if (hadPending || hadAttempts) {
      this.persist();
      this.armTimer();
    }
    return hadPending;
  }

  /** Call when an agent is archived or deleted. */
  onAgentArchived(agentId: string): boolean {
    this.recentlyWokenAt.delete(agentId);
    const hadPending = this.pending.delete(agentId);
    const hadAttempts = this.attemptsByAgent.delete(agentId);
    if (hadPending || hadAttempts) {
      this.persist();
      this.armTimer();
    }
    return hadPending;
  }

  /**
   * Handle a failed turn. If enabled, interactive (non-background), and the error is a
   * short-window quota hit with a resolvable reset time within `maxWaitMs`, queues a
   * staggered auto-resume.
   */
  async onTurnFailed(input: TurnFailedInput): Promise<PendingAutoResume | null> {
    if (input.background) return null;
    if (!(await this.host.isEnabled())) return null;

    const nowMs = this.now();
    const detection = detectQuotaLimitError(input.errorMessage, input.errorCode, nowMs);
    if (!detection.isQuotaLimit) return null;

    const prevAttempts = this.attemptsByAgent.get(input.agentId) ?? 0;
    if (prevAttempts >= this.maxAttemptsPerAgent) {
      this.host.log?.(
        `[auto-resume] skipping ${input.agentId}: reached max consecutive attempts (${prevAttempts}/${this.maxAttemptsPerAgent})`
      );
      return null;
    }

    let modelId = input.modelId ?? detection.parsedModelId ?? null;
    let pool: PoolStatus | null = null;
    let resetAtMs: number | null = null;

    try {
      const snapshot = await this.host.getSnapshot(true);
      const matches = matchPoolsForAgent(snapshot, input.provider, modelId);
      if (matches.length === 1) {
        pool = matches[0];
      } else if (matches.length > 1) {
        // Prefer a pool whose 5h window is actually exhausted/near-exhausted.
        pool =
          matches.find((p) => p.short && p.short.usedPct >= 95) ??
          matches.find((p) => p.short?.resetsAt) ??
          null;
      }
      if (pool?.short?.resetsAt) {
        const parsed = Date.parse(pool.short.resetsAt);
        if (Number.isFinite(parsed) && parsed > nowMs) {
          resetAtMs = parsed;
        }
      }
    } catch {
      // Fall back to error-parsed timestamp if snapshot refresh fails.
    }

    if (resetAtMs == null && detection.parsedResetsAtMs != null) {
      resetAtMs = detection.parsedResetsAtMs;
    }

    if (resetAtMs == null) {
      this.host.log?.(`[auto-resume] skipping ${input.agentId}: could not determine reset time`);
      return null;
    }

    const waitMs = resetAtMs - nowMs;
    if (waitMs <= 0 || waitMs > this.maxWaitMs) {
      this.host.log?.(
        `[auto-resume] skipping ${input.agentId}: reset delta ${Math.round(waitMs / 60_000)}m outside (0, ${Math.round(this.maxWaitMs / 60_000)}m]`
      );
      return null;
    }

    const poolKey = pool?.pool ?? input.provider;
    let scheduledForMs = resetAtMs + this.bufferMs;

    // Stagger against other agents already queued on the same pool so they don't stampede.
    const samePoolTimes = [...this.pending.values()]
      .filter((e) => e.agentId !== input.agentId && (e.pool ?? e.provider) === poolKey)
      .map((e) => e.scheduledForMs)
      .sort((a, b) => a - b);

    for (const existingTime of samePoolTimes) {
      if (Math.abs(scheduledForMs - existingTime) < this.staggerMs) {
        scheduledForMs = existingTime + this.staggerMs;
      }
    }

    const entry: PendingAutoResume = {
      agentId: input.agentId,
      provider: input.provider,
      modelId,
      pool: pool?.pool ?? null,
      poolLabel: pool?.label ?? null,
      resetAtMs,
      scheduledForMs,
      createdAtMs: nowMs,
      rechecks: 0,
      errorSummary: input.errorMessage.slice(0, 200),
    };

    this.pending.set(input.agentId, entry);
    this.persist();
    this.armTimer();

    const mins = Math.max(1, Math.round((scheduledForMs - nowMs) / 60_000));
    this.host.log?.(
      `[auto-resume] queued ${input.agentId} (${entry.poolLabel ?? entry.provider}) in ~${mins}m at ${new Date(scheduledForMs).toISOString()}`
    );
    return entry;
  }

  /** Process any due entries. Exposed for deterministic testing as well as timer callbacks. */
  async processDue(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const nowMs = this.now();
      const due = [...this.pending.values()]
        .filter((e) => e.scheduledForMs <= nowMs)
        .sort((a, b) => a.scheduledForMs - b.scheduledForMs);

      for (const entry of due) {
        await this.executeEntry(entry);
      }
    } finally {
      this.ticking = false;
      this.armTimer();
    }
  }

  private async executeEntry(entry: PendingAutoResume): Promise<void> {
    // Re-check it wasn't cancelled while awaiting an earlier entry.
    if (!this.pending.has(entry.agentId)) return;

    if (!(await this.host.isEnabled())) {
      this.pending.delete(entry.agentId);
      this.persist();
      return;
    }

    // Never resurrect archived/deleted agents or interrupt an agent that's already running.
    if (this.host.inspectAgent) {
      try {
        const state = await this.host.inspectAgent(entry.agentId);
        if (state && (!state.exists || state.archived || state.running)) {
          this.host.log?.(
            `[auto-resume] dropping ${entry.agentId} (exists=${state.exists}, archived=${state.archived}, running=${state.running})`
          );
          this.pending.delete(entry.agentId);
          this.persist();
          return;
        }
      } catch {
        // Proceed if inspection is unavailable (e.g. cold restart before PaseoApi hook).
      }
    }

    // Confirm the 5h window has actually cleared before waking the agent.
    if (entry.pool) {
      try {
        const snapshot = await this.host.getSnapshot(true);
        const pool = snapshot.pools.find((p) => p.pool === entry.pool);
        const nowMs = this.now();
        if (pool?.short && pool.short.usedPct >= 95) {
          const nextResetMs = pool.short.resetsAt ? Date.parse(pool.short.resetsAt) : NaN;
          if (entry.rechecks < this.maxRechecks) {
            const nextAt =
              Number.isFinite(nextResetMs) &&
              nextResetMs > nowMs &&
              nextResetMs - nowMs <= this.maxWaitMs
                ? nextResetMs + this.bufferMs
                : nowMs + this.recheckDelayMs;
            this.pending.set(entry.agentId, {
              ...entry,
              rechecks: entry.rechecks + 1,
              scheduledForMs: nextAt,
            });
            this.persist();
            this.host.log?.(
              `[auto-resume] ${entry.poolLabel ?? entry.pool} still at ${pool.short.usedPct}%; rescheduling ${entry.agentId} (${entry.rechecks + 1}/${this.maxRechecks})`
            );
            return;
          }
          // Exhausted rechecks while window is still blocked; drop cleanly.
          this.pending.delete(entry.agentId);
          this.persist();
          return;
        }
      } catch {
        // If quota refresh fails, proceed with wake since resetAtMs has already passed.
      }
    }

    // Remove before sending so a synchronous turn_started/error doesn't double-fire.
    this.pending.delete(entry.agentId);
    const nextAttempts = (this.attemptsByAgent.get(entry.agentId) ?? 0) + 1;
    this.attemptsByAgent.set(entry.agentId, nextAttempts);
    this.recentlyWokenAt.set(entry.agentId, this.now());
    this.persist();

    try {
      await this.host.sendResumePrompt(entry.agentId, buildAutoResumePrompt(entry));
      this.host.notify?.(
        "QuotaMax auto-resumed agent",
        `${entry.poolLabel ?? entry.provider} 5h window reset — resumed agent ${entry.agentId.slice(0, 8)}.`,
        entry.agentId
      );
    } catch (err) {
      this.recentlyWokenAt.delete(entry.agentId);
      this.host.log?.(
        `[auto-resume] failed to wake ${entry.agentId}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private armTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.started || this.pending.size === 0) return;

    let earliest = Infinity;
    for (const entry of this.pending.values()) {
      if (entry.scheduledForMs < earliest) earliest = entry.scheduledForMs;
    }
    if (!Number.isFinite(earliest)) return;

    const delayMs = Math.max(0, earliest - this.now());
    // Cap setTimeout to 24h to avoid Node 32-bit signed int overflow (2^31-1 ms).
    const clampedMs = Math.min(delayMs, 24 * 3_600_000);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.processDue();
    }, clampedMs);
    this.timer.unref?.();
  }

  private persist(): void {
    const state: PersistedAutoResumeState = {
      version: 1,
      pending: [...this.pending.values()],
      attemptsByAgent: Object.fromEntries(this.attemptsByAgent.entries()),
    };
    try {
      writeJsonAtomic(this.queuePath, state);
    } catch {
      // Best-effort persistence; in-memory timer still works.
    }
  }
}
