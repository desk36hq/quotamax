/**
 * Time-of-day Peak / Off-Peak schedule evaluator & cache-aware switching breakeven helper.
 * Host-neutral, zero external dependencies (safe for both Paseo and Orca).
 */

import type { PeakSchedule, PeakWindowRule, PoolPeakState } from "../shared/types";

const MIN_MS = 60_000;
const DAY_MS = 24 * 60 * MIN_MS;
const SOON_THRESHOLD_MIN = 30;

function parseHhMm(raw: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 24 || min < 0 || min > 59) return null;
  if (h === 24 && min > 0) return null;
  return h * 60 + min;
}

interface CompiledWindow {
  dayMask: number;
  start: number;
  end: number;
  wraps: boolean;
}

interface CompiledSchedule {
  windows: CompiledWindow[];
  sortedBounds: number[];
  multStr: string;
  lastNextMs: number | null;
  lastNextIso: string | null;
  lastMinuteBucket: number;
  lastThreshK: number;
  lastResult: PoolPeakState | null;
}

const compiledCache = new WeakMap<PeakSchedule, CompiledSchedule>();

function compileSchedule(schedule: PeakSchedule): CompiledSchedule {
  const cached = compiledCache.get(schedule);
  if (cached) return cached;

  const windows: CompiledWindow[] = [];
  const boundarySet = new Set<number>();
  for (let i = 0; i < schedule.windows.length; i++) {
    const w = schedule.windows[i]!;
    const start = parseHhMm(w.startUtc);
    const end = parseHhMm(w.endUtc);
    if (start != null) boundarySet.add(start % 1440);
    if (end != null) boundarySet.add(end % 1440);
    if (start == null || end == null || start === end) continue;
    let dayMask = 0;
    for (let j = 0; j < w.days.length; j++) {
      dayMask |= 1 << w.days[j]!;
    }
    windows.push({ dayMask, start, end, wraps: start > end });
  }
  const sortedBounds = [...boundarySet].sort((a, b) => a - b);
  const compiled: CompiledSchedule = {
    windows,
    sortedBounds,
    multStr: formatMultiplier(schedule.peakMultiplier),
    lastNextMs: null,
    lastNextIso: null,
    lastMinuteBucket: -1,
    lastThreshK: -1,
    lastResult: null,
  };
  compiledCache.set(schedule, compiled);
  return compiled;
}

function isPeakAtUtc(utcDay: number, minuteOfDay: number, windows: readonly CompiledWindow[]): boolean {
  const dayBit = 1 << utcDay;
  const prevBit = 1 << ((utcDay + 6) % 7);
  for (let i = 0; i < windows.length; i++) {
    const w = windows[i]!;
    if (!w.wraps) {
      if ((w.dayMask & dayBit) !== 0 && minuteOfDay >= w.start && minuteOfDay < w.end) {
        return true;
      }
    } else {
      // Overnight wrap (e.g. 22:00 -> 02:00)
      if ((w.dayMask & dayBit) !== 0 && minuteOfDay >= w.start) return true;
      if ((w.dayMask & prevBit) !== 0 && minuteOfDay < w.end) return true;
    }
  }
  return false;
}

function formatMinutes(mins: number): string {
  const rounded = Math.max(1, Math.round(mins));
  if (rounded < 60) return `${rounded}m`;
  const h = Math.floor(rounded / 60);
  const m = rounded % 60;
  if (h < 24) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const remH = h % 24;
  return remH > 0 ? `${d}d ${remH}h` : `${d}d`;
}

function formatMultiplier(mult: number): string {
  return Number.isInteger(mult) ? `${mult}x` : `${mult.toFixed(1)}x`;
}

/**
 * Compute how many remaining turns N* it takes for switching to an off-peak model
 * (cold-starting `cachedTokens` uncached) to beat sticking on a warm cached session
 * during a `peakMultiplier` window.
 *
 *   Stick cost(N)  = N * peakMultiplier * (cacheReadDiscount * C + delta)
 *   Switch cost(N) = (coldStartFactor * C + delta) + (N - 1) * (cacheReadDiscount * C + delta)
 */
export function stickBreakevenTurns(
  cachedTokens: number,
  peakMultiplier: number,
  cacheReadDiscount = 0.1,
  deltaTokensPerTurn = 5_000,
  coldStartFactor = 1.0
): number {
  if (cachedTokens <= 0 || peakMultiplier <= 1) return 1;
  const coldPenalty = Math.max(0, coldStartFactor - cacheReadDiscount) * cachedTokens;
  const perTurnSavings = (peakMultiplier - 1) * (cacheReadDiscount * cachedTokens + deltaTokensPerTurn);
  if (perTurnSavings <= 0) return Infinity;
  return Number((1 + coldPenalty / perTurnSavings).toFixed(1));
}

/**
 * Find the next UTC timestamp (strictly > nowMs) when peak status flips,
 * scanning candidate boundary points across the next 8 UTC days.
 */
function findNextTransitionMs(
  compiled: CompiledSchedule,
  nowMs: number,
  nowUtcDay: number,
  dayStartUtcMs: number,
  currentlyPeak: boolean
): number | null {
  const { sortedBounds, windows } = compiled;
  if (sortedBounds.length === 0) return null;

  for (let dayOffset = 0; dayOffset <= 8; dayOffset++) {
    const baseMs = dayStartUtcMs + dayOffset * DAY_MS;
    const utcDay = (nowUtcDay + dayOffset) % 7;
    for (let i = 0; i < sortedBounds.length; i++) {
      const min = sortedBounds[i]!;
      const candidateMs = baseMs + min * MIN_MS;
      if (candidateMs <= nowMs) continue;
      if (isPeakAtUtc(utcDay, min, windows) !== currentlyPeak) {
        return candidateMs;
      }
    }
  }
  return null;
}

export function evaluatePeakSchedule(
  schedule: PeakSchedule | undefined,
  nowMs = Date.now(),
  cacheStickThresholdK = 50
): PoolPeakState | null {
  if (!schedule || !Array.isArray(schedule.windows) || schedule.windows.length === 0) {
    return null;
  }
  if (!Number.isFinite(schedule.peakMultiplier) || schedule.peakMultiplier <= 1) {
    return null;
  }

  const compiled = compileSchedule(schedule);
  const threshK = Math.max(10, Math.min(300, Math.round(cacheStickThresholdK)));
  const minuteBucket = Math.floor(nowMs / MIN_MS);
  if (
    compiled.lastResult !== null &&
    compiled.lastMinuteBucket === minuteBucket &&
    compiled.lastThreshK === threshK
  ) {
    // Only reuse if we haven't crossed exact second boundary of nextMs
    if (compiled.lastNextMs === null || nowMs < compiled.lastNextMs) {
      const remMins =
        compiled.lastNextMs !== null ? Math.max(1, Math.ceil((compiled.lastNextMs - nowMs) / MIN_MS)) : null;
      if (remMins === compiled.lastResult.minutesToTransition) {
        return compiled.lastResult;
      }
    }
  }

  const dayIndex = Math.floor(nowMs / DAY_MS);
  const dayStartUtcMs = dayIndex * DAY_MS;
  // 1970-01-01 was Thursday (UTC day 4)
  const utcDay = ((dayIndex + 4) % 7 + 7) % 7;
  const minuteOfDay = Math.floor((nowMs - dayStartUtcMs) / MIN_MS);
  const inPeak = isPeakAtUtc(utcDay, minuteOfDay, compiled.windows);
  const nextMs = findNextTransitionMs(compiled, nowMs, utcDay, dayStartUtcMs, inPeak);
  const minutesToTransition = nextMs != null ? Math.max(1, Math.ceil((nextMs - nowMs) / MIN_MS)) : null;
  let nextTransitionAt: string | null = null;
  if (nextMs != null) {
    if (compiled.lastNextMs === nextMs && compiled.lastNextIso !== null) {
      nextTransitionAt = compiled.lastNextIso;
    } else {
      nextTransitionAt = new Date(nextMs).toISOString();
      compiled.lastNextMs = nextMs;
      compiled.lastNextIso = nextTransitionAt;
    }
  }
  const multStr = compiled.multStr;
  const durStr = minutesToTransition != null ? formatMinutes(minutesToTransition) : "";
  const breakeven = Math.ceil(stickBreakevenTurns(threshK * 1_000, schedule.peakMultiplier));

  let result: PoolPeakState;
  if (inPeak) {
    const endingSoon = minutesToTransition != null && minutesToTransition <= SOON_THRESHOLD_MIN;
    result = {
      status: endingSoon ? "off_peak_soon" : "peak",
      multiplier: schedule.peakMultiplier,
      peakMultiplier: schedule.peakMultiplier,
      nextTransitionAt,
      minutesToTransition,
      badgeLabel: endingSoon
        ? `OFF-PEAK IN ${durStr}`
        : `PEAK ${multStr}${durStr ? ` · ${durStr}` : ""}`,
      guidance: endingSoon
        ? `Peak (${multStr}) ends in ${durStr} — defer heavy new runs until off-peak; stick if wrapping up a warm cached session`
        : `Peak (${multStr}) active${durStr ? ` for ${durStr}` : ""} — start new tasks off-peak; stick on active sessions with >${threshK}k cached context (cold-start takes ~${breakeven}+ turns to break even)`,
    };
  } else {
    const startingSoon = minutesToTransition != null && minutesToTransition <= SOON_THRESHOLD_MIN;
    result = {
      status: startingSoon ? "peak_soon" : "off_peak",
      multiplier: 1.0,
      peakMultiplier: schedule.peakMultiplier,
      nextTransitionAt,
      minutesToTransition,
      badgeLabel: startingSoon
        ? `PEAK ${multStr} IN ${durStr}`
        : `OFF-PEAK · ${multStr} stretch`,
      guidance: startingSoon
        ? `Peak (${multStr}) starts in ${durStr} — start new long tasks on an off-peak pool; warm >${threshK}k cached sessions can finish across the boundary`
        : `Off-peak active (${multStr} quota stretch${durStr ? ` · next peak in ${durStr}` : ""})`,
    };
  }
  compiled.lastMinuteBucket = minuteBucket;
  compiled.lastThreshK = threshK;
  compiled.lastResult = result;
  return result;
}
