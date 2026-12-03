---
name: quotamax-pro
description: >-
  Opt-in power-user skill for proactive QuotaMax orchestration. Use when
  routing subagents, fanning out parallel work across subscriptions, managing
  peak-hour cache breakeven, or maximizing expiring weekly/banked quota via
  quotamax_my_quota, quotamax_recommend, and quotamax_all_quotas.
---

# QuotaMax Pro (Proactive Orchestration)

Use QuotaMax's Paseo MCP tools (`quotamax_my_quota`, `quotamax_recommend`, `quotamax_all_quotas`) proactively to get maximum intelligence per subscription dollar and avoid hitting 5-hour walls mid-run.

## Terminology

- **`HAMMER`** — Expiring surplus: route aggressively here and upgrade to flagship models / higher thinking (`high` / `xhigh` / `max`).
- **`PUSH`** — Healthy surplus ahead of pace: prefer over `BALANCED` / `CONSERVE`.
- **`BALANCED`** — On pace: match tier to task complexity.
- **`CONSERVE`** — Ahead of burn pace: prefer efficient models; reserve for tasks that truly need it.
- **`THROTTLED_5H`** — 5-hour session cap nearly hit: stop routing new work here until the 5h window clears.
- **`EXHAUSTED`** — Weekly/monthly limit reached.
- **`PEAK 2x` / `OFF-PEAK`** — Time-of-day quota multiplier.
- **`RESET: ...`** — Expiring or ready-to-pop banked reset credit.

## Pro Playbook

### 1. Route every subagent by task tier
Before calling `create_agent`, classify the delegated task (`quick`, `standard`, `hard`, `frontier`) and call `quotamax_recommend(task=...)`:
- Use the top candidate's `paseoTarget` as `provider` (e.g. `codex/gpt-6.2-astra`) and `recommendedThinking` as `settings.thinkingOptionId` (omit if `null`).
- If delegating to a different provider than your own, call `inspect_provider` first to pick a valid `modeId`.
- Never pick a `THROTTLED_5H` or `EXHAUSTED` pool.
- If a model fails at launch due to plan/credit restrictions (e.g. a premium model not included in the subscription), treat it as model-level — skip that model and pick the next ranked candidate.

### 2. Fan out parallel work across pools
When spawning multiple independent subagents (reviews, parallel modules, test fixes), call `quotamax_all_quotas` or `quotamax_recommend(limit=8)` and spread workers across distinct `HAMMER` / `PUSH` pools rather than stacking all workers onto a single 5-hour window.

### 3. Peak-hour cache breakeven (stick vs. switch)
If your current pool enters a `PEAK` window mid-task:
- Call `quotamax_my_quota(cachedTokens=<approx_context_tokens>)`.
- **Stick** to finish the current task if the returned breakeven is ≥ 5 turns (rebuilding a warm prompt cache elsewhere costs more than paying the peak multiplier for a few remaining turns).
- **Switch** to an off-peak pool for any brand-new tasks or subagents.
- Exception: if the pool is in `HAMMER` (surplus about to expire), ignore the peak penalty and burn it.

### 4. Proactive quota hygiene
- When calling `quotamax_my_quota` or `quotamax_all_quotas`, briefly flag to the user if:
  - Their active pool's 5h window is ≥ 90% (`THROTTLED_5H` imminent), or
  - Any pool has a `RESET:` alert for an expiring banked reset credit.
- Keep `refresh: false` (default 20s cache) during normal orchestration; only pass `refresh: true` after a heavy burst or when the user asks for a live check.
- Don't call `quotamax_my_quota` and `quotamax_all_quotas` together — `quotamax_all_quotas` already includes your own pool (only use `quotamax_my_quota` when checking yourself alone or computing `cachedTokens` peak breakeven).
