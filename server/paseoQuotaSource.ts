// Paseo only: quota windows from Paseo's usage tracker (`paseo usage --json`).
import { execCommand } from "@getpaseo/plugin/server";
import { discoverAntigravity, fetchAntigravityUsage } from "./antigravityUsage";
import type { QuotaSource, UsageReportEntry } from "./quotaSource";

export function createPaseoQuotaSource(): QuotaSource {
  return {
    name: "paseo usage",
    displayName: "Paseo usage",
    async fetch(refresh, signal) {
      const cmdArgs = ["usage", "--json"];
      if (refresh) cmdArgs.push("--refresh");
      const { stdout } = await execCommand("paseo", cmdArgs, {
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
        timeout: 20_000,
        signal,
      });
      const entries = JSON.parse(stdout) as UsageReportEntry[];

      // Paseo 0.19+ ships a built-in `antigravity` usage source. On older Paseo
      // releases where `paseo usage --json` doesn't include one, fall back to
      // querying the official `agy -p /usage` CLI directly.
      if (!entries.some((entry) => entry.sourceId === "antigravity")) {
        try {
          const accounts = await discoverAntigravity();
          if (accounts.length > 0 && !signal.aborted) {
            const report = await fetchAntigravityUsage(
              { account: "default" },
              { forceRefresh: refresh, signal }
            );
            entries.push({
              sourceId: "antigravity",
              report:
                report.status === "available"
                  ? {
                      status: report.status,
                      planLabel: report.planLabel,
                      windows: report.windows.map((w) => ({
                        id: w.id,
                        label: w.label,
                        usedPct: w.usedPct ?? undefined,
                        remainingPct: w.remainingPct ?? undefined,
                        resetsAt: w.resetsAt ?? undefined,
                        durationSeconds: w.durationSeconds,
                      })),
                    }
                  : {
                      status: report.status,
                      message:
                        report.status === "unavailable"
                          ? "detail" in report.problem
                            ? report.problem.detail
                            : report.problem.kind
                          : report.error,
                    },
            });
          }
        } catch {
          // Best-effort fallback; never fail the primary `paseo usage` poll.
        }
      }

      return entries;
    },
  };
}
