// Paseo only: quota windows from Paseo's usage tracker (`paseo usage --json`).
import { execCommand } from "@getpaseo/plugin/server";
import { discoverAntigravity, fetchAntigravityUsage } from "./antigravityUsage";
import type { QuotaSource, UsageReportEntry } from "./quotaSource";

export function createPaseoQuotaSource(): QuotaSource {
  const runPaseoUsage = async (refresh: boolean, signal: AbortSignal): Promise<UsageReportEntry[]> => {
    const cmdArgs = ["usage", "--json"];
    if (refresh) cmdArgs.push("--refresh");
    const { stdout } = await execCommand("paseo", cmdArgs, {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      timeout: refresh ? 25_000 : 20_000,
      signal,
    });
    return JSON.parse(stdout) as UsageReportEntry[];
  };

  return {
    name: "paseo usage",
    displayName: "Paseo usage",
    async fetch(refresh, signal) {
      let entries = await runPaseoUsage(refresh, signal);

      // Paseo 0.19+ marks some built-in usage sources (notably `antigravity`) as
      // `refresh: "manual"`, so after a daemon restart `paseo usage --json`
      // returns `{ status: "not_fetched" }` until `--refresh` is run once.
      // Hydrate manual sources automatically so they don't vanish after restarts.
      if (!refresh && !signal.aborted && entries.some((entry) => entry.report?.status === "not_fetched")) {
        try {
          entries = await runPaseoUsage(true, signal);
        } catch {
          // Best-effort hydration; fall back to the initial entries below.
        }
      }

      // On older Paseo releases (0.17–0.18) where `paseo usage --json` doesn't
      // include an `antigravity` source — or if a manual `antigravity` entry is
      // still `not_fetched` — fall back to querying `agy -p /usage` directly.
      const agyIdx = entries.findIndex((entry) => entry.sourceId === "antigravity");
      const needsAgyFallback =
        agyIdx === -1 || entries[agyIdx]?.report?.status === "not_fetched";

      if (needsAgyFallback) {
        try {
          const accounts = await discoverAntigravity();
          if (accounts.length > 0 && !signal.aborted) {
            const report = await fetchAntigravityUsage(
              { account: "default" },
              { forceRefresh: refresh, signal }
            );
            const fallbackEntry: UsageReportEntry = {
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
            };
            if (agyIdx === -1) {
              entries.push(fallbackEntry);
            } else {
              entries[agyIdx] = fallbackEntry;
            }
          }
        } catch {
          // Best-effort fallback; never fail the primary `paseo usage` poll.
        }
      }

      return entries;
    },
  };
}
