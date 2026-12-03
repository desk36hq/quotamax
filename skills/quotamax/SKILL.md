---
name: quotamax
description: >-
  Optional lightweight guide for interpreting QuotaMax MCP tools
  (quotamax_my_quota, quotamax_recommend, quotamax_all_quotas). Use when the
  user asks about subscription usage, reset times, burn pace, peak hours,
  banked resets, or which model/subscription to use.
---

# QuotaMax (Lightweight)

QuotaMax exposes three on-demand MCP tools on Paseo's built-in `paseo` server. Call them when the user asks about limits, resets, or model selection — no need to poll them on every turn.

## Tools

- `quotamax_my_quota` — Your own pool's 5h & weekly/monthly limits, burn mode, banked resets, and peak status. Pass `cachedTokens` during peak hours to get exact stick-vs-switch breakeven turns.
- `quotamax_all_quotas` — Same compact summary across every tracked subscription pool.
- `quotamax_recommend` — Ranked `provider/model` + thinking recommendations for a task tier (`quick`, `standard`, `hard`, `frontier`).

All three reuse a 20-second cache by default; pass `refresh: true` only when the user asks for a live check.

## Terminology

| Term | Meaning |
|---|---|
| `HAMMER` | Reset is imminent with unused surplus — use this pool liberally or step up to a stronger model/thinking tier so quota isn't wasted. |
| `PUSH` | Ahead of pace with healthy surplus — prefer over `BALANCED` or `CONSERVE` pools. |
| `BALANCED` | On pace — match model strength to task complexity. |
| `CONSERVE` | Burning faster than pace — favor efficient/workhorse models and avoid unnecessary flagship calls. |
| `THROTTLED_5H` | 5-hour session cap is nearly full — wait for the 5h reset or route elsewhere, even if weekly quota remains. |
| `EXHAUSTED` | Weekly/monthly quota is at 100% — unavailable until reset (unless a banked reset is popped). |
| `PEAK 2x` | Peak-hour multiplier active (usage counts 2x). Avoid starting fresh tasks here unless the pool is in `HAMMER`; mid-session, weigh warm prompt cache before switching. |
| `OFF-PEAK` | Normal or stretched off-peak window — ideal for heavy work. |
| `RESET: ...` | Actionable banked reset alert (e.g. burn remaining quota before an expiring reset, or pop now). |

## Task Tiers (`quotamax_recommend`)

- `quick` — Short answers, formatting, boilerplate, trivial edits.
- `standard` — Everyday coding, bug fixes, tests, moderate refactors, code review.
- `hard` — Multi-file debugging, migrations, concurrency, non-trivial design.
- `frontier` — High-stakes architecture, subtle correctness/security audits, hardest reasoning.
