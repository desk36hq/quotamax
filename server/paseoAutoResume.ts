/**
 * Paseo-specific adapter for QuotaMax auto-resume.
 *
 * Paseo-only module (imports `@getpaseo/plugin/server` & `@getpaseo/client`); never imported by Orca.
 * Wires Paseo lifecycle hooks (`agent.turn.after`, `agent.turn.before`, `agent.archive.after`)
 * into the host-agnostic `AutoResumeManager` and provides an `appendSystemPrompt` snippet for
 * `agent.open.before`.
 */

import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import path from "node:path";
import type { QuotaAdvisorService } from "./advisor";
import {
  AutoResumeManager,
  type AgentRuntimeState,
  type PendingAutoResume,
} from "./autoResumeCore";
import { nodeExec, type ExecFn } from "./exec";

export const AUTO_RESUME_SYSTEM_PROMPT = [
  "QuotaMax 5h-limit policy:",
  "- Before starting a long-running task, call `quotamax_my_quota` if you haven't checked recently.",
  "- If your 5h window is nearly exhausted and you won't finish in time, stop cleanly at a checkpoint and arm a one-shot `create_heartbeat` (with `maxRuns: 1`, `expiresIn: \"6h\"`, `timezone: \"UTC\"`, using the UTC resume cron shown by `quotamax_my_quota`) to resume after reset.",
  "- If a turn fails mid-task on a 5h limit before you can arm a heartbeat, QuotaMax will automatically resume this session after the window resets.",
].join("\n");

export interface PaseoAutoResumeOptions {
  server: PluginServerContext;
  service: QuotaAdvisorService;
  dataDir: string;
  isEnabled: () => Promise<boolean>;
  exec?: ExecFn;
}

export interface PaseoAutoResumeHandle {
  manager: AutoResumeManager;
  stop: () => void;
  listPending: () => PendingAutoResume[];
}

interface SessionOpenCapabilitiesLike {
  appendSystemPrompt?: boolean;
}

/** Check whether `agent.open.before` request supports `appendSystemPrompt`. */
export function supportsAppendSystemPrompt(request: {
  purpose: string;
  background?: boolean;
  capabilities?: SessionOpenCapabilitiesLike;
}): boolean {
  if (request.purpose !== "interactive") return false;
  if (request.background) return false;
  if (request.capabilities && request.capabilities.appendSystemPrompt === false) return false;
  return true;
}

export function createPaseoAutoResume(options: PaseoAutoResumeOptions): PaseoAutoResumeHandle {
  const { server, service, dataDir, isEnabled } = options;
  const exec = options.exec ?? nodeExec;
  let cachedPaseo: PaseoApi | null = null;

  const inspectAgent = async (agentId: string): Promise<AgentRuntimeState | null> => {
    if (!cachedPaseo) return null;
    try {
      const res = await cachedPaseo.agents.ref(agentId).refresh();
      if (!res?.agent) {
        return { exists: false, archived: false, running: false };
      }
      return {
        exists: true,
        archived: Boolean(res.agent.archivedAt),
        running: res.agent.status === "running",
        provider: res.agent.provider,
        modelId: res.agent.model,
      };
    } catch {
      return null;
    }
  };

  const sendResumePrompt = async (agentId: string, prompt: string): Promise<void> => {
    if (cachedPaseo) {
      await cachedPaseo.agents.ref(agentId).send(prompt, { activeTurnBehavior: "queue" });
      return;
    }
    // Cold-start fallback after daemon/plugin restart before any hook has supplied `PaseoApi`.
    await exec(
      "paseo",
      ["agent", "send", agentId, "--prompt", prompt, "--no-wait", "--behavior", "queue"],
      { timeout: 30_000 }
    );
  };

  const manager = new AutoResumeManager({
    queuePath: path.join(dataDir, "auto-resume-queue.json"),
    host: {
      isEnabled,
      getSnapshot: (refresh) => service.getSnapshot(refresh),
      inspectAgent,
      sendResumePrompt,
      notify: (title, body, agentId) => {
        try {
          void server.notifications?.send?.({
            title,
            body,
            key: `auto-resume:${agentId}`,
            open: { type: "agent", agentId },
          });
        } catch {
          // Notifications are optional across Paseo versions.
        }
      },
    },
  });

  manager.start();

  const stopTurnAfter = server.addHook("agent.turn.after", async (payload, ctx) => {
    cachedPaseo = ctx.paseo;
    if (payload.outcome.kind !== "failed") return;

    let modelId: string | null = null;
    const meta = payload.agent.metadata;
    if (meta && typeof meta.model === "string") {
      modelId = meta.model;
    }
    if (!modelId) {
      try {
        const res = await ctx.paseo.agents.ref(payload.agent.id).refresh();
        if (res?.agent?.model) {
          modelId = res.agent.model;
        }
      } catch {
        // Error text fallback inside `onTurnFailed` still handles pi's `model=...`.
      }
    }

    await manager.onTurnFailed({
      agentId: payload.agent.id,
      provider: payload.agent.provider,
      modelId,
      background: payload.agent.background,
      errorMessage: payload.outcome.error.message,
      errorCode: payload.outcome.error.code,
    });
  });

  const stopTurnBefore = server.addHook("agent.turn.before", async (payload, ctx) => {
    cachedPaseo = ctx.paseo;
    manager.onTurnStarted(payload.agent.id);
  });

  const stopArchiveAfter = server.addHook("agent.archive.after", async (payload, ctx) => {
    cachedPaseo = ctx.paseo;
    manager.onAgentArchived(payload.agent.id);
  });

  return {
    manager,
    listPending: () => manager.listPending(),
    stop: () => {
      stopTurnAfter();
      stopTurnBefore();
      stopArchiveAfter();
      manager.stop();
    },
  };
}
