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

// Fable credit must NOT put entire Claude pool into HAMMER or boost non-Fable Claude models,
// AND MUST boost Fable-window models when weekly headroom is ample!
const fableModels = before.recommendations.hard.filter((m) => m.pool === "claude" && m.modelId.includes("fable"));
assert.ok(fableModels.length > 0, "bundled catalog must include a Fable-window model");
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
assert.equal(claudeSonnetAfter.urgencyBonus, claudePoolAfter.urgencyBonus, "non-Fable Claude model gets zero Fable boost");
const fableBefore = fableModels[0]!;
const fableAfter = afterFable.recommendations.hard.find((m) => m.modelId === fableBefore.modelId)!;
assert.ok(fableAfter.urgencyBonus > claudePoolAfter.urgencyBonus + 20, "Fable model SHOULD receive Fable credit boost when weekly headroom is ample");

// L) Astra Round-2 Release-Blocker Invariants
// L1) Full credit with W 85%/80h, S 100%/3m, full exp 9h -> HOLD (sole exhausted window refills in 3m!)
const fullSoleBlockedImminent = computeResetAdvice(
  [mkEntry("f1", "full", 9)],
  mkWin(85, 80),
  mkWin(100, 0.05, 5),
  null,
  nowMs
);
assert.equal(fullSoleBlockedImminent.advice?.action, "hold", "do not pop full credit to avoid a 3m short wait");
assert.match(fullSoleBlockedImminent.advice?.headline ?? "", /Hold full reset.*3m/);

// L2) Multi-blocker Fable: W 100%/1h, S 100%/4h, F 100%/80h, fable exp 2h -> expires before 4h short blocker!
const fableTwoBlockers = computeResetAdvice(
  [mkEntry("fb1", "fable", 2, 1, "claude")],
  mkWin(100, 1),
  mkWin(100, 4, 5),
  mkWin(100, 80, 168, "weekly_model_fable"),
  nowMs
);
assert.equal(fableTwoBlockers.advice?.action, "hold");
assert.match(fableTwoBlockers.advice?.detail ?? "", /expires.*before 5h limit clears \(4\.0h\)/);

// L3) Unknown blocker clearance time must NOT claim credit expires before blocker clears
const unknownBlocker = computeResetAdvice(
  [mkEntry("w1", "weekly", 9)],
  mkWin(85, 80),
  mkWin(100, null, 5),
  null,
  nowMs
);
assert.equal(unknownBlocker.advice?.action, "hold");
assert.match(unknownBlocker.advice?.detail ?? "", /refill time unknown/);

// L4) Strict scope parsers: reject "small", missing reset_type, and unknown Claude clears
const strictCodex = parseCodexResetCredits(
  {
    credits: [
      { id: "bad1", status: "available", reset_type: "small", expires_at: isoIn(10) },
      { id: "bad2", status: "available", expires_at: isoIn(10) },
      { id: "bad3", status: "available", reset_type: "codex_rate_limits", is_supported_by_plan: false, expires_at: isoIn(10) },
      { id: "ok1", status: "available", reset_type: "weekly", expires_at: isoIn(10) },
      { id: "ok2", status: "available", reset_type: "codex_rate_limits", is_supported_by_plan: true, expires_at: isoIn(12) },
    ],
  },
  nowMs
);
assert.equal(strictCodex.length, 2, "weekly + live codex_rate_limits accepted; unsupported/unknown skipped");
assert.equal(strictCodex.find((r) => r.kind === "weekly")?.count, 1);
assert.equal(strictCodex.find((r) => r.kind === "full")?.count, 1);

const strictClaude = parseClaudeResetCredits(
  {
    cedar_ember: {
      eligible: true,
      grants: [
        { id: "b1", resets_left: 1, ends_at: isoIn(10), clears: ["mystery"] },
        { id: "b2", resets_left: 1, ends_at: isoIn(10), clears: ["five_hour", "mystery"] },
        { id: "b3", resets_left: 1, ends_at: isoIn(10), clears: ["five_hour", "weekly_model_fable"] },
        { id: "ok1", resets_left: 1, ends_at: isoIn(10), clears: ["five_hour", "seven_day"] },
        { id: "ok2", resets_left: 1, ends_at: isoIn(10), clears: ["weekly_model_fable"] },
      ],
    },
  },
  nowMs
);
assert.equal(strictClaude.length, 2, "full + fable-only accepted; mixed five_hour+fable and unknown clears rejected");
assert.equal(strictClaude.find((r) => r.kind === "full")?.count, 1);
assert.equal(strictClaude.find((r) => r.kind === "fable")?.count, 1);

// L5) Fable scarce weekly headroom (6% left) suppresses Fable boost; 95%/6h holds; ±1s at 3m both hold
const fableScarceWeekly = computeResetAdvice(
  [mkEntry("fb1", "fable", 9, 1, "claude")],
  mkWin(94, 168),
  mkWin(20, 4, 5),
  mkWin(50, 80, 168, "weekly_model_fable"),
  nowMs
);
assert.equal(fableScarceWeekly.forceHammer, false, "scarce weekly headroom must suppress Fable boost");

const hold95At6h = computeResetAdvice([mkEntry("w1", "weekly", 9)], mkWin(95, 6), null, null, nowMs);
assert.equal(hold95At6h.advice?.action, "hold", "95% used with 6h natural refill and 9h expiry should hold");

const win180s: WindowStats = { ...mkWin(100, 0.05), resetsAt: isoInSec(180) };
const exp179s: BankedResetEntry = { ...mkEntry("w1", "weekly", 0.05), expiresAt: isoInSec(179) };
const exp180s: BankedResetEntry = { ...mkEntry("w1", "weekly", 0.05), expiresAt: isoInSec(180) };
assert.equal(computeResetAdvice([exp179s], win180s, null, null, nowMs).advice?.action, "hold", "179s vs 180s holds");
assert.equal(computeResetAdvice([exp180s], win180s, null, null, nowMs).advice?.action, "hold", "180s vs 180s holds");

// L6) Tight post-refill gap (<30m) at 30% usage must NOT forceHammer
const tightMidUsage = computeResetAdvice([mkEntry("w1", "weekly", 10 / 60)], mkWin(30, 0.05), null, null, nowMs);
assert.equal(tightMidUsage.forceHammer, false, "7m post-refill gap at 30% usage must not forceHammer");

// L7) Service restoration (100% blocked Fable) outranks 95%-used weekly
const fableRestores = computeResetAdvice(
  [mkEntry("w1", "weekly", 9, 1, "claude"), mkEntry("fb1", "fable", 24, 1, "claude")],
  mkWin(95, 168),
  mkWin(0, 5, 5),
  mkWin(100, 80, 168, "weekly_model_fable"),
  nowMs
);
assert.equal(fableRestores.advice?.entryId, "fb1", "100%-blocked service restoration outranks 95%-used weekly");

// L8) Advisor stale co-window + stale Fable penalty skipped + 84.25% rounding + slow readSettings & cached expiry
const staleSource: QuotaSource = {
  name: "stale-test",
  displayName: "stale-test",
  async fetch() {
    return [
      {
        sourceId: "codex",
        report: {
          status: "available",
          planLabel: "Plus",
          windows: [
            { id: "weekly", label: "Weekly", usedPct: 84.25, resetsAt: new Date(Date.now() + 80 * 3_600_000).toISOString(), durationSeconds: 604_800 },
            { id: "five_hour", label: "5h", usedPct: 100, resetsAt: new Date(Date.now() - 3_600_000).toISOString(), durationSeconds: 18_000 },
          ],
        },
      },
      {
        sourceId: "claude",
        report: {
          status: "available",
          planLabel: "Max",
          windows: [
            { id: "weekly", label: "Weekly", usedPct: 20, resetsAt: new Date(Date.now() + 120 * 3_600_000).toISOString(), durationSeconds: 604_800 },
            { id: "five_hour", label: "5h", usedPct: 10, resetsAt: new Date(Date.now() + 4 * 3_600_000).toISOString(), durationSeconds: 18_000 },
            { id: "weekly_model_fable", label: "Fable", usedPct: 100, resetsAt: new Date(Date.now() - 3_600_000).toISOString(), durationSeconds: 604_800 },
          ],
        },
      },
    ];
  },
};
let settingsDelayMs = 0;
const staleSvc = new QuotaAdvisorService({
  readSettings: async () => {
    if (settingsDelayMs > 0) await new Promise((r) => setTimeout(r, settingsDelayMs));
    return { aaApiKey: "", recalibrateOnSync: false };
  },
  quotaSource: staleSource,
  bundledCatalog: bundled,
  dataDir: fs.mkdtempSync(path.join(tmpDir, "stale-")),
  disableBankedResetApi: true,
});
const staleSnap = await staleSvc.getSnapshot(true);
const staleCodex = staleSnap.pools.find((p) => p.pool === "codex")!;
assert.notEqual(staleCodex.mode, "THROTTLED_5H", "stale past 5h window must not throttle pool");
assert.equal(
  Number(((staleCodex.weekly?.usedPct ?? 0) + (staleCodex.weekly?.remainingPct ?? 0)).toFixed(1)),
  100,
  "rounded usedPct + remainingPct must sum to 100.0"
);
const staleFableRec = staleSnap.recommendations.frontier.find((m) => m.modelId.includes("fable"))!;
assert.ok(staleFableRec.fitScore > 50, "stale Fable window must not apply -60 model penalty");

// Credit expiring during slow readSettings() must NOT appear as pop_now, and cached getSnapshot(false) re-polls past expiry
await staleSvc.addBankedReset({
  pool: "codex",
  kind: "weekly",
  count: 1,
  expiresAt: new Date(Date.now() + 80).toISOString(),
});
settingsDelayMs = 130;
const afterSlowSettings = await staleSvc.getSnapshot(true);
settingsDelayMs = 0;
assert.equal(
  afterSlowSettings.pools.find((p) => p.pool === "codex")?.bankedResets?.length ?? 0,
  0,
  "credit expiring during readSettings() must be pruned before snapshot delivery"
);

await staleSvc.addBankedReset({
  pool: "codex",
  kind: "weekly",
  count: 1,
  expiresAt: new Date(Date.now() + 90).toISOString(),
});
const cachedBefore = await staleSvc.getSnapshot(false);
assert.equal(cachedBefore.pools.find((p) => p.pool === "codex")?.bankedResets?.length, 1);
await new Promise((r) => setTimeout(r, 120));
const cachedAfterExpiry = await staleSvc.getSnapshot(false);
assert.equal(
  cachedAfterExpiry.pools.find((p) => p.pool === "codex")?.bankedResets?.length ?? 0,
  0,
  "cached getSnapshot(false) must re-poll once a banked credit deadline passes"
);

// L9) Account-switch cache isolation, prolonged failure TTL, and malformed HTTP 200 rejection
const codexHomeA = fs.mkdtempSync(path.join(tmpDir, "codex-a-"));
const codexHomeB = fs.mkdtempSync(path.join(tmpDir, "codex-b-"));
fs.writeFileSync(path.join(codexHomeA, "auth.json"), JSON.stringify({ tokens: { access_token: "tok-a", account_id: "acct-a" } }));
fs.writeFileSync(path.join(codexHomeB, "auth.json"), JSON.stringify({ tokens: { access_token: "tok-b", account_id: "acct-b" } }));

const origFetch = globalThis.fetch;
const origCodexHome = process.env.CODEX_HOME;
const origClaudeDir = process.env.CLAUDE_CONFIG_DIR;
try {
  process.env.CLAUDE_CONFIG_DIR = path.join(tmpDir, "no-claude");
  process.env.CODEX_HOME = codexHomeA;
  let mode: "ok" | "fail" | "malformed" | "empty" = "ok";
  globalThis.fetch = (async () => {
    if (mode === "fail") throw new Error("timeout");
    if (mode === "malformed") {
      return new Response(JSON.stringify({ error: "invalid" }), { status: 200 });
    }
    if (mode === "empty") {
      return new Response(JSON.stringify({ credits: [] }), { status: 200 });
    }
    return new Response(
      JSON.stringify({
        credits: [
          { id: "c1", status: "available", reset_type: "weekly", expires_at: isoIn(2 / 60) },
          { id: "c2", status: "available", reset_type: "weekly", expires_at: null },
        ],
      }),
      { status: 200 }
    );
  }) as typeof fetch;

  const apiMgr = new BankedResetManager({ dataDir: fs.mkdtempSync(path.join(tmpDir, "api-")) });
  const t0 = nowMs;
  const p0 = await apiMgr.getByPool(true, t0);
  assert.equal(p0.get("codex")?.length, 2, "initial fetch returns both cohorts");

  // Malformed HTTP 200 must NOT wipe valid cached inventory
  mode = "malformed";
  const pMal = await apiMgr.getByPool(true, t0 + 60_000);
  assert.equal(pMal.get("codex")?.length, 2, "malformed HTTP 200 preserves live cache");

  // True cache hit across first cohort's 2m expiry (at +3m, inside 5m TTL) prunes ONLY the expired cohort
  mode = "fail";
  const pAfter2m = await apiMgr.getByPool(false, t0 + 3 * 60_000);
  assert.equal(pAfter2m.get("codex")?.length, 1, "expired 2m cohort pruned while non-expiring cohort survives");
  assert.equal(pAfter2m.get("codex")![0]!.expiresAt, null);

  // Prolonged failure (> 30m) expires unverified stale fallback
  const pStale = await apiMgr.getByPool(true, t0 + 35 * 60_000);
  assert.equal(pStale.get("codex"), undefined, "prolonged failure drops unverified stale fallback");

  // Re-populate Account A, then switch to Account B with failing fetch -> Account A credits must NOT leak!
  mode = "ok";
  await apiMgr.getByPool(true, t0 + 36 * 60_000);
  process.env.CODEX_HOME = codexHomeB;
  mode = "fail";
  const pAcctB = await apiMgr.getByPool(true, t0 + 37 * 60_000);
  assert.equal(pAcctB.get("codex"), undefined, "account switch invalidates previous account cache");

  // Concurrent in-flight account switch: hold Account A's fetch open, switch to B, release A -> B gets nothing from A!
  process.env.CODEX_HOME = codexHomeA;
  let releaseA!: () => void;
  const gateA = new Promise<void>((r) => {
    releaseA = r;
  });
  globalThis.fetch = (async (_url, init) => {
    const authHdr = (init?.headers as Record<string, string> | undefined)?.authorization ?? "";
    if (authHdr.includes("tok-a")) {
      await gateA;
      return new Response(
        JSON.stringify({
          credits: [{ id: "ca", status: "available", reset_type: "weekly", expires_at: null }],
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ credits: [] }), { status: 200 });
  }) as typeof fetch;

  const inflightMgr = new BankedResetManager({ dataDir: fs.mkdtempSync(path.join(tmpDir, "inflight-")) });
  const reqA = inflightMgr.getByPool(true, t0 + 37 * 60_000);
  process.env.CODEX_HOME = codexHomeB;
  const reqB = inflightMgr.getByPool(true, t0 + 37 * 60_000);
  releaseA();
  const [resA, resB] = await Promise.all([reqA, reqB]);
  assert.equal(resB.get("codex"), undefined, "Account B must never receive Account A's concurrent in-flight credit");
  assert.equal(resA.get("codex"), undefined, "Superseded Account A response must not leak into current Account B state");

  // L10) Advisor-level snapshot cache: account switch, failed-refresh expiry pruning, and Fable deadline invalidation
  process.env.CODEX_HOME = codexHomeA;
  globalThis.fetch = (async (_url, init) => {
    const authHdr = (init?.headers as Record<string, string> | undefined)?.authorization ?? "";
    if (authHdr.includes("tok-a")) {
      return new Response(
        JSON.stringify({
          credits: [
            { id: "ca", status: "available", reset_type: "weekly", expires_at: new Date(Date.now() + 9 * 3_600_000).toISOString() },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ credits: [] }), { status: 200 });
  }) as typeof fetch;

  let failSource = false;
  let fetchCount = 0;
  let fableResetAt = new Date(Date.now() + 80).toISOString();
  const advSource: QuotaSource = {
    name: "adv-cache-test",
    displayName: "adv-cache-test",
    async fetch() {
      fetchCount += 1;
      if (failSource) throw new Error("quota source offline");
      return [
        {
          sourceId: "codex",
          report: {
            status: "available",
            planLabel: "Plus",
            windows: [
              { id: "weekly", label: "Weekly", usedPct: 92, resetsAt: new Date(Date.now() + 80 * 3_600_000).toISOString(), durationSeconds: 604_800 },
              { id: "five_hour", label: "5h", usedPct: 10, resetsAt: new Date(Date.now() - 3_600_000).toISOString(), durationSeconds: 18_000 },
            ],
          },
        },
        {
          sourceId: "claude",
          report: {
            status: "available",
            planLabel: "Max",
            windows: [
              { id: "weekly", label: "Weekly", usedPct: 20, resetsAt: new Date(Date.now() + 120 * 3_600_000).toISOString(), durationSeconds: 604_800 },
              { id: "five_hour", label: "5h", usedPct: 10, resetsAt: new Date(Date.now() + 4 * 3_600_000).toISOString(), durationSeconds: 18_000 },
              { id: "weekly_model_fable", label: "Fable", usedPct: 100, resetsAt: fableResetAt, durationSeconds: 604_800 },
            ],
          },
        },
      ];
    },
  };

  const advSvc = new QuotaAdvisorService({
    readSettings: async () => ({ aaApiKey: "", recalibrateOnSync: false }),
    quotaSource: advSource,
    bundledCatalog: bundled,
    dataDir: fs.mkdtempSync(path.join(tmpDir, "adv-cache-")),
  });

  // Account A sees its weekly credit + pop_now, AND Fable currently has -60 penalty
  const snapA = await advSvc.getSnapshot(false);
  assert.equal(snapA.pools.find((p) => p.pool === "codex")?.resetAdvice?.action, "pop_now");
  const fablePenalized = snapA.recommendations.frontier.find((m) => m.modelId.includes("fable"))!;
  assert.ok(fablePenalized.fitScore < 50, "active Fable exhaustion applies -60 penalty");

  // Switch to Account B -> unforced getSnapshot(false) must NOT return Account A's cached credit!
  process.env.CODEX_HOME = codexHomeB;
  const snapB = await advSvc.getSnapshot(false);
  assert.equal(snapB.pools.find((p) => p.pool === "codex")?.bankedResets?.length ?? 0, 0, "Advisor getSnapshot(false) must invalidate on account switch");
  assert.equal(snapB.pools.find((p) => p.pool === "codex")?.resetAdvice, null);

  // Wait past Fable's +80ms deadline -> unforced getSnapshot(false) must invalidate and drop the stale -60 penalty!
  await new Promise((r) => setTimeout(r, 120));
  const snapPostFable = await advSvc.getSnapshot(false);
  const fableCleared = snapPostFable.recommendations.frontier.find((m) => m.modelId.includes("fable"))!;
  assert.ok(fableCleared.fitScore > 80, "crossing Fable deadline invalidates cached snapshot and clears stale -60 penalty");

  // Already-stale 5h window must NOT trigger infinite re-polling on subsequent cached reads
  const countBeforeCachedRead = fetchCount;
  await advSvc.getSnapshot(false);
  assert.equal(fetchCount, countBeforeCachedRead, "already-stale windows must not trigger re-poll on every cached read");

  // Failed refresh BEFORE a credit expires must NOT cache expired advice after expiry!
  failSource = false;
  await advSvc.addBankedReset({
    pool: "codex",
    kind: "weekly",
    count: 1,
    expiresAt: new Date(Date.now() + 120).toISOString(),
  });
  failSource = true;
  // Fail refresh at +20ms (while credit is still live)
  const snapFailBeforeExp = await advSvc.getSnapshot(true);
  assert.ok(snapFailBeforeExp.error);
  // Wait past +120ms expiry -> unforced getSnapshot(false) must NOT return cached expired pop_now!
  await new Promise((r) => setTimeout(r, 140));
  const snapAfterExp = await advSvc.getSnapshot(false);
  assert.equal(snapAfterExp.pools.find((p) => p.pool === "codex")?.bankedResets?.length ?? 0, 0, "pre-expiry refresh failure must not return expired credit after expiry");
  assert.equal(snapAfterExp.pools.find((p) => p.pool === "codex")?.resetAdvice, null);

  // subscribe() after account switch must NOT deliver Account A's snapshot to Account B
  failSource = false;
  process.env.CODEX_HOME = codexHomeA;
  await advSvc.getSnapshot(true);
  process.env.CODEX_HOME = codexHomeB;
  const subDelivered: number[] = [];
  const unsub = advSvc.subscribe((s) => {
    subDelivered.push(s.pools.find((p) => p.pool === "codex")?.bankedResets?.length ?? 0);
  });
  await new Promise((r) => setTimeout(r, 40));
  unsub();
  assert.ok(subDelivered.every((n) => n === 0), "subscribe() after account switch must never deliver Account A credits");

  // Crossed Fable deadline + refresh failure recomputes pool advice (hold) AND drops stale -60 penalty cleanly!
  fableResetAt = new Date(Date.now() + 80).toISOString();
  await advSvc.addBankedReset({
    pool: "claude",
    kind: "fable",
    count: 1,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const snapFreshFable = await advSvc.getSnapshot(true);
  assert.ok(
    (snapFreshFable.recommendations.frontier.find((m) => m.modelId.includes("fable"))?.fitScore ?? 100) < 50
  );
  await new Promise((r) => setTimeout(r, 120));
  failSource = true;
  const snapFableFail = await advSvc.getSnapshot(false);
  assert.equal(
    snapFableFail.pools.find((p) => p.pool === "claude")?.resetAdvice?.action,
    "hold",
    "crossed Fable deadline on failed refresh must recompute pool advice to hold (stale)"
  );
  assert.ok(
    (snapFableFail.recommendations.frontier.find((m) => m.modelId.includes("fable"))?.fitScore ?? 0) > 80,
    "crossed Fable deadline on failed refresh must clear stale -60 fitScore penalty"
  );

  // Expired weekly burn_before_expiry credit + failed refresh must ALSO drop HAMMER mode, reason, and +34 bonus!
  failSource = false;
  let codexUsedForBurn = 50;
  const burnFallbackSource: QuotaSource = {
    name: "burn-fallback-test",
    displayName: "burn-fallback-test",
    async fetch() {
      if (failSource) throw new Error("offline");
      return [
        {
          sourceId: "codex",
          report: {
            status: "available",
            planLabel: "Plus",
            windows: [
              { id: "weekly", label: "Weekly", usedPct: codexUsedForBurn, resetsAt: new Date(Date.now() + 84 * 3_600_000).toISOString(), durationSeconds: 604_800 },
              { id: "five_hour", label: "5h", usedPct: 10, resetsAt: new Date(Date.now() + 4 * 3_600_000).toISOString(), durationSeconds: 18_000 },
            ],
          },
        },
      ];
    },
  };
  const burnSvc = new QuotaAdvisorService({
    readSettings: async () => ({ aaApiKey: "", recalibrateOnSync: false }),
    quotaSource: burnFallbackSource,
    bundledCatalog: bundled,
    dataDir: fs.mkdtempSync(path.join(tmpDir, "burn-fb-")),
    disableBankedResetApi: true,
  });
  await burnSvc.addBankedReset({
    pool: "codex",
    kind: "weekly",
    count: 1,
    expiresAt: new Date(Date.now() + 90).toISOString(),
  });
  const snapHammer = await burnSvc.getSnapshot(false);
  assert.equal(snapHammer.pools.find((p) => p.pool === "codex")?.mode, "HAMMER");
  await new Promise((r) => setTimeout(r, 130));
  failSource = true;
  const snapBurnFallback = await burnSvc.getSnapshot(false);
  const codexFb = snapBurnFallback.pools.find((p) => p.pool === "codex")!;
  assert.equal(codexFb.mode, "BALANCED", "expired burn credit on failed refresh must drop HAMMER mode");
  assert.equal(codexFb.resetAdvice, null);
  assert.ok(!codexFb.reason.includes("Burn"), "expired burn credit must not remain in pool reason");
  const codexRecFb = snapBurnFallback.recommendations.hard.find((m) => m.pool === "codex")!;
  assert.ok(codexRecFb.urgencyBonus < 10, "expired burn credit must not retain +34 urgency bonus");

  // consumeBankedReset during a quota-source outage must immediately return 0 credits and null advice
  failSource = false;
  codexUsedForBurn = 100;
  const snapManualAdded = await burnSvc.addBankedReset({
    pool: "codex",
    kind: "weekly",
    count: 1,
    expiresAt: null,
  });
  const addedManualId = snapManualAdded.pools.find((p) => p.pool === "codex")!.bankedResets![0]!.id;
  assert.equal(snapManualAdded.pools.find((p) => p.pool === "codex")?.resetAdvice?.action, "pop_now");
  failSource = true;
  const snapConsumedOffline = await burnSvc.consumeBankedReset(addedManualId, 1);
  assert.equal(
    snapConsumedOffline.pools.find((p) => p.pool === "codex")?.bankedResets?.length ?? 0,
    0,
    "consumeBankedReset during quota outage must return 0 credits immediately"
  );
  assert.equal(
    snapConsumedOffline.pools.find((p) => p.pool === "codex")?.resetAdvice,
    null,
    "consumeBankedReset during quota outage must clear pop_now immediately"
  );

  // Gated fallback inventory read: (a) credit expires during await -> pruned; (b) account switches during await -> no A data delivered to B
  failSource = false;
  process.env.CODEX_HOME = codexHomeA;
  let releaseDelayedFallback!: () => void;
  let delayFallbackFetch = false;
  let fallbackExpIso = new Date(Date.now() + 9 * 3_600_000).toISOString();
  globalThis.fetch = (async (_url, init) => {
    const authHdr = (init?.headers as Record<string, string> | undefined)?.authorization ?? "";
    if (delayFallbackFetch) {
      await new Promise<void>((r) => {
        releaseDelayedFallback = r;
      });
    }
    if (authHdr.includes("tok-a")) {
      return new Response(
        JSON.stringify({
          credits: [{ id: "ca-delay", status: "available", reset_type: "weekly", expires_at: fallbackExpIso }],
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ credits: [] }), { status: 200 });
  }) as typeof fetch;

  const gatedSvc = new QuotaAdvisorService({
    readSettings: async () => ({ aaApiKey: "", recalibrateOnSync: false }),
    quotaSource: burnFallbackSource,
    bundledCatalog: bundled,
    dataDir: fs.mkdtempSync(path.join(tmpDir, "gated-fb-")),
  });
  fallbackExpIso = new Date(Date.now() + 90).toISOString();
  await gatedSvc.getSnapshot(true);

  // Wait past expiry while a fallback inventory read is delayed -> must NOT return expired pop_now!
  failSource = true;
  await new Promise((r) => setTimeout(r, 120));
  const snapExpiredDuringFallback = await gatedSvc.getSnapshot(true);
  assert.equal(
    snapExpiredDuringFallback.pools.find((p) => p.pool === "codex")?.bankedResets?.length ?? 0,
    0,
    "fallback must prune credit expired before completion clock"
  );
  assert.equal(snapExpiredDuringFallback.pools.find((p) => p.pool === "codex")?.resetAdvice, null);

  // Switch A -> B while fallback inventory read is genuinely gated (cache TTL elapsed) -> caller & subscriber must NOT receive A's credit!
  failSource = false;
  fallbackExpIso = new Date(Date.now() + 9 * 3_600_000).toISOString();
  await gatedSvc.getSnapshot(true);

  const origDateNow = Date.now;
  const baseNow = origDateNow();
  try {
    // Advance clock 6m past the 5m API cache TTL so catch-block getByPool(false) must await the gated fetch
    Date.now = () => baseNow + 6 * 60_000;
    failSource = true;
    delayFallbackFetch = true;
    const subPlans: Array<string | null> = [];
    const unsubGated = gatedSvc.subscribe((s) => {
      subPlans.push(s.pools.find((p) => p.pool === "codex")?.planLabel ?? null);
    });
    const pendingFallback = gatedSvc.getSnapshot(true);
    await new Promise((r) => setTimeout(r, 15));
    process.env.CODEX_HOME = codexHomeB;
    delayFallbackFetch = false;
    if (releaseDelayedFallback) releaseDelayedFallback();
    const resAfterSwitch = await pendingFallback;
    unsubGated();
    assert.equal(
      resAfterSwitch.pools.find((p) => p.pool === "codex")?.bankedResets?.length ?? 0,
      0,
      "account switch during fallback inventory read must not return Account A's credit"
    );
    assert.ok(
      subPlans.every((p) => p === null),
      "subscriber must not receive Account A's plan while Account B is active"
    );
  } finally {
    Date.now = origDateNow;
  }
} finally {
  globalThis.fetch = origFetch;
  if (origCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = origCodexHome;
  if (origClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = origClaudeDir;
}

console.log("ALL BANKED RESET CHECKS PASSED (A–L)");
