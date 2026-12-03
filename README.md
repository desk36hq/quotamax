<div align="center">

# QuotaMax

**Maximize your AI coding subscriptions before they reset.**

Live quota pacing, banked-reset strategy, peak/off-peak awareness, intelligent model + thinking recommendations with Apply, and API-equivalent cost estimates across **Claude**, **Codex**, **Antigravity**, **GLM**, **Alibaba**, **Kimi**, **MiniMax**, **Grok + Cursor**, **OpenCode Go**, **Muse** and **Copilot** — built for [Paseo](https://paseo.sh) and [Orca](https://www.onorca.dev).

[![License: MIT](https://img.shields.io/badge/License-MIT-34d399.svg?style=flat-square)](LICENSE)
[![Paseo](https://img.shields.io/badge/Paseo-%3E%3D0.17.3-3b82f6.svg?style=flat-square)](https://paseo.sh)
[![Orca](https://img.shields.io/badge/Orca-%3E%3D1.4.248-8b5cf6.svg?style=flat-square)](https://www.onorca.dev)
[![Node](https://img.shields.io/badge/Node-%3E%3D22.13-22c55e.svg?style=flat-square)](https://nodejs.org)

</div>

<br/>

![QuotaMax Dashboard](assets/hero-dashboard.svg)

<sub>The Paseo panel. The Orca panel shares the same layout and core engine, follows Orca's light/dark theme, and adds a status bar item.</sub>

---

## Why QuotaMax?

Flat-rate AI coding plans reset on rolling 5-hour, weekly, or monthly cycles. Unused quota disappears at reset — while burning too fast on the wrong pool hits a 5-hour wall mid-sprint.

**QuotaMax** treats expiring quota as a decaying asset:
- **Surplus expiring soon (`HAMMER`)?** Automatically upgrades recommendations to flagship models and `high` / `xhigh` thinking so nothing goes to waste.
- **Burning ahead of schedule (`CONSERVE`)?** Shifts toward high intelligence-per-quota workhorses and lower thinking effort to stretch until reset.
- **Sitting on bonus resets or peak-hour windows?** Tells you when to burn, when to hold before a free natural refill, and whether your warm prompt cache makes sticking cheaper than switching.
- **Want to see your real ROI?** Scans local session logs and calculates **API-equivalent value** and **prompt-cache savings** across `24h`, `7d`, and `30d` windows.

![QuotaMax Pacing Modes](assets/burn-modes.svg)

---

## Banked Resets & Peak-Hour Awareness

![Banked Resets and Peak-Hour Awareness](assets/banked-resets-peak.svg)

- **Banked Resets (Auto + Manual):** Automatically detects live bonus reset credits for **Codex** (`codex_rate_limits`) and **Claude** (`cedar_ember`) via read-only API calls — plus 1-click `+ Reset` logging with a date/time picker for any other pool. Tracks each expiry cohort independently, boosts pools into `HAMMER` before a credit expires, checks cross-window blockers (`5h` vs `weekly` vs `fable`), and **never tells you to pop a reset right before a free natural refill**.
- **Peak / Off-Peak Time-of-Day Awareness:** Data-driven schedules (starting with **GLM Coding Plan's** Mon–Fri `14:00–18:00 UTC+8` 2× peak window, off-peak all weekend) show live `OFF-PEAK · 2x stretch` / `PEAK 2x` pills and steer *fresh* tasks to off-peak pools. For active sessions crossing a peak boundary, **cache-aware breakeven guidance** tells you when sticking on a warm prompt cache (`>50k` tokens) beats cold-starting an off-peak model.

---

## Make It Yours: Collapsible UI, Accessibility & 8-Bit CRT Mode

![Accessibility Palettes and 8-Bit CRT Mode](assets/accessibility-8bit.svg)

- **Clean by default:** *Recommended Models* and *API-Equivalent Cost* start collapsed to 1-line previews (`#1 model` / `$total`) so your burn bars and active resets stay front and center. Configure every section as **Expanded**, **Collapsed**, or **Hidden** in **Settings → QuotaMax**, toggle **Compact pool cards**, or hide pools you don't use.
- **Contrast & Color-Blind Modes:** Always preserves Paseo & Orca's native Light/Dark surfaces while letting you switch status palettes between **Standard**, **High Contrast**, **Low Contrast**, **Deuteranopia / Protanopia** *(Okabe-Ito red-green safe)*, and **Tritanopia** *(blue-yellow safe)*.
- **8-Bit Pixel Art Mode:** An independent style toggle that pairs with any contrast or color-blind palette — embedded offline pixel fonts (**Press Start 2P** + **Silkscreen**), sharp `0px` pixel corners, chunky `2px` borders, and **10-block glowing CRT scanline HP bars**.

---

## Features

Rows marked **Paseo only**, **Orca only** or **Differs** behave differently by host. See [Paseo vs Orca](#paseo-vs-orca) for details.

| Feature | What it does |
|---|---|
| **Model & Thinking Recommendations** | Ranks models across active pools for `Quick`, `Standard`, `Hard`, and `Frontier` tasks. Models with a limit of their own (Claude Fable's separate weekly limit) are demoted as that limit runs out and receive Fable-scoped boosts independently of Sonnet/Haiku. |
| **Apply** — *Differs* | **Paseo:** 1-click Apply sets model, provider and thinking on the focused composer. **Orca:** Apply previews, then on **Send** types `/model …` (and `/effort …` where supported) into an *idle* matching agent in the focused workspace; for agents that can't switch model by command it shows the launch command instead. |
| **Burn Pace & Reset Urgency** | Tracks weekly/monthly & 5-hour windows, pace multipliers (`HAMMER` · `PUSH` · `BALANCED` · `CONSERVE` · `5H CAP`), and 15-minute burn-rate ETAs. |
| **Banked Resets** | Auto-detects live reset credits for **Codex** and **Claude** (plus `+ Reset` with date/time picker for any pool). Guarded against popping before free natural refills, cross-window exhaustion (`5h` vs `weekly`), and account-switch cache leaks. |
| **Peak / Off-Peak Awareness** | Live UTC schedule evaluation (`peak`, `off_peak`, `peak_soon`, `off_peak_soon`), fresh-task peak penalties (skipped in `HAMMER`), and cache-aware stick-vs-switch breakeven guidance. |
| **API-Equivalent Cost Estimates** | Scans local **Claude Code**, **Codex**, **Antigravity** (SQLite), and **Pi** sessions; prices tokens via LiteLLM's public catalog (24h local cache) with automatic **OpenRouter** fallback and built-in rates. |
| **Collapsible UI, Accessibility & 8-Bit Mode** — *Paseo only* | Per-section collapse/hide defaults, compact pool cards, visible pool chips, 5 contrast/color-blind palettes (Light & Dark aware), and an independent **8-Bit Pixel Art + CRT** style toggle. |
| **Optional Artificial Analysis Sync** | Add a free key from [artificialanalysis.ai/api-reference](https://artificialanalysis.ai/api-reference) to refresh live Intelligence Index, Coding Index, pricing, and `performance_v3` speeds (benchmark data attributed to [artificialanalysis.ai](https://artificialanalysis.ai/)). |
| **Alibaba & Antigravity Usage Sources** — *Differs* | **Paseo:** registers official `alibaba` (`bl`/`qwencloud`) and `antigravity` (`agy -p /usage`) sources. **Orca:** reads Orca's native Antigravity rate limits and queries Alibaba CLIs directly. |
| **Status bar item** — *Orca only* | Shows the pool to use now (e.g. `Claude · Hammer`); hover for every tracked pool; click to refresh. |
| **Mobile screen & sidebar item** — *Paseo only* | One-tap access from Paseo's sidebar drawer on phones. |

---

## Paseo vs Orca

QuotaMax runs the same advisor, banked-reset engine, peak evaluator, catalog, and cost estimator on both hosts. These things differ:

| | Paseo | Orca |
|---|---|---|
| **Where quota comes from** | Paseo's usage tracker (`paseo usage --json`) | Orca's rate limits (`orca account list --json`) |
| **Where you sign in to providers** | Paseo's provider settings | Orca → Settings → Accounts (and each agent's own login) |
| **Opening QuotaMax** | Explorer panel, sidebar gauge, Command Center → `Open QuotaMax` | Right sidebar → gauge icon (**QuotaMax** panel); status bar item; palette → `QuotaMax: Refresh quota` |
| **Apply** | 1 click, on the focused composer | Preview → **Send**; types into an idle agent's terminal (see [Apply in Orca](#apply-in-orca)) |
| **Settings** | Dedicated screen: **Settings → QuotaMax** (layout, palettes, 8-bit mode, peak threshold, visible pools, AA sync) | Inline gear card in the panel (AA key + recalibrate toggle) |
| **Data folder** (synced catalog, price cache, manual resets) | `~/.paseo/plugin-data/quota-advisor/` | `~/.quotamax/` (uses a catalog synced under Paseo until you sync in Orca) |
| **Burn-rate history** | In memory; starts over when the plugin restarts | Kept in plugin storage; survives a restart |
| **Environment variables** | Read from the daemon's environment | **Not seen.** Enter AA key in the panel; session logs are read from default folders |
| **Requirements** | Paseo `>=0.17.3`; plugins enabled on the daemon | Orca `>=1.4.248` (status bar: desktop app); approve the plugin's access on install |

### Which pools each host can track

| Pool | Paseo | Orca | Notes |
|---|:---:|:---:|---|
| Claude (incl. Fable weekly limit) | ✅ | ✅ | |
| Codex | ✅ | ✅ | |
| Antigravity (Gemini) · Antigravity (Claude & GPT) | ✅ | ✅ | **Paseo:** official `agy -p /usage` source (zero OAuth scraping). **Orca:** native Antigravity rate limits. |
| GLM Coding Plan | ⚠️ | ✅ | Includes Mon–Fri `06:00–10:00 UTC` 2× peak schedule. **Paseo:** works with Paseo 0.17.x or `glm-usage` plugin. **Orca:** read as ZCode. |
| Alibaba Token Plan | ✅ | ✅ | Needs `bl` or `qwencloud` CLI logged in, on both hosts. |
| Kimi Code | ✅ | ✅ | |
| MiniMax M Plan | ✅ | ✅ | |
| X Subscription (Grok + Cursor) | ✅ | ✅ | Grok and Cursor share one weekly pool; either source tracks it. |
| OpenCode Go | ✅ | ✅ | |
| Muse Code | ✅ | ✅ | |
| GitHub Copilot | ✅ | ❌ | **Paseo only.** Orca doesn't report Copilot usage. |

✅ tracked with the host's built-in usage data · ⚠️ needs an older host version or an extra usage plugin · ❌ not available on that host.

### Apply in Orca

Orca agents are CLIs in terminals, so **Apply** finds a matching idle agent in the focused workspace and previews exactly what **Send** will type:

| Agent | What Apply does |
|---|---|
| Claude Code | `/model <id>` and `/effort <level>` |
| Codex | `/model <id> --reasoning=<level>` |
| Copilot CLI, Pi, Grok Build | `/model <id>` (Grok also `/effort`; Copilot and Pi set effort in their own UI) |
| Kimi, OpenCode, Cursor agent, Muse Code, Antigravity | Shows the launch command (e.g. `kimi --model k3.1-pro`) instead of typing |

### Live Agent Quota Awareness (Paseo MCP)

In **Paseo**, QuotaMax automatically registers three on-demand MCP tools on every interactive agent and subagent via `agent.open.before` (zero per-turn context bloat — only the 3 small tool schemas are cached at session open):

- **`quotamax_my_quota`** — Check the agent's own 5h/weekly limits, burn mode, banked resets, and peak stick-vs-switch breakeven (`cachedTokens`).
- **`quotamax_all_quotas`** — Compact 1-line-per-pool status across all tracked subscriptions.
- **`quotamax_recommend`** — Ranked `provider/model` + thinking recommendations for `quick`, `standard`, `hard`, or `frontier` tasks.

*(Currently Paseo-only; Orca runs the same `QuotaAdvisorService` engine in `orca/worker.ts` without touching Paseo's agent-tool hook.)*

Two **optional** agent skills are bundled in [`skills/`](skills/) if you want agents to understand QuotaMax terminology or proactively orchestrate subagents:

- **[`skills/quotamax/SKILL.md`](skills/quotamax/SKILL.md)** *(Lightweight)* — Teaches burn modes (`HAMMER`, `PUSH`, `BALANCED`, `CONSERVE`, `THROTTLED_5H`), peak hours, and banked resets without dictating when to call tools.
- **[`skills/quotamax-pro/SKILL.md`](skills/quotamax-pro/SKILL.md)** *(Pro Orchestrator)* — Opt-in playbook that routes every subagent by task tier, fans parallel work across `HAMMER`/`PUSH` pools, and checks peak cache breakeven before switching.

---

## Quick Install

### Paseo

```bash
paseo plugin add https://github.com/desk36hq/quotamax.git
```

Then open **QuotaMax** from the Paseo Explorer panel, the sidebar gauge icon, or Command Center (`Open QuotaMax`).

> **Requirements:** Paseo `>=0.17.3`. Node `>=22.13` recommended for Antigravity SQLite cost scanning.

### Orca

```bash
orca plugin install desk36hq/quotamax
```

QuotaMax runs code, so the first run stops with `approval_required` listing requested grants (`storage`, `settings`, `secrets`, `agent:read`, `terminal:send`). Re-run with `--approve <fingerprint>` once approved, then open **QuotaMax** from Orca's right sidebar.

> **Requirements:** Orca `>=1.4.248`. On Linux the Orca CLI is `orca-ide`.

---

## For AI Agents

> **Dense, machine-readable technical reference for coding agents installing, configuring, or modifying QuotaMax.** Never pass an Orca `--approve` fingerprint without explicit user consent. Never push directly to `main` (use feature branches + PRs).

### 1. Install & Verification Commands

**Paseo (`>=0.17.3`, Node `>=22.13`):**
```bash
paseo --version && node -v
paseo plugin add https://github.com/desk36hq/quotamax.git
paseo plugin ls quotamax          # expect STATUS=running, ERROR empty
paseo plugin update quotamax      # pull latest
paseo plugin reload quotamax      # restart worker
paseo plugin logs quotamax        # stdout/stderr diagnostics
paseo plugin remove quotamax      # uninstall
```

**Orca (`>=1.4.248`, Linux CLI binary = `orca-ide`):**
```bash
orca --version && orca status --json
orca plugin install desk36hq/quotamax --json                        # exits 3 with approval_required; present error.data to user
orca plugin install desk36hq/quotamax --approve <fingerprint> --json
orca plugin list --json
orca plugin open desk36hq.quotamax --panel quotamax
orca plugin restart desk36hq.quotamax && orca plugin logs desk36hq.quotamax
```

### 2. Runtime & Bundler Invariants
- **Orca no-bundler invariant:** `shared/types.ts`, `shared/themes.ts`, `server/advisor.ts`, `server/bankedResets.ts`, `server/peakHours.ts`, `server/costEstimator.ts`, `server/usageScanner.ts`, `server/usagePricing.ts`, `server/alibabaCore.ts`, `server/exec.ts`, `server/quotaSource.ts`, `server/default-models.json` **MUST NOT** import `zod` or `@getpaseo/plugin` at runtime.
- **Paseo bundler invariant:** All files imported by `index.server.ts` / `index.client.tsx` must live under `client/`, `server/`, or `shared/`. Static JSON imports (`./default-models.json`) are inlined; do not rely on `import.meta.url` (undefined in Paseo CJS bundle). `tsconfig.json` uses `lib: ["ES2023"]` without DOM types (`AbortController` + `setTimeout`, not `AbortSignal.timeout`; guard `globalThis.document` via narrow interfaces).

### 3. Architecture & Module Map

| Module | Host | Responsibility |
|---|---|---|
| `shared/types.ts` | Both | Plain TS interfaces: `QuotaAdvisorSnapshot`, `PoolStatus`, `WindowStats`, `BankedResetEntry`, `ResetAdvice`, `PeakSchedule`, `PoolPeakState`, `AdvisorSettingsValues`, `ColorThemeId`, `SectionDisplayMode`, `PanelDensity`, `CostEstimateSummary`. |
| `shared/themes.ts` | Both | Host-surface-preserving contrast & color-blind status palettes (`standard`, `high-contrast`, `low-contrast`, `cb-deuteranopia`, `cb-tritanopia`) with `isLightHexColor()` luminance detection & `resolveThemeColors()`. |
| `shared/settings.ts` | Paseo | `defineSettings` (`id: "advisor"`, `scope: "host"`, `version: 1`) Zod schema: `aaApiKey` (`""`), `recalibrateOnSync` (`true`), `modelsSection` (`"collapsed"`), `bankedResetsSection` (`"expanded"`), `costsSection` (`"collapsed"`), `showUntrackedPools` (`true`), `density` (`"detailed"`), `defaultTier` (`"standard"`), `defaultCostWindow` (`"7d"`), `peakAware` (`true`), `cacheStickThresholdK` (`50`, 10–300), `hiddenPools` (`[]`), `colorTheme` (`"standard"` `.catch("standard")`), `pixelStyle` (`false`). |
| `shared/contract.ts` | Paseo | RPCs: `quota-advisor.snapshot`, `quota-advisor.costs`, `quota-advisor.sync-aa`, `quota-advisor.add-banked-reset`, `quota-advisor.consume-banked-reset`, `quota-advisor.delete-banked-reset`; subscription: `quota-advisor.stream`. |
| `server/advisor.ts` | Both | `QuotaAdvisorService`: catalog loading/merging (`mergeWithBundled`), `parseWindow` (single canonical clamp `[0,100]` + single rounding so `usedPct + remainingPct === 100`, unfloored `remainingHours` with `0.05h` floor only in rate math), burn-rate estimator, `buildSnapshot` (shared by live poll & error fallback), account-keyed snapshot/in-flight caching + `latestNextDeadlineMs` invalidation, Fable-scoped model boosts, Artificial Analysis v2 sync (`/api/v2/language/models` → `/api/v2/language/models/free`, `performance_v3.mean_output_tokens_per_second`, 3:1 blended price fallback). |
| `server/bankedResets.ts` | Both | Read-only API detection: Codex `GET https://chatgpt.com/backend-api/wham/rate-limit-reset-credits` (`reset_type: "codex_rate_limits"` → `full`, skips `is_supported_by_plan === false`); Claude `GET https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1` (skipped on macOS Keychain). Exact `(kind, expiresAt)` cohort grouping, strict scope/envelope validation, account-keyed cache (`30m` max stale fallback TTL), atomic `${dataDir}/banked-resets.json` manual store, deterministic per-credit `computeResetAdvice` (natural-refill guard, cross-window co-blocker checks, exact ms timestamps, `entryId` return). |
| `server/peakHours.ts` | Both | `evaluatePeakSchedule(schedule, nowMs, cacheStickThresholdK)` (`peak`, `off_peak`, `peak_soon`, `off_peak_soon`, UTC boundary scanner across 8 days) + `stickBreakevenTurns(cachedTokens, peakMultiplier, cacheReadDiscount=0.1, deltaTokensPerTurn=5000, coldStartFactor=1.0)` → $N^* = 1 + \frac{(1-\alpha)C}{(M-1)(\alpha C + \Delta)}$. Configured in `server/default-models.json` for `glm` (`days: [1..5]`, `06:00–10:00 UTC`, `peakMultiplier: 2.0`). |
| `server/antigravityUsage.ts` | Paseo | Official `agy -p /usage --print-timeout 20s` parser (zero OAuth scraping) for `gemini-weekly`, `gemini-5h`, `3p-weekly`, `3p-5h`. |
| `server/paseoAgentTools.ts` | Paseo | `defineAgentTool` MCP tools (`quotamax_my_quota`, `quotamax_recommend`, `quotamax_all_quotas`) registered once per interactive session via `agent.open.before` in `index.server.ts`. Compact 1-line pool summaries (~75 tokens for 5 pools), 20s cache default. |
| `skills/{quotamax,quotamax-pro}/SKILL.md` | Optional | Lightweight terminology guide (`quotamax`) and opt-in proactive subagent routing playbook (`quotamax-pro`). |
| `server/costEstimator.ts`, `usageScanner.ts`, `usagePricing.ts` | Both | Local transcript scanners (`~/.claude/projects`, `~/.codex/sessions`, `~/.gemini/antigravity-cli/conversations`, `~/.pi/agent/sessions`), LiteLLM GitHub JSON (24h cache) → OpenRouter `/api/v1/models` → built-in fallback rates, 10m offline backoff. |
| `client/panel.tsx`, `client/settings.tsx`, `client/pixelFont.ts` | Paseo | React Native Web/Mobile UI: collapsible sections, Settings screen, embedded base64 WOFF2 **Press Start 2P** + **Silkscreen** (`FontFace` API + `<style>` fallback, offline/CSP-safe), 10-block CRT scanline HP bars. |
| `orca/` | Orca | `orca-plugin.json`, `worker.ts`, `orcaQuotaSource.ts`, `apply.ts`, `ui/{main.ts,render.ts,styles.ts}`, unit tests (`apply.test.ts`, `orcaQuotaSource.test.ts`, `ui/render.test.ts`, `worker.test.ts`). |

### 4. Local Test & Build Commands

```bash
npm install
npm run typecheck        # tsc --noEmit (Paseo + shared + server)
npm test                 # 7 self-check suites: alibabaUsage, antigravityUsage, usageCost, advisor (A-J), exec (A-C), bankedResets (A-L), peakHours (A-F)
npx tsx --test orca/apply.test.ts orca/orcaQuotaSource.test.ts orca/ui/render.test.ts   # 16 Orca unit tests runnable without Orca CLI
npm run typecheck:orca   # requires Orca CLI (`orca plugin types . && tsc -p orca`)
npm run test:orca        # requires Orca CLI (`orca plugin test . && orca plugin check .`)
```

---

## License

[MIT](LICENSE) — Cost estimation engine and transcript scanners adapted from [T3 Code](https://github.com/pingdotgg/t3code) (MIT). Embedded pixel fonts (**Press Start 2P**, **Silkscreen**) licensed under SIL OFL 1.1. Benchmark data optionally synced via [artificialanalysis.ai](https://artificialanalysis.ai/).

---

<div align="center">
Built by <a href="https://desk36.com"><strong>Desk36</strong></a>
</div>
