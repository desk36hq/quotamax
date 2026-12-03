import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { QuotaAdvisorService } from "../server/advisor";
import bundled from "../server/default-models.json";
import { evaluatePeakSchedule, stickBreakevenTurns } from "../server/peakHours";
import type { QuotaSource } from "../server/quotaSource";
import type { PeakSchedule } from "../shared/types";

const glmSchedule: PeakSchedule = {
  peakMultiplier: 2.0,
  windowLabel: "Mon–Fri 14:00–18:00 UTC+8",
  windows: [{ days: [1, 2, 3, 4, 5], startUtc: "06:00", endUtc: "10:00" }],
};

// A) Weekday during peak (Mon 2026-11-30 07:30 UTC -> 2h 30m left)
const monPeak = evaluatePeakSchedule(glmSchedule, Date.UTC(2026, 10, 30, 7, 30, 0))!;
assert.equal(monPeak.status, "peak");
assert.equal(monPeak.multiplier, 2.0);
assert.equal(monPeak.minutesToTransition, 150);
assert.match(monPeak.badgeLabel, /PEAK 2x/);

// B) Weekday 20m before peak ends (Mon 09:40 UTC -> off_peak_soon)
const monEnding = evaluatePeakSchedule(glmSchedule, Date.UTC(2026, 10, 30, 9, 40, 0))!;
assert.equal(monEnding.status, "off_peak_soon");
assert.equal(monEnding.multiplier, 2.0);
assert.equal(monEnding.minutesToTransition, 20);
assert.match(monEnding.badgeLabel, /OFF-PEAK IN 20m/);

// C) Weekday 15m before peak starts (Mon 05:45 UTC -> peak_soon)
const monSoon = evaluatePeakSchedule(glmSchedule, Date.UTC(2026, 10, 30, 5, 45, 0))!;
assert.equal(monSoon.status, "peak_soon");
assert.equal(monSoon.multiplier, 1.0);
assert.equal(monSoon.minutesToTransition, 15);
assert.match(monSoon.badgeLabel, /PEAK 2x IN 15m/);

// D) Weekend off-peak (Sat 2026-11-28 08:00 UTC -> off_peak, next peak is Mon 06:00 UTC = 46h)
const satOff = evaluatePeakSchedule(glmSchedule, Date.UTC(2026, 10, 28, 8, 0, 0))!;
assert.equal(satOff.status, "off_peak");
assert.equal(satOff.multiplier, 1.0);
assert.equal(satOff.nextTransitionAt, "2026-11-30T06:00:00.000Z");
assert.match(satOff.badgeLabel, /OFF-PEAK/);

// E) Cache-aware switching breakeven math
assert.equal(stickBreakevenTurns(0, 2.0), 1, "fresh task switches immediately");
const turns50k = stickBreakevenTurns(50_000, 2.0);
assert.ok(turns50k >= 5 && turns50k <= 6, `50k cached context breakeven ~5.5 turns (got ${turns50k})`);
const turns150k = stickBreakevenTurns(150_000, 2.0);
assert.ok(turns150k >= 7.5 && turns150k <= 8.5, `150k cached context breakeven ~7.8 turns (got ${turns150k})`);

// F) End-to-end advisor integration: GLM peak state populates and penalizes fresh tasks during peak
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-peak-"));
process.on("exit", () => fs.rmSync(tmpDir, { recursive: true, force: true }));

const source: QuotaSource = {
  name: "peak-test",
  displayName: "peak-test",
  async fetch() {
    return [
      {
        sourceId: "glm",
        report: {
          status: "available",
          planLabel: "Max",
          windows: [
            { id: "weekly", label: "Weekly", usedPct: 30, resetsAt: new Date(Date.now() + 100 * 3_600_000).toISOString(), durationSeconds: 604_800 },
            { id: "five_hour", label: "5h", usedPct: 10, resetsAt: new Date(Date.now() + 4 * 3_600_000).toISOString(), durationSeconds: 18_000 },
          ],
        },
      },
    ];
  },
};

const origNow = Date.now;
try {
  // Peak: Mon 07:30 UTC
  Date.now = () => Date.UTC(2026, 10, 30, 7, 30, 0);
  const svcPeak = new QuotaAdvisorService({
    readSettings: async () => ({ aaApiKey: "", recalibrateOnSync: false }),
    quotaSource: source,
    bundledCatalog: bundled,
    dataDir: tmpDir,
    disableBankedResetApi: true,
  });
  const snapPeak = await svcPeak.getSnapshot(true);
  const glmPeakPool = snapPeak.pools.find((p) => p.pool === "glm")!;
  assert.equal(glmPeakPool.peak?.status, "peak");
  const glmRecPeak = snapPeak.recommendations.standard.find((m) => m.pool === "glm")!;

  // Off-peak: Mon 12:00 UTC
  Date.now = () => Date.UTC(2026, 10, 30, 12, 0, 0);
  const snapOff = await svcPeak.getSnapshot(true);
  const glmOffPool = snapOff.pools.find((p) => p.pool === "glm")!;
  assert.equal(glmOffPool.peak?.status, "off_peak");
  const glmRecOff = snapOff.recommendations.standard.find((m) => m.pool === "glm")!;

  assert.ok(
    glmRecOff.fitScore > glmRecPeak.fitScore,
    `GLM fresh-task fitScore should be higher off-peak (${glmRecOff.fitScore}) than during peak (${glmRecPeak.fitScore})`
  );
  assert.match(glmRecPeak.notes, /peak/i);
} finally {
  Date.now = origNow;
}

console.log("ALL PEAK HOURS CHECKS PASSED (A–F)");
