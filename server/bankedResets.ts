/**
 * Banked Resets store + read-only API auto-detection (host-neutral, zero external deps).
 *
 * Combines:
 *  1. Live read-only API detection for providers that expose banked reset credits:
 *     - Codex: `GET https://chatgpt.com/backend-api/wham/rate-limit-reset-credits`
 *       (using local `~/.codex/auth.json` OAuth token)
 *     - Claude: `GET https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1`
 *       (using local `~/.claude/.credentials.json` OAuth token; skipped on macOS Keychain)
 *  2. Friction-free manual banked-reset planner persisted atomically to
 *     `${dataDir}/banked-resets.json`, rendered identically to API-backed resets.
 *
 * Security: OAuth tokens are read only for read-only GET requests to hard-coded
 * first-party HTTPS endpoints and are never logged, stored, or sent to the UI.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AddBankedResetInput,
  BankedResetEntry,
  BankedResetKind,
  ResetAdvice,
  WindowStats,
} from "../shared/types";

const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1";
const CODEX_CREDITS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const API_CACHE_TTL_MS = 5 * 60_000;
const API_TIMEOUT_MS = 8_000;
const HOUR_MS = 3_600_000;
const MAX_SAFE_DATE_MS = 8.64e15;

interface StoredManualReset {
  id: string;
  pool: string;
  kind: BankedResetKind;
  count: number;
  expiresAt: string | null;
  note?: string;
  createdAt: string;
}

const VALID_KINDS = new Set<string>(["5h", "weekly", "full", "fable"]);

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function expandHome(raw: string): string {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

/**
 * Parse a timestamp (ISO string or finite epoch seconds/ms) safely within JS Date range.
 * Returns:
 *  - `{ present: false, ms: null, iso: null }` when omitted/null/blank
 *  - `{ present: true, ms: null, iso: null }` when malformed or out of Date range
 *  - `{ present: true, ms, iso }` when valid
 */
function parseTimestampSafe(raw: unknown): { present: boolean; ms: number | null; iso: string | null } {
  if (raw === null || raw === undefined) return { present: false, ms: null, iso: null };
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return { present: false, ms: null, iso: null };
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed) || Math.abs(parsed) > MAX_SAFE_DATE_MS) {
      return { present: true, ms: null, iso: null };
    }
    return { present: true, ms: parsed, iso: new Date(parsed).toISOString() };
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return { present: true, ms: null, iso: null };
    const ms = Math.abs(raw) > 1e12 ? raw : raw * 1000;
    if (!Number.isFinite(ms) || Math.abs(ms) > MAX_SAFE_DATE_MS) {
      return { present: true, ms: null, iso: null };
    }
    return { present: true, ms, iso: new Date(ms).toISOString() };
  }
  return { present: true, ms: null, iso: null };
}

function remainingHoursFromIso(iso: string | null, nowMs: number): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return Number(Math.max(0, (ms - nowMs) / HOUR_MS).toFixed(2));
}

function kindLabel(kind: BankedResetKind): string {
  switch (kind) {
    case "5h":
      return "5-hour reset";
    case "weekly":
      return "Weekly reset";
    case "fable":
      return "Fable reset";
    case "full":
      return "Full reset";
  }
}

function naturalWindowName(win: WindowStats): string {
  if (win.id === "monthly" || win.windowHours >= 600) return "monthly";
  if (win.id.toLowerCase().includes("fable")) return "fable";
  if (win.windowHours <= 6) return "5h";
  return "weekly";
}

function formatShortDuration(hours: number | null): string {
  if (hours == null || !Number.isFinite(hours)) return "";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 36) return `${hours.toFixed(1)}h`;
  let days = Math.floor(hours / 24);
  let remH = Math.round(hours - days * 24);
  if (remH === 24) {
    days += 1;
    remH = 0;
  }
  return remH > 0 ? `${days}d ${remH}h` : `${days}d`;
}

function formatMs(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms)) return "";
  return formatShortDuration(Math.max(0, ms) / HOUR_MS);
}

// ---------------------------------------------------------------------------
// 1. Pure parsers for Claude (cedar_ember) & Codex (rate-limit-reset-credits)
// ---------------------------------------------------------------------------

export function parseClaudeResetCredits(body: unknown, nowMs: number): BankedResetEntry[] {
  if (!isObj(body) || !isObj(body.cedar_ember)) return [];
  const block = body.cedar_ember;
  if (block.eligible !== true || !Array.isArray(block.grants)) return [];

  // Group by (kind, exact expiresAt) so expiring one grant never drops later grants on cache hit
  const grouped = new Map<string, { kind: BankedResetKind; count: number; expIso: string | null }>();

  for (const raw of block.grants) {
    if (!isObj(raw)) continue;
    if (raw.paused === true || raw.usable_now === false) continue;
    const left =
      typeof raw.resets_left === "number" && Number.isInteger(raw.resets_left) ? raw.resets_left : 0;
    if (left <= 0) continue;

    const exp = parseTimestampSafe(raw.ends_at);
    if (exp.present && exp.ms === null) continue; // malformed expiry -> skip row
    if (exp.ms !== null && exp.ms <= nowMs) continue; // already expired

    let kind: BankedResetKind | null = null;
    if (raw.gives_back_weekly === true) {
      kind = "fable";
    } else if (raw.type === "session") {
      kind = "5h";
    } else if (raw.type === "weekly") {
      kind = "weekly";
    } else if (raw.type === "full") {
      kind = "full";
    } else if (Array.isArray(raw.clears) && raw.clears.length > 0) {
      const clears = raw.clears.filter((c): c is string => typeof c === "string" && c.length > 0);
      if (clears.length > 0) {
        const hasSession = clears.includes("five_hour");
        const hasOther = clears.some((c) => c !== "five_hour");
        kind = hasSession && !hasOther ? "5h" : hasOther && !hasSession ? "weekly" : "full";
      }
    }
    if (!kind) continue; // unknown scope -> do not invent one

    const key = `${kind}|${exp.iso ?? "none"}`;
    const prev = grouped.get(key);
    if (!prev) {
      grouped.set(key, { kind, count: left, expIso: exp.iso });
    } else {
      prev.count += left;
    }
  }

  const out: BankedResetEntry[] = [];
  for (const info of grouped.values()) {
    out.push({
      id: `api:claude:${info.kind}:${info.expIso ?? "none"}`,
      pool: "claude",
      kind: info.kind,
      count: info.count,
      expiresAt: info.expIso,
      remainingHours: remainingHoursFromIso(info.expIso, nowMs),
      source: "api",
      label: kindLabel(info.kind),
    });
  }
  out.sort((a, b) => (a.remainingHours ?? Infinity) - (b.remainingHours ?? Infinity) || a.id.localeCompare(b.id));
  return out;
}

export function parseCodexResetCredits(body: unknown, nowMs: number): BankedResetEntry[] {
  if (!isObj(body) || !Array.isArray(body.credits)) return [];

  // Group by (kind, exact expiresAt) so expiring one credit never drops later credits on cache hit
  const grouped = new Map<string, { kind: BankedResetKind; count: number; expIso: string | null }>();

  for (const raw of body.credits) {
    if (!isObj(raw)) continue;
    if (raw.status !== "available") continue;

    const exp = parseTimestampSafe(raw.expires_at);
    if (exp.present && exp.ms === null) continue; // malformed or out-of-range expiry -> skip row
    if (exp.ms !== null && exp.ms <= nowMs) continue; // already expired

    const rt = typeof raw.reset_type === "string" ? raw.reset_type.trim().toLowerCase() : "";
    let kind: BankedResetKind | null = null;
    if (!rt || rt.includes("weekly") || rt.includes("week") || rt.includes("secondary")) {
      kind = "weekly";
    } else if (rt.includes("5h") || rt.includes("session") || rt.includes("primary")) {
      kind = "5h";
    } else if (rt.includes("full") || rt.includes("all")) {
      kind = "full";
    }
    if (!kind) continue; // unknown reset_type -> skip instead of inventing scope

    const key = `${kind}|${exp.iso ?? "none"}`;
    const prev = grouped.get(key);
    if (!prev) {
      grouped.set(key, { kind, count: 1, expIso: exp.iso });
    } else {
      prev.count += 1;
    }
  }

  const out: BankedResetEntry[] = [];
  for (const info of grouped.values()) {
    out.push({
      id: `api:codex:${info.kind}:${info.expIso ?? "none"}`,
      pool: "codex",
      kind: info.kind,
      count: info.count,
      expiresAt: info.expIso,
      remainingHours: remainingHoursFromIso(info.expIso, nowMs),
      source: "api",
      label: kindLabel(info.kind),
    });
  }
  out.sort((a, b) => (a.remainingHours ?? Infinity) - (b.remainingHours ?? Infinity) || a.id.localeCompare(b.id));
  return out;
}

// ---------------------------------------------------------------------------
// 2. Strategic Reset Advice calculator
// ---------------------------------------------------------------------------

export interface ResetAdviceDecision {
  advice: ResetAdvice | null;
  forceHammer: boolean;
  urgencyBoost: number;
  /** Whether the urgency boost applies to the whole pool or only Fable-window models. */
  boostScope: "none" | "pool" | "fable";
}

const SCOPE_ORDER: Record<BankedResetKind, number> = {
  "5h": 1,
  fable: 2,
  weekly: 3,
  full: 4,
};

function windowRemainingMs(win: WindowStats | null, nowMs: number): { ms: number | null; stale: boolean } {
  if (!win) return { ms: null, stale: false };
  if (win.resetsAt) {
    const parsed = Date.parse(win.resetsAt);
    if (Number.isFinite(parsed)) {
      if (parsed <= nowMs) return { ms: 0, stale: true };
      return { ms: parsed - nowMs, stale: false };
    }
  }
  if (win.remainingHours != null && Number.isFinite(win.remainingHours)) {
    if (win.remainingHours <= 0) return { ms: 0, stale: true };
    return { ms: win.remainingHours * HOUR_MS, stale: false };
  }
  return { ms: null, stale: false };
}

function entryExpiryMs(entry: BankedResetEntry, nowMs: number): { ms: number | null; expired: boolean } {
  if (entry.expiresAt) {
    const parsed = Date.parse(entry.expiresAt);
    if (Number.isFinite(parsed)) {
      if (parsed <= nowMs) return { ms: 0, expired: true };
      return { ms: parsed - nowMs, expired: false };
    }
  }
  if (entry.remainingHours != null && Number.isFinite(entry.remainingHours)) {
    if (entry.remainingHours <= 0) return { ms: 0, expired: true };
    return { ms: entry.remainingHours * HOUR_MS, expired: false };
  }
  return { ms: null, expired: false };
}

function isHardBlocked(win: WindowStats | null, nowMs: number): boolean {
  if (!win) return false;
  if (windowRemainingMs(win, nowMs).stale) return false;
  return win.usedPct >= 99.5 || win.remainingPct <= 0.5;
}

function waitLimitMsFor(win: WindowStats): number {
  const isShort = win.windowHours <= 6;
  const nearlyExhausted = win.usedPct >= 95;
  if (isShort) return (nearlyExhausted ? 0.5 : 1.5) * HOUR_MS;
  return (nearlyExhausted ? 2 : 12) * HOUR_MS;
}

interface EvaluatedCandidate {
  entry: BankedResetEntry;
  expMs: number | null;
  rank: number;
  decision: ResetAdviceDecision;
}

function evaluateSingleCredit(
  entry: BankedResetEntry,
  kindCount: number,
  weekly: WindowStats | null,
  short: WindowStats | null,
  fableWindow: WindowStats | null,
  nowMs: number
): EvaluatedCandidate | null {
  if (entry.count <= 0) return null;
  const exp = entryExpiryMs(entry, nowMs);
  if (exp.expired) return null;

  const expMs = exp.ms;
  const expText = formatMs(expMs);
  const kindWord = entry.kind === "5h" ? "5h" : entry.kind;
  const plural = kindCount === 1 ? "reset" : "resets";

  // ── Full credit: evaluates weekly and short separately ──
  if (entry.kind === "full") {
    const wInfo = windowRemainingMs(weekly, nowMs);
    const sInfo = windowRemainingMs(short, nowMs);
    const wLive = weekly && !wInfo.stale ? weekly : null;
    const sLive = short && !sInfo.stale ? short : null;

    if (!wLive && !sLive) {
      const stale = Boolean((weekly && wInfo.stale) || (short && sInfo.stale));
      return {
        entry,
        expMs,
        rank: 10,
        decision: {
          advice: {
            action: "hold",
            severity: "info",
            headline: `${kindCount} banked full ${plural} ready`,
            detail: `${stale ? "Quota reading stale — refresh before redeeming" : "Quota usage unavailable"}${expText ? ` · expires in ${expText}` : ""}`,
            entryId: entry.id,
          },
          forceHammer: false,
          urgencyBoost: 0,
          boostScope: "none",
        },
      };
    }

    const covered: Array<{ win: WindowStats; remMs: number | null }> = [];
    if (wLive) covered.push({ win: wLive, remMs: wInfo.ms });
    if (sLive) covered.push({ win: sLive, remMs: sInfo.ms });

    const highWindows = covered.filter((c) => c.win.usedPct >= 85);
    if (highWindows.length > 0) {
      // Natural reset only clears ALL high/blocked windows once the latest one refills
      const allHaveRem = highWindows.every((c) => c.remMs != null);
      const latestBlocker = allHaveRem
        ? highWindows.reduce((a, b) => ((b.remMs ?? 0) > (a.remMs ?? 0) ? b : a))
        : null;
      const latestMs = latestBlocker?.remMs ?? null;
      const waitLimit = latestBlocker ? waitLimitMsFor(latestBlocker.win) : 0;
      const naturalBeforeExpiry = latestMs != null && (expMs == null || expMs > latestMs);

      if (latestBlocker && naturalBeforeExpiry && latestMs != null && latestMs <= waitLimit) {
        const postResetMs = expMs != null ? expMs - latestMs : null;
        const postResetHrs = postResetMs != null ? postResetMs / HOUR_MS : null;
        const urgentAfter = postResetHrs != null && postResetHrs <= 24;
        const pushAfter = postResetHrs != null && postResetHrs <= 48;
        const regText = formatMs(latestMs);
        const winName = naturalWindowName(latestBlocker.win);
        const anyHardBlocked = highWindows.some((c) => isHardBlocked(c.win, nowMs));
        const detail = pushAfter
          ? postResetHrs != null && postResetHrs < 0.5
            ? `Wait ${regText} for ${winName} refill (banked full reset expires ${formatMs(postResetMs)} after refill)`
            : `Wait ${regText} for ${winName} refill — ${formatMs(postResetMs)} after refill before full reset expires (${expText})`
          : `Wait ${regText} for free ${winName} refill — save banked full reset for next cycle${expText ? ` (exp ${expText})` : ""}`;
        return {
          entry,
          expMs,
          rank: urgentAfter ? 50 : 20,
          decision: {
            advice: {
              action: "hold",
              severity: urgentAfter ? "warning" : "info",
              headline: `Hold full reset — ${winName} resets in ${regText}`,
              detail,
              entryId: entry.id,
            },
            forceHammer: pushAfter && !anyHardBlocked && (postResetHrs ?? 0) >= 0.5 && latestBlocker.win.remainingPct >= 5,
            urgencyBoost: urgentAfter ? 28 : pushAfter ? 22 : 0,
            boostScope: pushAfter && !anyHardBlocked && (postResetHrs ?? 0) >= 0.5 ? "pool" : "none",
          },
        };
      }

      // Exact equality with very short shared deadline (< 15m): no meaningful time gained
      if (latestBlocker && expMs != null && latestMs != null && expMs === latestMs && latestMs <= 15 * 60_000) {
        return {
          entry,
          expMs,
          rank: 20,
          decision: {
            advice: {
              action: "hold",
              severity: "info",
              headline: `Full reset expires with ${naturalWindowName(latestBlocker.win)} refill (${formatMs(latestMs)})`,
              detail: `Too little time left before natural refill to gain from popping now`,
              entryId: entry.id,
            },
            forceHammer: false,
            urgencyBoost: 0,
            boostScope: "none",
          },
        };
      }

      const anyExhausted = highWindows.some((c) => c.win.usedPct >= 95);
      const summary = highWindows
        .map((c) => `${naturalWindowName(c.win)} ${c.win.usedPct.toFixed(0)}%`)
        .join(" · ");
      const discarded = covered
        .filter((c) => c.win.usedPct < 85 && c.win.remainingPct >= 20)
        .map((c) => `resets ${c.win.remainingPct.toFixed(0)}% ${naturalWindowName(c.win)} headroom`);
      const unknownNote = !allHaveRem ? " · refill time unknown" : "";
      const detail = `${summary} — trigger full reset to restore 100%${discarded.length ? ` (${discarded.join(", ")})` : ""}${expText ? ` (exp ${expText})` : ""}${unknownNote}`;
      return {
        entry,
        expMs,
        rank: anyExhausted ? 100 : 85,
        decision: {
          advice: {
            action: "pop_now",
            severity: anyExhausted || (expMs != null && expMs <= 24 * HOUR_MS) ? "urgent" : "warning",
            headline: "Pop banked full reset now",
            detail,
            entryId: entry.id,
          },
          forceHammer: false,
          urgencyBoost: 0,
          boostScope: "none",
        },
      };
    }

    // Neither window is >= 85%: evaluate burn_before_expiry on weekly (or short if weekly absent)
    const primary = wLive ?? sLive!;
    const primaryMs = wLive ? wInfo.ms : sInfo.ms;
    const remPct = primary.remainingPct;
    const expiresOnOrBefore = expMs != null && primaryMs != null && expMs <= primaryMs && expMs <= 72 * HOUR_MS;
    if (expMs != null && (expMs <= 48 * HOUR_MS || expiresOnOrBefore) && remPct >= 15) {
      const urgent = expMs <= 12 * HOUR_MS;
      const boost = urgent ? 34 : expMs <= 24 * HOUR_MS ? 28 : 22;
      const shortCautious = Boolean(sLive && sLive.remainingPct <= 15);
      const naturalBeforeExpiry = primaryMs != null && expMs > primaryMs;
      const winName = naturalWindowName(primary);
      return {
        entry,
        expMs,
        rank: urgent ? 70 : 60,
        decision: {
          advice: {
            action: "burn_before_expiry",
            severity: urgent ? "urgent" : "warning",
            headline: naturalBeforeExpiry
              ? `Burn ${remPct.toFixed(0)}% before natural ${winName} reset (${formatMs(primaryMs)})`
              : `Burn ${remPct.toFixed(0)}% before full reset expires (${expText})`,
            detail: naturalBeforeExpiry
              ? `Natural ${winName} refill in ${formatMs(primaryMs)} — ${formatMs(expMs - primaryMs!)} after refill before full reset expires (${expText})`
              : `Use remaining quota first, then pop your banked full reset for a fresh 100%`,
            entryId: entry.id,
          },
          forceHammer: !shortCautious,
          urgencyBoost: shortCautious ? 0 : boost,
          boostScope: shortCautious ? "none" : "pool",
        },
      };
    }

    return {
      entry,
      expMs,
      rank: 20,
      decision: {
        advice: {
          action: "hold",
          severity: "info",
          headline: `${kindCount} banked full ${plural} ready`,
          detail: `Save until usage nears 85%+${expText ? ` · expires in ${expText}` : ""}`,
          entryId: entry.id,
        },
        forceHammer: false,
        urgencyBoost: 0,
        boostScope: "none",
      },
    };
  }

  // ── Narrow credits: strict window match (never borrow another window's usage) ──
  const target: WindowStats | null =
    entry.kind === "5h" ? short : entry.kind === "fable" ? fableWindow : weekly;
  const coBlockers: WindowStats[] =
    entry.kind === "5h"
      ? weekly ? [weekly] : []
      : entry.kind === "fable"
        ? [weekly, short].filter((w): w is WindowStats => w != null)
        : short ? [short] : [];

  const targetInfo = windowRemainingMs(target, nowMs);
  if (!target || targetInfo.stale) {
    return {
      entry,
      expMs,
      rank: 10,
      decision: {
        advice: {
          action: "hold",
          severity: "info",
          headline: `${kindCount} banked ${kindWord} ${plural} ready`,
          detail: `${target && targetInfo.stale ? `${naturalWindowName(target)} reading stale — refresh before redeeming` : `${kindWord} usage unavailable`}${expText ? ` · expires in ${expText}` : ""}`,
          entryId: entry.id,
        },
        forceHammer: false,
        urgencyBoost: 0,
        boostScope: "none",
      },
    };
  }

  // Check if an uncleared co-blocking window is completely exhausted (100% used)
  const hardBlocker = coBlockers.find((b) => isHardBlocked(b, nowMs)) ?? null;
  if (hardBlocker) {
    const blockerMs = windowRemainingMs(hardBlocker, nowMs).ms;
    const blockerName = naturalWindowName(hardBlocker);
    const blockerText = formatMs(blockerMs);
    const survivesBlocker = expMs == null || (blockerMs != null && expMs > blockerMs);
    const afterBlockerMs = expMs != null && blockerMs != null && expMs > blockerMs ? expMs - blockerMs : null;
    const urgent = expMs != null && expMs <= 24 * HOUR_MS;
    const detail = survivesBlocker
      ? `Banked ${kindWord} reset won't clear ${blockerName} limit — wait${blockerText ? ` ${blockerText}` : ""} for it to clear${afterBlockerMs != null ? ` (${formatMs(afterBlockerMs)} left before expiry)` : expText ? ` (exp ${expText})` : ""}`
      : `Banked ${kindWord} reset expires (${expText}) before ${blockerName} limit clears${blockerText ? ` (${blockerText})` : ""}`;
    return {
      entry,
      expMs,
      rank: urgent ? 40 : 20,
      decision: {
        advice: {
          action: "hold",
          severity: urgent ? "warning" : "info",
          headline: `Blocked by ${blockerName} limit${blockerText ? ` (${blockerText})` : ""}`,
          detail,
          entryId: entry.id,
        },
        forceHammer: false,
        urgencyBoost: 0,
        boostScope: "none",
      },
    };
  }

  const usedPct = target.usedPct;
  const remainingPct = target.remainingPct;
  const regMs = targetInfo.ms;
  const regText = formatMs(regMs);
  const winName = naturalWindowName(target);
  const boostScope: "pool" | "fable" = entry.kind === "fable" ? "fable" : "pool";

  // Natural reset arrives strictly before banked reset expires?
  const naturalBeforeExpiry = regMs != null && (expMs == null || expMs > regMs);
  const waitLimitMs = waitLimitMsFor(target);
  const naturalImminent = naturalBeforeExpiry && regMs != null && regMs <= waitLimitMs;

  // Case A: Target window is >= 85% used
  if (usedPct >= 85) {
    if (naturalImminent && regMs != null) {
      const postResetMs = expMs != null ? expMs - regMs : null;
      const postResetHrs = postResetMs != null ? postResetMs / HOUR_MS : null;
      const urgentAfter = postResetHrs != null && postResetHrs <= 24;
      const pushAfter = postResetHrs != null && postResetHrs <= 48;
      const tightGap = postResetHrs != null && postResetHrs < 0.5;
      const finishPrefix = remainingPct >= 5 ? `Burn last ${remainingPct.toFixed(0)}% & wait` : "Wait";
      const detail = pushAfter
        ? tightGap
          ? `Wait ${regText} for free refill (banked ${kindWord} reset expires ${formatMs(postResetMs)} after refill)`
          : `${finishPrefix} for free refill — ${formatMs(postResetMs)} after refill before banked reset expires (${expText})`
        : `${finishPrefix} for free refill — save banked ${kindWord} reset for next cycle${expText ? ` (exp ${expText})` : ""}`;
      const canHammerNow = pushAfter && !tightGap && remainingPct >= 5 && !coBlockers.some((b) => b.remainingPct <= 15);
      return {
        entry,
        expMs,
        rank: urgentAfter ? 50 : 20,
        decision: {
          advice: {
            action: "hold",
            severity: urgentAfter ? "warning" : "info",
            headline: `Hold reset — natural ${winName} reset in ${regText}`,
            detail,
            entryId: entry.id,
          },
          forceHammer: canHammerNow,
          urgencyBoost: canHammerNow ? (urgentAfter ? 28 : 22) : 0,
          boostScope: canHammerNow ? boostScope : "none",
        },
      };
    }

    // Exact equality with very short shared deadline (<= 15m): popping buys almost nothing
    if (expMs != null && regMs != null && expMs === regMs && regMs <= 15 * 60_000) {
      return {
        entry,
        expMs,
        rank: 20,
        decision: {
          advice: {
            action: "hold",
            severity: "info",
            headline: `Banked ${kindWord} reset expires with ${winName} refill (${regText})`,
            detail: `Too little time left before natural refill to gain from popping now`,
            entryId: entry.id,
          },
          forceHammer: false,
          urgencyBoost: 0,
          boostScope: "none",
        },
      };
    }

    const exhausted = usedPct >= 95;
    const unknownResetNote = regMs == null ? " · natural refill time unknown" : "";
    return {
      entry,
      expMs,
      rank: exhausted ? 100 : 85,
      decision: {
        advice: {
          action: "pop_now",
          severity: exhausted || (expMs != null && expMs <= 24 * HOUR_MS) ? "urgent" : "warning",
          headline: `Pop banked ${kindWord} reset now`,
          detail: `${usedPct.toFixed(0)}% used — trigger reset to refill to 100%${expText ? ` (exp ${expText})` : ""}${unknownResetNote}`,
          entryId: entry.id,
        },
        forceHammer: false,
        urgencyBoost: 0,
        boostScope: "none",
      },
    };
  }

  // Case B: Reset expires soon (<= 48h, or on/before natural reset if <= 72h) and target still has >= 15% left
  const expiresOnOrBefore = expMs != null && regMs != null && expMs <= regMs && expMs <= 72 * HOUR_MS;
  if (expMs != null && (expMs <= 48 * HOUR_MS || expiresOnOrBefore) && remainingPct >= 15) {
    const urgent = expMs <= 12 * HOUR_MS;
    const boost = urgent ? 34 : expMs <= 24 * HOUR_MS ? 28 : 22;
    // Bound promotion by co-blocker headroom (e.g., don't HAMMER a 5h credit when weekly is < 20% left)
    const weeklyConstrained = entry.kind === "5h" && weekly != null && weekly.remainingPct < 20;
    const shortConstrained = entry.kind !== "5h" && short != null && short.remainingPct <= 15;
    const canHammer = !weeklyConstrained && !shortConstrained;

    if (naturalBeforeExpiry && regMs != null) {
      const postResetMs = expMs - regMs;
      return {
        entry,
        expMs,
        rank: urgent ? 70 : 60,
        decision: {
          advice: {
            action: "burn_before_expiry",
            severity: urgent ? "urgent" : "warning",
            headline: `Burn ${remainingPct.toFixed(0)}% before natural ${winName} reset (${regText})`,
            detail: `Natural ${winName} refill in ${regText} — ${formatMs(postResetMs)} after refill before banked reset expires (${expText})`,
            entryId: entry.id,
          },
          forceHammer: canHammer,
          urgencyBoost: canHammer ? boost : 0,
          boostScope: canHammer ? boostScope : "none",
        },
      };
    }

    return {
      entry,
      expMs,
      rank: urgent ? 70 : 60,
      decision: {
        advice: {
          action: "burn_before_expiry",
          severity: urgent ? "urgent" : "warning",
          headline: `Burn ${remainingPct.toFixed(0)}% before reset expires (${expText})`,
          detail: `Use remaining quota first, then pop your banked ${kindWord} reset for a fresh 100%`,
          entryId: entry.id,
        },
        forceHammer: canHammer,
        urgencyBoost: canHammer ? boost : 0,
        boostScope: canHammer ? boostScope : "none",
      },
    };
  }

  // Case C: Banked reset available, no immediate urgency
  return {
    entry,
    expMs,
    rank: 20,
    decision: {
      advice: {
        action: "hold",
        severity: "info",
        headline: `${kindCount} banked ${kindWord} ${plural} ready`,
        detail: `Save until usage nears 85%+${expText ? ` · expires in ${expText}` : ""}`,
        entryId: entry.id,
      },
      forceHammer: false,
      urgencyBoost: 0,
      boostScope: "none",
    },
  };
}

export function computeResetAdvice(
  resets: readonly BankedResetEntry[],
  weekly: WindowStats | null,
  short: WindowStats | null,
  fableWindow: WindowStats | null = null,
  nowMs = Date.now()
): ResetAdviceDecision {
  if (resets.length === 0) {
    return { advice: null, forceHammer: false, urgencyBoost: 0, boostScope: "none" };
  }

  // Count live credits per kind so routine hold headlines never miscount mixed kinds
  const countByKind = new Map<BankedResetKind, number>();
  for (const r of resets) {
    if (r.count <= 0) continue;
    if (entryExpiryMs(r, nowMs).expired) continue;
    countByKind.set(r.kind, (countByKind.get(r.kind) ?? 0) + r.count);
  }

  const candidates: EvaluatedCandidate[] = [];
  for (const entry of resets) {
    const evaluated = evaluateSingleCredit(
      entry,
      countByKind.get(entry.kind) ?? entry.count,
      weekly,
      short,
      fableWindow,
      nowMs
    );
    if (evaluated) candidates.push(evaluated);
  }

  if (candidates.length === 0) {
    return { advice: null, forceHammer: false, urgencyBoost: 0, boostScope: "none" };
  }

  // Deterministic ranking: highest action priority -> earliest expiry -> narrowest scope -> stable ID
  candidates.sort((a, b) => {
    if (b.rank !== a.rank) return b.rank - a.rank;
    const ae = a.expMs ?? Infinity;
    const be = b.expMs ?? Infinity;
    if (ae !== be) return ae - be;
    const as = SCOPE_ORDER[a.entry.kind];
    const bs = SCOPE_ORDER[b.entry.kind];
    if (as !== bs) return as - bs;
    return a.entry.id.localeCompare(b.entry.id);
  });

  return candidates[0]!.decision;
}

// ---------------------------------------------------------------------------
// 3. BankedResetManager: manual persistence + cached read-only API detection
// ---------------------------------------------------------------------------

type FetchResult = { ok: true; data: unknown } | { ok: false };

async function fetchJsonResult(url: string, headers: Record<string, string>): Promise<FetchResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) return { ok: false };
    return { ok: true, data: (await res.json()) as unknown };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchClaudeApiResets(nowMs: number): Promise<{ ok: boolean; entries: BankedResetEntry[] }> {
  if (process.platform === "darwin") return { ok: true, entries: [] };
  const claudeDir = process.env.CLAUDE_CONFIG_DIR?.trim()
    ? expandHome(process.env.CLAUDE_CONFIG_DIR.trim())
    : path.join(os.homedir(), ".claude");
  try {
    const credsPath = path.join(claudeDir, ".credentials.json");
    if (!fs.existsSync(credsPath)) return { ok: true, entries: [] };
    const raw = fs.readFileSync(credsPath, "utf8");
    const creds = JSON.parse(raw) as { claudeAiOauth?: { accessToken?: string } };
    const token = creds.claudeAiOauth?.accessToken?.trim();
    if (!token) return { ok: true, entries: [] };
    const res = await fetchJsonResult(CLAUDE_USAGE_URL, {
      authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      "user-agent": "claude-cli/2.1.0 (external, cli)",
      accept: "application/json",
    });
    if (!res.ok) return { ok: false, entries: [] };
    return { ok: true, entries: parseClaudeResetCredits(res.data, nowMs) };
  } catch {
    return { ok: false, entries: [] };
  }
}

async function fetchCodexApiResets(nowMs: number): Promise<{ ok: boolean; entries: BankedResetEntry[] }> {
  const codexDir = process.env.CODEX_HOME?.trim()
    ? expandHome(process.env.CODEX_HOME.trim())
    : path.join(os.homedir(), ".codex");
  try {
    const authPath = path.join(codexDir, "auth.json");
    if (!fs.existsSync(authPath)) return { ok: true, entries: [] };
    const raw = fs.readFileSync(authPath, "utf8");
    const auth = JSON.parse(raw) as {
      tokens?: { access_token?: string; account_id?: string };
    };
    const token = auth.tokens?.access_token?.trim();
    if (!token) return { ok: true, entries: [] };
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: "application/json",
    };
    const accountId = auth.tokens?.account_id?.trim();
    if (accountId) headers["ChatGPT-Account-Id"] = accountId;
    const res = await fetchJsonResult(CODEX_CREDITS_URL, headers);
    if (!res.ok) return { ok: false, entries: [] };
    return { ok: true, entries: parseCodexResetCredits(res.data, nowMs) };
  } catch {
    return { ok: false, entries: [] };
  }
}

function writeFileAtomically(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, filePath);
}

export interface BankedResetManagerOptions {
  dataDir: string;
  /** Disable live API calls (used in unit tests). */
  disableApiFetch?: boolean;
}

interface ProviderCacheSlot {
  fetchedAtMs: number;
  entries: BankedResetEntry[];
}

function filterLiveEntries(entries: readonly BankedResetEntry[], nowMs: number): BankedResetEntry[] {
  return entries
    .filter((e) => !e.expiresAt || Date.parse(e.expiresAt) > nowMs)
    .map((e) => ({ ...e, remainingHours: remainingHoursFromIso(e.expiresAt, nowMs) }));
}

export class BankedResetManager {
  private readonly filePath: string;
  private readonly disableApiFetch: boolean;
  private apiCache: Partial<Record<"claude" | "codex", ProviderCacheSlot>> = {};
  private apiInflight: Promise<BankedResetEntry[]> | null = null;

  constructor(options: BankedResetManagerOptions) {
    this.filePath = path.join(options.dataDir, "banked-resets.json");
    this.disableApiFetch = Boolean(options.disableApiFetch);
  }

  private readManualRaw(): StoredManualReset[] {
    try {
      if (!fs.existsSync(this.filePath)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (item): item is StoredManualReset =>
          isObj(item) &&
          typeof item.id === "string" &&
          item.id.length > 0 &&
          typeof item.pool === "string" &&
          item.pool.length > 0 &&
          typeof item.kind === "string" &&
          VALID_KINDS.has(item.kind) &&
          typeof item.count === "number" &&
          Number.isInteger(item.count) &&
          item.count > 0
      );
    } catch {
      return [];
    }
  }

  private saveManualRaw(items: StoredManualReset[]): void {
    writeFileAtomically(this.filePath, JSON.stringify(items, null, 2) + "\n");
  }

  addManual(input: AddBankedResetInput, nowMs = Date.now()): StoredManualReset {
    const items = this.readManualRaw();
    const count =
      typeof input.count === "number" && Number.isInteger(input.count) && input.count > 0
        ? Math.min(99, input.count)
        : 1;
    const exp = parseTimestampSafe(input.expiresAt);
    const expiresAt = exp.iso;
    const entry: StoredManualReset = {
      id: `manual:${crypto.randomBytes(6).toString("hex")}`,
      pool: input.pool.trim(),
      kind: VALID_KINDS.has(input.kind) ? input.kind : "weekly",
      count,
      expiresAt,
      ...(input.note?.trim() ? { note: input.note.trim().slice(0, 160) } : {}),
      createdAt: new Date(nowMs).toISOString(),
    };
    items.push(entry);
    this.saveManualRaw(items);
    return entry;
  }

  consumeManual(id: string, amount = 1): boolean {
    const items = this.readManualRaw();
    const idx = items.findIndex((i) => i.id === id);
    if (idx === -1) return false;
    const dec = Math.max(1, Math.floor(amount));
    if (items[idx]!.count <= dec) {
      items.splice(idx, 1);
    } else {
      items[idx] = { ...items[idx]!, count: items[idx]!.count - dec };
    }
    this.saveManualRaw(items);
    return true;
  }

  deleteManual(id: string): boolean {
    const items = this.readManualRaw();
    const next = items.filter((i) => i.id !== id);
    if (next.length === items.length) return false;
    this.saveManualRaw(next);
    return true;
  }

  private cachedApiEntries(nowMs: number): BankedResetEntry[] {
    return [
      ...filterLiveEntries(this.apiCache.claude?.entries ?? [], nowMs),
      ...filterLiveEntries(this.apiCache.codex?.entries ?? [], nowMs),
    ];
  }

  private async readApiResets(refresh: boolean, nowMs: number): Promise<BankedResetEntry[]> {
    if (this.disableApiFetch) return [];
    const claudeFresh =
      !refresh && this.apiCache.claude && nowMs - this.apiCache.claude.fetchedAtMs < API_CACHE_TTL_MS;
    const codexFresh =
      !refresh && this.apiCache.codex && nowMs - this.apiCache.codex.fetchedAtMs < API_CACHE_TTL_MS;
    if (claudeFresh && codexFresh) {
      return this.cachedApiEntries(nowMs);
    }
    if (this.apiInflight) return this.apiInflight;
    const run = Promise.all([fetchClaudeApiResets(nowMs), fetchCodexApiResets(nowMs)])
      .then(([claude, codex]) => {
        if (claude.ok) {
          this.apiCache.claude = { fetchedAtMs: nowMs, entries: claude.entries };
        }
        if (codex.ok) {
          this.apiCache.codex = { fetchedAtMs: nowMs, entries: codex.entries };
        }
        return this.cachedApiEntries(nowMs);
      })
      .catch(() => this.cachedApiEntries(nowMs))
      .finally(() => {
        if (this.apiInflight === run) this.apiInflight = null;
      });
    this.apiInflight = run;
    return run;
  }

  async getByPool(refresh = false, nowMs = Date.now()): Promise<Map<string, BankedResetEntry[]>> {
    const apiEntries = await this.readApiResets(refresh, nowMs);
    const manualRaw = this.readManualRaw();
    const manualLive: BankedResetEntry[] = [];
    let pruned = false;

    for (const m of manualRaw) {
      if (m.expiresAt && Date.parse(m.expiresAt) <= nowMs) {
        pruned = true;
        continue;
      }
      manualLive.push({
        id: m.id,
        pool: m.pool,
        kind: m.kind,
        count: m.count,
        expiresAt: m.expiresAt,
        remainingHours: remainingHoursFromIso(m.expiresAt, nowMs),
        source: "manual",
        label: kindLabel(m.kind),
        ...(m.note ? { note: m.note } : {}),
      });
    }
    if (pruned) {
      this.saveManualRaw(manualRaw.filter((m) => !m.expiresAt || Date.parse(m.expiresAt) > nowMs));
    }

    const byPool = new Map<string, BankedResetEntry[]>();
    for (const entry of [...apiEntries, ...manualLive]) {
      const list = byPool.get(entry.pool) ?? [];
      list.push(entry);
      byPool.set(entry.pool, list);
    }
    for (const list of byPool.values()) {
      list.sort((a, b) => (a.remainingHours ?? Infinity) - (b.remainingHours ?? Infinity) || a.id.localeCompare(b.id));
    }
    return byPool;
  }
}
