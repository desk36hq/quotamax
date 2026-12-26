import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AutoResumeManager,
  detectQuotaLimitError,
  extractModelFromError,
  formatResumeCronUtc,
  matchPoolsForAgent,
  parseResetTimeFromError,
} from "../server/autoResumeCore";
import type { PoolStatus, QuotaAdvisorSnapshot } from "../shared/types";

function makePool(overrides: Partial<PoolStatus>): PoolStatus {
  return {
    pool: "glm",
    label: "Z.ai GLM",
    planLabel: "Max",
    paseoProvider: "pi",
    tracked: true,
    mode: "THROTTLED_5H",
    urgencyBonus: 0,
    shortCaution: true,
    reason: "5h exhausted",
    weekly: null,
    short: {
      id: "5h",
      label: "5h",
      usedPct: 100,
      remainingPct: 0,
      resetsAt: null,
      remainingHours: 0,
      windowHours: 5,
      pace: null,
      requiredPctPerHr: null,
    },
    burn: {
      sampleCount: 0,
      windowMinutes: 30,
      shortRatePctPerMin: null,
      weeklyRatePctPerMin: null,
      etaLabel: "",
      etaSeverity: "idle",
      etaMinutes: null,
      etaWindow: null,
    },
    ...overrides,
  };
}

function makeSnapshot(pools: PoolStatus[]): QuotaAdvisorSnapshot {
  return {
    generatedAt: new Date().toISOString(),
    lastPolledAt: new Date().toISOString(),
    pollIntervalMs: 60_000,
    catalogUpdatedAt: new Date().toISOString(),
    hasAaKey: false,
    error: null,
    pools,
    recommendations: { quick: [], standard: [], hard: [], frontier: [] },
  };
}

async function run() {
  const baseNow = Date.parse("2026-12-26T10:00:00Z");

  // --- A: Error classification & model extraction ---
  {
    const zai = detectQuotaLimitError(
      "429 Usage limit reached for 5 hour. Your limit will reset at 2026-12-26 12:15:00 UTC (stopReason=error, model=zai/glm-5.4)",
      undefined,
      baseNow
    );
    assert.equal(zai.isQuotaLimit, true);
    assert.equal(zai.parsedModelId, "zai/glm-5.4");
    assert.equal(zai.parsedResetsAtMs, Date.parse("2026-12-26T12:15:00Z"));

    const codex = detectQuotaLimitError(
      "You've hit your usage limit. Please try again at Dec 26th, 2026 1:30 PM UTC.",
      undefined,
      baseNow
    );
    assert.equal(codex.isQuotaLimit, true);
    assert.equal(codex.parsedResetsAtMs, Date.parse("2026-12-26T13:30:00Z"));

    const claude = detectQuotaLimitError(
      "You've hit your limit, resets in 1h 30m",
      "rate_limit_error",
      baseNow
    );
    assert.equal(claude.isQuotaLimit, true);
    assert.equal(claude.parsedResetsAtMs, baseNow + 90 * 60_000);

    // Non-quota errors must NOT trigger
    assert.equal(
      detectQuotaLimitError("400 maximum context length exceeded", undefined, baseNow).isQuotaLimit,
      false
    );
    assert.equal(
      detectQuotaLimitError("401 invalid_api_key: unauthorized", undefined, baseNow).isQuotaLimit,
      false
    );
    assert.equal(
      detectQuotaLimitError("ECONNRESET socket hang up", undefined, baseNow).isQuotaLimit,
      false
    );
    assert.equal(extractModelFromError("failed (model=zai/glm-5.4, stopReason=error)"), "zai/glm-5.4");
  }

  // --- B: UTC cron formatter ---
  {
    assert.equal(formatResumeCronUtc("2026-12-26T14:32:00Z", 5), "37 14 * * *");
    assert.equal(formatResumeCronUtc("2026-12-26T23:58:00Z", 5), "3 0 * * *");
    assert.equal(formatResumeCronUtc(null, 5), null);
  }

  // --- C: Multi-pool matching for pi & antigravity ---
  {
    const snap = makeSnapshot([
      makePool({ pool: "glm", paseoProvider: "pi" }),
      makePool({ pool: "alibaba", label: "Alibaba", paseoProvider: "pi" }),
    ]);
    const matched = matchPoolsForAgent(snap, "pi", "zai/glm-5.4");
    assert.equal(matched.length, 1);
    assert.equal(matched[0].pool, "glm");
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qm-autoresume-"));
  try {
    const queuePath = path.join(tmpDir, "auto-resume-queue.json");

    // --- D & E: Queueing, snapshot preference, persistence across restart, wake ---
    {
      let clock = baseNow;
      let shortUsedPct = 100;
      const resetIso = new Date(baseNow + 60 * 60_000).toISOString(); // +1h
      const sent: Array<{ agentId: string; prompt: string }> = [];

      const makeMgr = () =>
        new AutoResumeManager({
          queuePath,
          now: () => clock,
          bufferMs: 2 * 60_000,
          staggerMs: 90_000,
          host: {
            isEnabled: () => true,
            getSnapshot: async () =>
              makeSnapshot([
                makePool({
                  pool: "glm",
                  short: {
                    id: "5h",
                    label: "5h",
                    usedPct: shortUsedPct,
                    remainingPct: 100 - shortUsedPct,
                    resetsAt: resetIso,
                    remainingHours: shortUsedPct >= 95 ? 1 : 5,
                    windowHours: 5,
                    pace: null,
                    requiredPctPerHr: null,
                  },
                }),
              ]),
            inspectAgent: async () => ({ exists: true, archived: false, running: false }),
            sendResumePrompt: async (agentId, prompt) => {
              sent.push({ agentId, prompt });
            },
          },
        });

      const mgr1 = makeMgr();
      mgr1.start();

      // Background agent must be ignored
      const bg = await mgr1.onTurnFailed({
        agentId: "bg-1",
        provider: "pi",
        background: true,
        errorMessage: "429 Usage limit reached for 5 hour (model=zai/glm-5.4)",
      });
      assert.equal(bg, null);

      // Interactive agent queues for reset + 2m
      const entry = await mgr1.onTurnFailed({
        agentId: "agent-1",
        provider: "pi",
        errorMessage: "429 Usage limit reached for 5 hour (model=zai/glm-5.4)",
      });
      assert.ok(entry);
      assert.equal(entry.pool, "glm");
      assert.equal(entry.scheduledForMs, baseNow + 62 * 60_000);

      // Second agent on same pool is staggered by 90s
      const entry2 = await mgr1.onTurnFailed({
        agentId: "agent-2",
        provider: "pi",
        errorMessage: "429 Usage limit reached for 5 hour (model=zai/glm-5.4)",
      });
      assert.ok(entry2);
      assert.equal(entry2.scheduledForMs, entry.scheduledForMs + 90_000);
      mgr1.stop();

      // Simulate daemon/plugin restart: new manager loads persisted queue
      const mgr2 = makeMgr();
      mgr2.start();
      assert.equal(mgr2.listPending().length, 2);

      // Manual turn on agent-2 cancels its pending auto-resume
      assert.equal(mgr2.onTurnStarted("agent-2"), true);
      assert.equal(mgr2.listPending().length, 1);

      // Advance to due time while pool is STILL at 100% -> should reschedule, NOT send
      clock = entry.scheduledForMs;
      await mgr2.processDue();
      assert.equal(sent.length, 0);
      assert.equal(mgr2.listPending().length, 1);
      assert.equal(mgr2.listPending()[0].rechecks, 1);

      // Now pool clears and time advances to rescheduled slot -> wakes agent-1!
      shortUsedPct = 5;
      clock = mgr2.listPending()[0].scheduledForMs;
      await mgr2.processDue();
      assert.equal(sent.length, 1);
      assert.equal(sent[0].agentId, "agent-1");
      assert.match(sent[0].prompt, /Z\.ai GLM 5h quota window has reset/);
      assert.equal(mgr2.listPending().length, 0);
      mgr2.stop();
    }

    // --- F: Archived/running pre-wake guard & consecutive-attempt cap ---
    {
      const q2 = path.join(tmpDir, "queue2.json");
      let clock = baseNow;
      let agentArchived = false;
      const sent: string[] = [];

      const mgr = new AutoResumeManager({
        queuePath: q2,
        now: () => clock,
        maxAttemptsPerAgent: 1,
        host: {
          isEnabled: () => true,
          getSnapshot: async () =>
            makeSnapshot([
              makePool({
                pool: "glm",
                short: {
                  id: "5h",
                  label: "5h",
                  usedPct: 10,
                  remainingPct: 90,
                  resetsAt: new Date(clock + 30 * 60_000).toISOString(),
                  remainingHours: 0.5,
                  windowHours: 5,
                  pace: null,
                  requiredPctPerHr: null,
                },
              }),
            ]),
          inspectAgent: async () => ({ exists: true, archived: agentArchived, running: false }),
          sendResumePrompt: async (id) => {
            sent.push(id);
          },
        },
      });
      mgr.start();

      // Queue & archive before wake -> dropped without sending
      const e1 = await mgr.onTurnFailed({
        agentId: "arch-1",
        provider: "pi",
        errorMessage: "429 Usage limit reached for 5 hour (model=zai/glm-5.4)",
      });
      assert.ok(e1);
      agentArchived = true;
      clock = e1.scheduledForMs;
      await mgr.processDue();
      assert.equal(sent.length, 0);

      // Attempt cap = 1: first wake succeeds, second failure without manual turn is skipped
      agentArchived = false;
      const e2 = await mgr.onTurnFailed({
        agentId: "cap-1",
        provider: "pi",
        errorMessage: "429 Usage limit reached for 5 hour (model=zai/glm-5.4)",
      });
      assert.ok(e2);
      clock = e2.scheduledForMs;
      await mgr.processDue();
      assert.deepEqual(sent, ["cap-1"]);

      const e3 = await mgr.onTurnFailed({
        agentId: "cap-1",
        provider: "pi",
        errorMessage: "429 Usage limit reached for 5 hour (model=zai/glm-5.4)",
      });
      assert.equal(e3, null);

      // Manual turn resets the attempt cap (after grace window)
      clock += 60_000;
      mgr.onTurnStarted("cap-1");
      const e4 = await mgr.onTurnFailed({
        agentId: "cap-1",
        provider: "pi",
        errorMessage: "429 Usage limit reached for 5 hour (model=zai/glm-5.4)",
      });
      assert.ok(e4);
      mgr.stop();
    }

    // --- G: Weekly (>6h) reset is skipped ---
    {
      const q3 = path.join(tmpDir, "queue3.json");
      const mgr = new AutoResumeManager({
        queuePath: q3,
        now: () => baseNow,
        host: {
          isEnabled: () => true,
          getSnapshot: async () => makeSnapshot([]),
          sendResumePrompt: async () => {},
        },
      });
      mgr.start();
      const weekly = await mgr.onTurnFailed({
        agentId: "wk-1",
        provider: "codex",
        errorMessage: "You've hit your usage limit. Try again at Dec 30th, 2026 9:00 AM UTC.",
      });
      assert.equal(weekly, null);
      assert.equal(parseResetTimeFromError("resets in 45m", baseNow), baseNow + 45 * 60_000);
      mgr.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log("ALL AUTO-RESUME CHECKS PASSED (A–G)");
}

void run();
