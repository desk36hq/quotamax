import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { QuotaAdvisorService } from "../server/advisor";
import {
  BankedResetManager,
  computeResetAdvice,
  parseClaudeResetCredits,
  parseCodexResetCredits,
} from "../server/bankedResets";
import bundled from "../server/default-models.json";
import type { QuotaSource } from "../server/quotaSource";
import type { BankedResetEntry, WindowStats } from "../shared/types";

const nowMs = Date.UTC(2026, 10, 27, 20, 0, 0);
const isoIn = (hours: number) => new Date(nowMs + hours * 3_600_000).toISOString();
const isoInSec = (sec: number) => new Date(nowMs + sec * 1_000).toISOString();

const mkWin = (
  usedPct: number,
  remainingHours: number | null,
  windowHours = 168,
  id = windowHours <= 6 ? "five_hour" : "weekly"
): WindowStats => ({
  id,
  label: id === "monthly" ? "Monthly" : windowHours <= 6 ? "5h" : "Weekly",
  usedPct,
  remainingPct: 100 - usedPct,
  resetsAt: remainingHours != null ? isoIn(remainingHours) : null,
  remainingHours,
  windowHours,
  pace: remainingHours != null && remainingHours > 0 ? 1 : null,
  requiredPctPerHr: remainingHours != null && remainingHours > 0 ? (100 - usedPct) / remainingHours : null,
});

const mkEntry = (
  id: string,
  kind: BankedResetEntry["kind"],
  remainingHours: number | null,
  count = 1,
  pool = "codex"
): BankedResetEntry => ({
  id,
  pool,
  kind,
  count,
  expiresAt: remainingHours != null ? isoIn(remainingHours) : null,
  remainingHours,
  source: "api",
});

// A) Claude cedar_ember parser: groups by (kind, exact expiry), skips paused/expired/empty/unknown/malformed
const claudeResets = parseClaudeResetCredits(
  {
    cedar_ember: {
      eligible: true,
      grants: [
        { id: "g1", resets_left: 1, ends_at: isoIn(20), paused: false, usable_now: true, type: "weekly" },
        { id: "g1b", resets_left: 2, ends_at: isoIn(20), paused: false, usable_now: true, type: "weekly" },
        { id: "g2", resets_left: 2, ends_at: isoIn(48), paused: false, usable_now: true, type: "weekly" },
        { id: "g3", resets_left: 1, ends_at: isoIn(36), paused: false, usable_now: true, gives_back_weekly: true },
        { id: "g4", resets_left: 1, ends_at: isoIn(-5), paused: false, usable_now: true, type: "session" },
        { id: "g5", resets_left: 1, ends_at: isoIn(10), paused: true, usable_now: true, type: "full" },
        { id: "g6", resets_left: 1, ends_at: "not-a-date", paused: false, usable_now: true, type: "weekly" },
        { id: "g7", resets_left: 1, ends_at: isoIn(12), paused: false, usable_now: true, type: "mystery", clears: [] },
      ],
    },
  },
  nowMs
);
assert.equal(claudeResets.length, 3, "two distinct weekly expiry cohorts + fable");
const claudeWeekly20 = claudeResets.find((r) => r.kind === "weekly" && r.remainingHours === 20)!;
const claudeWeekly48 = claudeResets.find((r) => r.kind === "weekly" && r.remainingHours === 48)!;
assert.equal(claudeWeekly20.count, 3, "same-expiry weekly grants combined");
assert.equal(claudeWeekly48.count, 2, "later-expiry weekly grant preserved independently");
assert.equal(claudeResets.find((r) => r.kind === "fable")!.count, 1);

// B) Codex parser: separate expiry cohorts, skips redeemed/expired/unknown/out-of-range numeric expiry
const codexResets = parseCodexResetCredits(
  {
    credits: [
      { id: "c1", status: "available", reset_type: "weekly", expires_at: isoIn(10) },
      { id: "c1b", status: "available", reset_type: "weekly", expires_at: isoIn(10) },
      { id: "c2", status: "available", reset_type: "weekly", expires_at: isoIn(72) },
      { id: "c3", status: "redeemed", reset_type: "weekly", expires_at: isoIn(5) },
      { id: "c4", status: "available", reset_type: "5h_session", expires_at: isoIn(-1) },
      { id: "c5", status: "available", reset_type: "unknown_kind", expires_at: isoIn(12) },
      { id: "c6", status: "available", reset_type: "weekly", expires_at: 1e20 }, // must not throw!
    ],
  },
  nowMs
);
assert.equal(codexResets.length, 2, "distinct expiry cohorts kept separate; malformed rows skipped");
assert.equal(codexResets[0]!.count, 2);
assert.equal(codexResets[0]!.remainingHours, 10);
assert.equal(codexResets[1]!.count, 1);
assert.equal(codexResets[1]!.remainingHours, 72);

// C) Strategic advice: pop_now, burn_before_expiry, hold, and natural-reset guards
const pop = computeResetAdvice([codexResets[0]!], mkWin(92, 80), null, null, nowMs);
assert.equal(pop.advice?.action, "pop_now");
assert.equal(pop.forceHammer, false);

const burn = computeResetAdvice([codexResets[0]!], mkWin(40, 120), null, null, nowMs);
assert.equal(burn.advice?.action, "burn_before_expiry");
assert.equal(burn.forceHammer, true);
assert.ok(burn.urgencyBoost >= 28);

const hold = computeResetAdvice([mkEntry("e1", "weekly", 240)], mkWin(30, 100), null, null, nowMs);
assert.equal(hold.advice?.action, "hold");
assert.equal(hold.forceHammer, false);

// C2) Natural reset guard: 85% used, 3m until natural weekly reset, banked expires in 9h -> hold!
const nearNatural = computeResetAdvice([mkEntry("e1", "weekly", 9)], mkWin(85, 0.05), null, null, nowMs);
assert.equal(nearNatural.advice?.action, "hold");
assert.equal(nearNatural.advice?.severity, "warning");
assert.match(nearNatural.advice?.headline ?? "", /Hold reset.*3m/);
assert.match(nearNatural.advice?.detail ?? "", /15%.*9\.0h/);
assert.equal(nearNatural.forceHammer, true);

// C3) Exhausted right before natural reset (15m away, banked expires in 9h) -> hold & wait
const exhaustedNearNatural = computeResetAdvice([mkEntry("e1", "weekly", 9)], mkWin(100, 0.25), null, null, nowMs);
assert.equal(exhaustedNearNatural.advice?.action, "hold");
assert.equal(exhaustedNearNatural.forceHammer, false);

// C4) Banked reset expires BEFORE imminent natural reset (exp 2h, natural reset 4h) -> pop_now
const expiresBeforeImminentNatural = computeResetAdvice([mkEntry("e1", "weekly", 2)], mkWin(90, 4), null, null, nowMs);
assert.equal(expiresBeforeImminentNatural.advice?.action, "pop_now");

// C5) Mid-usage with natural reset arriving before banked expiry
const burnBeforeNatural = computeResetAdvice([mkEntry("e1", "weekly", 20)], mkWin(60, 2), null, null, nowMs);
assert.equal(burnBeforeNatural.advice?.action, "burn_before_expiry");
assert.equal(burnBeforeNatural.forceHammer, true);
assert.match(burnBeforeNatural.advice?.headline ?? "", /before natural weekly reset \(2\.0h\)/);
assert.match(burnBeforeNatural.advice?.detail ?? "", /20\.0h/);

// F) Cross-window blockers (Astra #1)
const blockedBy5h = computeResetAdvice([mkEntry("w1", "weekly", 9)], mkWin(85, 80), mkWin(100, 4, 5), null, nowMs);
assert.equal(blockedBy5h.advice?.action, "hold", "cannot pop weekly when 5h is 100% blocked");
assert.match(blockedBy5h.advice?.headline ?? "", /Blocked by 5h/);
assert.equal(blockedBy5h.forceHammer, false);

const blockedBy5hBurn = computeResetAdvice([mkEntry("w1", "weekly", 9)], mkWin(0, 80), mkWin(100, 4, 5), null, nowMs);
assert.equal(blockedBy5hBurn.advice?.action, "hold", "cannot burn weekly while 5h is 100% blocked");

const blockedByWeekly = computeResetAdvice([mkEntry("s1", "5h", 2)], mkWin(100, 80), mkWin(100, 4, 5), null, nowMs);
assert.equal(blockedByWeekly.advice?.action, "hold", "cannot pop 5h when weekly is 100% blocked");
assert.match(blockedByWeekly.advice?.headline ?? "", /Blocked by weekly/);

// G) Full credit evaluates weekly & short separately (Astra #2)
const fullUnblocks5h = computeResetAdvice([mkEntry("f1", "full", 9)], mkWin(30, 80), mkWin(100, 4, 5), null, nowMs);
assert.equal(fullUnblocks5h.advice?.action, "pop_now");
assert.match(fullUnblocks5h.advice?.detail ?? "", /70% weekly headroom/);

const fullBothBlocked = computeResetAdvice([mkEntry("f1", "full", 9)], mkWin(100, 0.05), mkWin(100, 4, 5), null, nowMs);
assert.equal(fullBothBlocked.advice?.action, "pop_now", "3m weekly refill does NOT clear 4h short blocker");

// H) Multi-credit selection & order invariance (Astra #3)
const mixedA = computeResetAdvice(
  [mkEntry("s1", "5h", 72), mkEntry("w1", "weekly", 120)],
  mkWin(100, 80),
  mkWin(0, 5, 5),
  null,
  nowMs
);
assert.equal(mixedA.advice?.action, "pop_now", "weekly credit unblocks exhausted pool even when 5h expires sooner");
assert.equal(mixedA.advice?.entryId, "w1");

const pair1 = [mkEntry("b", "weekly", null), mkEntry("a", "5h", null)];
const pair2 = [...pair1].reverse();
const r1 = computeResetAdvice(pair1, mkWin(20, 80), mkWin(20, 4, 5), null, nowMs);
const r2 = computeResetAdvice(pair2, mkWin(20, 80), mkWin(20, 4, 5), null, nowMs);
assert.deepEqual(r1, r2, "swapping equal-expiry credits must preserve exact decision");

// I) Strict window matching & missing telemetry != 0% (Astra #4)
const noCrossWeekly = computeResetAdvice([mkEntry("w1", "weekly", 480)], null, mkWin(100, 4, 5), null, nowMs);
assert.equal(noCrossWeekly.advice?.action, "hold", "weekly credit must never borrow short window");

const noCrossFable = computeResetAdvice([mkEntry("fb1", "fable", 480)], mkWin(100, 80), mkWin(0, 5, 5), null, nowMs);
assert.equal(noCrossFable.advice?.action, "hold", "fable credit must never borrow weekly window");

const missingBoth = computeResetAdvice([mkEntry("w1", "weekly", 9)], null, null, null, nowMs);
assert.equal(missingBoth.advice?.action, "hold", "missing telemetry must never become Burn 100%");
assert.equal(missingBoth.forceHammer, false);

// J) Sub-3m exact timestamp ordering, stale past reset, tight post-refill gap, equality (Astra #5, #8, #11)
const win10s: WindowStats = { ...mkWin(100, 0.05), resetsAt: isoInSec(10) };
const credit60s: BankedResetEntry = { ...mkEntry("w1", "weekly", 0.02), expiresAt: isoInSec(60) };
const sub3m = computeResetAdvice([credit60s], win10s, null, null, nowMs);
assert.equal(sub3m.advice?.action, "hold", "free refill in 10s arrives before credit expires in 60s");

const staleWin: WindowStats = { ...mkWin(0, 0), resetsAt: isoIn(-1) };
const staleRes = computeResetAdvice([mkEntry("w1", "weekly", 9)], staleWin, null, null, nowMs);
assert.equal(staleRes.advice?.action, "hold", "stale past resetsAt must not trigger burn/hammer");
assert.equal(staleRes.forceHammer, false);

const tightGap = computeResetAdvice([mkEntry("w1", "weekly", 10 / 60)], mkWin(85, 0.05), null, null, nowMs);
assert.equal(tightGap.advice?.action, "hold");
assert.equal(tightGap.forceHammer, false, "7m post-refill gap must not forceHammer");
assert.match(tightGap.advice?.detail ?? "", /7m after refill/);

const exactEqShort = computeResetAdvice([mkEntry("w1", "weekly", 0.05)], mkWin(100, 0.05), null, null, nowMs);
assert.equal(exactEqShort.advice?.action, "hold", "credit expiring at exact 3m refill buys negligible time");

// K) Monthly label (Astra #17) & 5h credit bounded by scarce weekly (Astra #6)
const monthlyHold = computeResetAdvice([mkEntry("w1", "weekly", 9)], mkWin(90, 0.05, 720, "monthly"), null, null, nowMs);
assert.match(monthlyHold.advice?.headline ?? "", /natural monthly reset/);

const shortScarceWeekly = computeResetAdvice([mkEntry("s1", "5h", 9)], mkWin(94, 168), mkWin(50, 4, 5), null, nowMs);
assert.equal(shortScarceWeekly.forceHammer, false, "5h credit must not forceHammer when weekly has <20% left");

// D) Manual store: add, persist, consume (decrement & remove), auto-prune expired
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-banked-"));
process.on("exit", () => fs.rmSync(tmpDir, { recursive: true, force: true }));

const mgr = new BankedResetManager({ dataDir: tmpDir, disableApiFetch: true });
const added = mgr.addManual({ pool: "codex", kind: "weekly", count: 2, expiresAt: isoIn(18) }, nowMs);
mgr.addManual({ pool: "codex", kind: "5h", count: 1, expiresAt: isoIn(-2) }, nowMs);

let byPool = await mgr.getByPool(false, nowMs);
assert.equal(byPool.get("codex")?.length, 1, "expired manual entry pruned");
assert.equal(byPool.get("codex")![0]!.count, 2);

assert.equal(mgr.consumeManual(added.id, 1), true);
byPool = await mgr.getByPool(false, nowMs);
assert.equal(byPool.get("codex")![0]!.count, 1);

assert.equal(mgr.consumeManual(added.id, 1), true);
byPool = await mgr.getByPool(false, nowMs);
assert.equal(byPool.get("codex"), undefined);

// E) End-to-end advisor integration: expiring weekly credit -> HAMMER; expiring Fable credit -> ONLY Fable models boosted; clamped percentages
const source: QuotaSource = {
  name: "test",
  displayName: "test",
  async fetch() {
    return [
      {
        sourceId: "codex",
        report: {
          status: "available",
          planLabel: "Plus",
          windows: [
            { id: "weekly", label: "Weekly", usedPct: 45, remainingPct: 55, resetsAt: new Date(Date.now() + 90 * 3_600_000).toISOString(), durationSeconds: 604_800 },
            { id: "five_hour", label: "5h", usedPct: -5, remainingPct: 105, resetsAt: new Date(Date.now() + 4 * 3_600_000).toISOString(), durationSeconds: 18_000 },
          ],
        },
      },
      {
        sourceId: "claude",
        report: {
          status: "available",
          planLabel: "Max",
          windows: [
            { id: "weekly", label: "Weekly", usedPct: 30, remainingPct: 70, resetsAt: new Date(Date.now() + 160 * 3_600_000).toISOString(), durationSeconds: 604_800 },
            { id: "five_hour", label: "5h", usedPct: 20, remainingPct: 80, resetsAt: new Date(Date.now() + 4 * 3_600_000).toISOString(), durationSeconds: 18_000 },
            { id: "weekly_model_fable", label: "Fable", usedPct: 50, remainingPct: 50, resetsAt: new Date(Date.now() + 80 * 3_600_000).toISOString(), durationSeconds: 604_800 },
          ],
        },
      },
    ];
  },
};

const svc = new QuotaAdvisorService({
  readSettings: async () => ({ aaApiKey: "", recalibrateOnSync: false }),
  quotaSource: source,
  bundledCatalog: bundled,
  dataDir: tmpDir,
  disableBankedResetApi: true,
});

const before = await svc.getSnapshot(true);
const codexBefore = before.pools.find((p) => p.pool === "codex")!;
assert.equal(codexBefore.mode, "BALANCED");
assert.equal(codexBefore.short?.usedPct, 0, "negative usedPct clamped to 0");
assert.equal(codexBefore.short?.remainingPct, 100, "remainingPct derived cleanly as 100");

const after = await svc.addBankedReset({
  pool: "codex",
  kind: "weekly",
  count: 1,
  expiresAt: new Date(Date.now() + 14 * 3_600_000).toISOString(),
});
const codexAfter = after.pools.find((p) => p.pool === "codex")!;
assert.equal(codexAfter.mode, "HAMMER", "expiring banked reset should boost pool into HAMMER");
assert.equal(codexAfter.resetAdvice?.action, "burn_before_expiry");
assert.equal(codexAfter.bankedResets?.length, 1);

// Fable credit must NOT put entire Claude pool into HAMMER or boost non-Fable Claude models
const claudeBeforeRec = before.recommendations.hard.find((m) => m.pool === "claude" && m.modelId.includes("sonnet"))!;
const afterFable = await svc.addBankedReset({
  pool: "claude",
  kind: "fable",
  count: 1,
  expiresAt: new Date(Date.now() + 9 * 3_600_000).toISOString(),
});
const claudePoolAfter = afterFable.pools.find((p) => p.pool === "claude")!;
assert.notEqual(claudePoolAfter.mode, "HAMMER", "Fable credit must not force entire Claude pool into HAMMER");
const claudeSonnetAfter = afterFable.recommendations.hard.find((m) => m.pool === "claude" && m.modelId.includes("sonnet"))!;
assert.equal(claudeSonnetAfter.urgencyBonus, claudeBeforeRec.urgencyBonus, "non-Fable Claude model urgency unchanged");

console.log("ALL BANKED RESET CHECKS PASSED (A–K)");
