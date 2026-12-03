/**
 * Paseo-native Agent Tools registered via `agent.open.before` (`defineAgentTool`).
 * Gives every Paseo agent (and subagent) live visibility into:
 *  - its own 5-hour & weekly/monthly quota limits, burn rate, banked resets, and peak multiplier
 *  - all other active pools' limits
 *  - ranked model + thinking recommendations for routing subagents
 *
 * Paseo-only module (uses `zod` and `@getpaseo/plugin/server`); never imported by Orca.
 */

import { type AgentToolDefinition, defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { PoolStatus, QuotaAdvisorSnapshot, TaskTier } from "../shared/types";
import type { QuotaAdvisorService } from "./advisor";
import { stickBreakevenTurns } from "./peakHours";

function fmtDur(hours: number | null | undefined): string | null {
  if (hours == null || !Number.isFinite(hours)) return null;
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 36) return `${hours.toFixed(1)}h`;
  const d = Math.floor(hours / 24);
  const h = Math.round(hours - d * 24);
  return h > 0 ? `${d}d${h}h` : `${d}d`;
}

function fmtWindow(label: string, usedPct: number, remainingHours: number | null | undefined): string {
  const dur = fmtDur(remainingHours);
  return dur ? `${label} ${usedPct}% used (reset ${dur})` : `${label} ${usedPct}% used`;
}

function summarizePoolLine(p: PoolStatus): string {
  const showPlan = p.planLabel && !p.label.toLowerCase().includes(p.planLabel.toLowerCase());
  const parts: string[] = [`${p.label}${showPlan ? ` (${p.planLabel})` : ""}: ${p.mode}`];
  if (p.weekly) {
    const lbl = p.weekly.id === "monthly" || p.weekly.windowHours >= 600 ? "mo" : "wk";
    parts.push(fmtWindow(lbl, p.weekly.usedPct, p.weekly.remainingHours));
  }
  if (p.short) {
    parts.push(fmtWindow("5h", p.short.usedPct, p.short.remainingHours));
  }
  if (p.peak) {
    parts.push(p.peak.badgeLabel);
  }
  if (p.resetAdvice && (p.resetAdvice.action !== "hold" || p.resetAdvice.severity !== "info")) {
    parts.push(`RESET: ${p.resetAdvice.headline}`);
  } else if (p.bankedResets && p.bankedResets.length > 0) {
    const total = p.bankedResets.reduce((s, r) => s + r.count, 0);
    parts.push(`${total} banked ${total === 1 ? "reset" : "resets"}`);
  }
  return parts.join(" | ");
}

function matchPoolsForAgent(
  snapshot: QuotaAdvisorSnapshot,
  provider: string,
  modelId: string | null
): PoolStatus[] {
  const tracked = snapshot.pools.filter((p) => p.tracked);
  const direct = tracked.filter((p) => p.paseoProvider === provider);
  if (direct.length <= 1 || !modelId) return direct;

  // Narrow multi-pool providers (e.g. antigravity:gemini vs antigravity:3p, or pi -> glm/alibaba/minimax)
  const lower = modelId.toLowerCase();
  if (provider === "antigravity") {
    const isGemini = lower.includes("gemini");
    const hit = direct.find((p) => p.pool === (isGemini ? "antigravity:gemini" : "antigravity:3p"));
    if (hit) return [hit];
  }
  if (provider === "pi") {
    if (lower.includes("glm") || lower.includes("zai")) {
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

export function createQuotaMaxAgentTools(service: QuotaAdvisorService): AgentToolDefinition[] {
  const myQuotaTool = defineAgentTool({
    name: "quotamax_my_quota",
    title: "My Quota Limits",
    description:
      "Check your own 5h/weekly quota limits, burn mode, banked resets, and peak status.",
    input: z.object({
      refresh: z.boolean().optional().describe("Bypass 20s cache."),
      cachedTokens: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Warm cached prompt tokens for peak stick-vs-switch breakeven."),
    }),
    async execute(input, context) {
      const snapshot = await service.getSnapshot(Boolean(input.refresh));
      let modelId: string | null = null;
      const meta = context.agent.metadata;
      if (meta && typeof meta.model === "string") {
        modelId = meta.model;
      }

      const matching = matchPoolsForAgent(snapshot, context.agent.provider, modelId);
      const lines: string[] = [];
      if (matching.length === 0) {
        lines.push(
          `No tracked quota pool matched provider "${context.agent.provider}". Active pools: ${
            snapshot.pools
              .filter((p) => p.tracked)
              .map((p) => p.label)
              .join(", ") || "none"
          }.`
        );
      } else {
        for (const p of matching) {
          lines.push(summarizePoolLine(p));
          if (p.peak && p.peak.multiplier > 1 && input.cachedTokens != null) {
            const turns = stickBreakevenTurns(input.cachedTokens, p.peak.multiplier);
            lines.push(
              `Cache breakeven (${input.cachedTokens.toLocaleString("en-US")} cached tokens at ${p.peak.multiplier}x peak): switching to an off-peak model takes ~${turns} turns to break even — ${
                turns >= 5 ? "stick to finish current task, switch for new tasks." : "safe to switch to an off-peak pool."
              }`
            );
          } else if (p.peak && p.peak.status !== "off_peak") {
            lines.push(`Peak guidance: ${p.peak.guidance}`);
          }
        }
      }

      return {
        text: lines.join("\n"),
        structuredContent: {
          agentProvider: context.agent.provider,
          agentModel: modelId,
          generatedAt: snapshot.generatedAt,
          pools: matching.map((p) => ({
            pool: p.pool,
            label: p.label,
            planLabel: p.planLabel,
            mode: p.mode,
            reason: p.reason,
            weekly: p.weekly,
            short: p.short,
            burn: p.burn,
            bankedResets: p.bankedResets ?? [],
            resetAdvice: p.resetAdvice ?? null,
            peak: p.peak ?? null,
          })),
        },
      };
    },
  });

  const recommendTool = defineAgentTool({
    name: "quotamax_recommend",
    title: "Recommend Best Model",
    description:
      "Get QuotaMax's ranked model + thinking recommendations across subscriptions for a task tier.",
    input: z.object({
      task: z
        .enum(["quick", "standard", "hard", "frontier"])
        .optional()
        .describe("Difficulty tier (default: standard)."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(15)
        .optional()
        .describe("Max models to return (default: 5)."),
      refresh: z.boolean().optional().describe("Bypass 20s cache."),
    }),
    async execute(input) {
      const task: TaskTier = input.task ?? "standard";
      const limit = input.limit ?? 5;
      const snapshot = await service.getSnapshot(Boolean(input.refresh));
      const recs = (snapshot.recommendations[task] ?? []).slice(0, limit);
      const lines = [
        `Top ${recs.length} for ${task}:`,
        ...recs.map(
          (r, i) =>
            `${i + 1}. ${r.paseoTarget}${r.recommendedThinking ? ` (${r.recommendedThinking})` : ""} | ${r.poolLabel} [${r.poolMode}] | score ${r.totalScore.toFixed(1)} (IQ ${r.intelligence}, Eff ${r.efficiency})`
        ),
      ];
      return {
        text: lines.join("\n"),
        structuredContent: {
          task,
          generatedAt: snapshot.generatedAt,
          recommendations: recs,
        },
      };
    },
  });

  const allQuotasTool = defineAgentTool({
    name: "quotamax_all_quotas",
    title: "All Pool Quotas",
    description:
      "Check 5h/weekly quota limits, burn modes, banked resets, and peak status across all tracked pools.",
    input: z.object({
      refresh: z.boolean().optional().describe("Bypass 20s cache."),
      includeUntracked: z.boolean().optional().describe("Include untracked pools."),
    }),
    async execute(input) {
      const snapshot = await service.getSnapshot(Boolean(input.refresh));
      const tracked = snapshot.pools.filter((p) => p.tracked);
      const untracked = snapshot.pools.filter((p) => !p.tracked);
      const lines = tracked.map(summarizePoolLine);
      if (input.includeUntracked && untracked.length > 0) {
        lines.push(`Untracked: ${untracked.map((p) => p.label).join(", ")}`);
      }
      return {
        text: lines.join("\n") || "No tracked quota pools available.",
        structuredContent: {
          generatedAt: snapshot.generatedAt,
          trackedPools: tracked,
          ...(input.includeUntracked ? { untrackedPools: untracked.map((p) => ({ pool: p.pool, label: p.label, reason: p.reason })) } : {}),
        },
      };
    },
  });

  return [myQuotaTool, recommendTool, allQuotasTool];
}
