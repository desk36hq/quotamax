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

function isPeakAtUtc(utcDay: number, minuteOfDay: number, windows: readonly PeakWindowRule[]): boolean {
  for (const w of windows) {
    const start = parseHhMm(w.startUtc);
    const end = parseHhMm(w.endUtc);
    if (start == null || end == null || start === end) continue;
    if (start < end) {
      if (w.days.includes(utcDay) && minuteOfDay >= start && minuteOfDay < end) {
        return true;
      }
    } else {
      // Overnight wrap (e.g. 22:00 -> 02:00)
      if (w.days.includes(utcDay) && minuteOfDay >= start) return true;
      const prevDay = (utcDay + 6) % 7;
      if (w.days.includes(prevDay) && minuteOfDay < end) return true;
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
  schedule: PeakSchedule,
  nowMs: number,
  currentlyPeak: boolean
): number | null {
  const boundaryMinutes = new Set<number>();
  for (const w of schedule.windows) {
    const start = parseHhMm(w.startUtc);
    const end = parseHhMm(w.endUtc);
    if (start != null) boundaryMinutes.add(start % 1440);
    if (end != null) boundaryMinutes.add(end % 1440);
  }
  if (boundaryMinutes.size === 0) return null;
  const sortedBounds = [...boundaryMinutes].sort((a, b) => a - b);

  const nowDate = new Date(nowMs);
  const dayStartUtcMs = Date.UTC(
    nowDate.getUTCFullYear(),
    nowDate.getUTCMonth(),
    nowDate.getUTCDate()
  );

  for (let dayOffset = 0; dayOffset <= 8; dayOffset++) {
    const baseMs = dayStartUtcMs + dayOffset * DAY_MS;
    const utcDay = new Date(baseMs).getUTCDay();
    for (const min of sortedBounds) {
      const candidateMs = baseMs + min * MIN_MS;
      if (candidateMs <= nowMs) continue;
      const peakAtCandidate = isPeakAtUtc(utcDay, min, schedule.windows);
      if (peakAtCandidate !== currentlyPeak) {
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

  const d = new Date(nowMs);
  const utcDay = d.getUTCDay();
  const minuteOfDay = d.getUTCHours() * 60 + d.getUTCMinutes();
  const inPeak = isPeakAtUtc(utcDay, minuteOfDay, schedule.windows);
  const nextMs = findNextTransitionMs(schedule, nowMs, inPeak);
  const minutesToTransition = nextMs != null ? Math.max(1, Math.ceil((nextMs - nowMs) / MIN_MS)) : null;
  const nextTransitionAt = nextMs != null ? new Date(nextMs).toISOString() : null;
  const multStr = formatMultiplier(schedule.peakMultiplier);
  const durStr = minutesToTransition != null ? formatMinutes(minutesToTransition) : "";
  const threshK = Math.max(10, Math.min(300, Math.round(cacheStickThresholdK)));
  const breakeven = Math.ceil(stickBreakevenTurns(threshK * 1_000, schedule.peakMultiplier));

  if (inPeak) {
    const endingSoon = minutesToTransition != null && minutesToTransition <= SOON_THRESHOLD_MIN;
    return {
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
  }

  const startingSoon = minutesToTransition != null && minutesToTransition <= SOON_THRESHOLD_MIN;
  return {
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
