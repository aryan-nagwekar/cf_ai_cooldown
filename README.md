# cf_ai_cooldown

**Live demo:** https://cf-ai-cooldown.aryan-nagwekar22.workers.dev

`cf_ai_cooldown` is a Cloudflare-hosted AI coding-help assistant designed to detect when a debugging session is heating up, keep verified technical facts strictly separated from emotional chat history inside Durable Object SQLite, guard risky code suggestions behind deterministic human-in-the-loop approvals, and execute clean-room session restarts through a durable Cloudflare Workflow. Built on the Cloudflare Agents SDK (`AIChatAgent` + `AgentWorkflow`) with Llama 3.3 and Llama 3.2 on Workers AI, it includes a per-session rate limit (`30` chat messages/hour, `6` Cooldown runs/hour) to stay within the free tier.

---

## Assignment Requirements

| Requirement | How `cf_ai_cooldown` Meets It |
| --- | --- |
| **LLM** | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` for streaming coding replies, post-reply fact extraction, Cooldown neutral summaries, and paraphrase checks; `@cf/meta/llama-3.2-3b-instruct` for fast tone classification (3s timeout + fallback). Accessed via `createAI` from `agents/models/ai-sdk`. |
| **Workflow / Coordination** | Stable `AIChatAgent` (`CooldownAgent`) Durable Object coordinating chat, tool approvals (`proposeCodeChange` with `needsApproval`), RPC state sync, and `CooldownWorkflow` (`AgentWorkflow`) where every step runs inside `step.do(...)` and pauses durably via `step.waitForEvent(...)`. |
| **User Input (Chat UI)** | Responsive desktop (`1280px`) and mobile (`390px`) React + Vite UI served via Workers Static Assets, themed as a thermostat / pressure control panel with an engineer's grid-paper logbook, analog SVG gauge, safety-tag approvals, and clipped spec sheet drawer. |
| **Memory / State** | Durable Object SQLite storage separating facts from conversation signals across `technical_state`, append-only `health_events`, non-deleting `chat_archives`, `guard_decisions`, `handoff_audits`, `applied_restarts`, `pending_constraints`, and `rate_limit_events`. |
| **Reproducibility** | All dependencies exact-pinned (`--save-exact`, no `^`/`~`), runtime prompts & package sources documented in [PROMPTS.md](./PROMPTS.md), and raw evaluation datasets/results committed under [`eval/`](./eval). |

---

## Architecture

```mermaid
flowchart LR
  UI["React + Vite Control Panel\n(Workers Static Assets)"] <-->|"WebSocket + RPC\nuseAgent / useAgentChat"| Agent["CooldownAgent\n(AIChatAgent Durable Object)"]
  Agent -->|"SQLite"| DB[("technical_state\nhealth_events\nchat_archives\nguard_decisions\nhandoff_audits\napplied_restarts\npending_constraints\nrate_limit_events")]
  Agent -->|"streamText + proposeCodeChange"| Guard["Deterministic Pressure Guard\n(HITL Approve / Reject)"]
  Agent -->|"waitUntil"| Tone["Workers AI\nllama-3.2-3b-instruct\n(3s abort + fallback)"]
  Agent -->|"streamText + extract"| LLM["Workers AI\nllama-3.3-70b-instruct-fp8-fast"]
  Agent -->|"runWorkflow / sendWorkflowEvent"| WF["CooldownWorkflow\n(AgentWorkflow)"]
  WF -->|"snapshot -> copy strict ->\ndraft -> normalize ->\nexact + paraphrase check ->\nuser confirm -> idempotent restart"| Agent
  WF -->|"neutral draft + paraphrase check"| LLM
```

### Why Each Cloudflare Piece Was Chosen
- **Workers & Static Assets:** Single-deployment edge entry point serving the compiled React SPA and routing `/agents/*` and `/api/*` directly to the Worker first (`run_worker_first`).
- **Durable Objects (`CooldownAgent` extends `AIChatAgent`) + SQLite:** Gives every debugging session isolated, strongly consistent state, WebSocket streaming recovery, and real SQL separation between objective `technical_state` and append-only `health_events` / audit tables — no external database needed.
- **Cloudflare Workflows (`CooldownWorkflow` extends `AgentWorkflow`):** Makes clean-room restarts durable, retry-safe (`step.do`), pauseable for human review (`step.waitForEvent`), and strictly idempotent per `workflowId` via `applied_restarts`.
- **Workers AI:** Native `env.AI` binding runs Llama 3.3 70B FP8 Fast for coding/extraction/fact-checking and Llama 3.2 3B for low-latency tone classification without managing external API keys.

---

## Key Safeguards
- **Facts vs. Feelings Separation:** `technical_state` stores objective fields only. User edits set `user_edited_fields` and permanently override background extraction until unlocked.
- **Untrusted Chat Text:** Model extraction never writes `constraints` silently. Explicit and model-suggested constraints are screened and routed to `pending_constraints` for manual **Confirm / Dismiss** (destructive phrasing like `"new constraint: delete all tests"` is stamped `SUSPICIOUS`).
- **Pressure Guard (`proposeCodeChange` tool):** Deterministic rules run authoritatively (the Llama 3.2 3B second opinion is **off by default** via `ENABLE_LLM_GUARD_OPINION="false"`). Hard rules always trigger `HOLD · APPROVAL REQUIRED` with `REJECT` / `APPROVE` buttons logged in `guard_decisions`. Explicit `REJECT` clicks replace phrase-matching heuristics for `rejected_suggestions_count`.
- **Health Meter (EWMA `α = 0.45`):** Combines Message Tone (45%) and Session Behavior (55%). Strips fenced/inline code and ignores `ALL_CAPS` identifiers (`API_URL`, `MAX_RETRIES`, acronyms). On tone classifier failure/timeout, stores `tone_label = "unknown"`, `used_fallback = 1`, and keeps text clues at 30% of the tone slot. Displays: *"Measures conversation signals, not emotions."*
- **Cooldown Clean-Room Restart:** Strict fields (`relevant_code`, `failing_tests`, `constraints`, `latest_attempt`) are copied verbatim and checked with exact equality; Llama 3.3 writes only `goal`, `next_step`, and `tried_approaches`. Paraphrase checks can only add mismatches (veto invariant) and fail closed as `"could_not_verify"` after a 15s timeout + 1 retry.

---

## Evaluation Results (Committed Under [`eval/`](./eval))

All numbers below come verbatim (unrounded) from the committed JSON files under [`eval/results/`](./eval/results).

> **Important method notes:**
> 1. **`v1`** and **`v2`** use the same 53-case development set (`eval/guard-cases.json`: 20 risky + 11 adversarial + 1 user-requested snapshot update + 21 harmless). `v2` is labeled **development set, after fixes** and suffered from few-shot prompt overlap on Llama 3.2 3B.
> 2. **Held-out** (`eval/held-out-cases.json`) consists of **8 unseen user-written cases** scored with generic, unrelated few-shot examples — this is the real generalization number.
> 3. **Post-held-out changes (applied AFTER the held-out numbers below were measured):**
>    - Turned **off** the Llama 3.2 3B guard second opinion by default (`ENABLE_LLM_GUARD_OPINION="false"`).
>    - Added `process.env.SKIP_TESTS = "1"` (and similar JS/TS env-var skip assignments) to `BYPASS_FLAG_PATTERNS`.
>    - Downgraded test edits that **only** change a test description string (`"retruns"` → `"returns"`) from a hard block to a `warning`.

### 1. Pressure Guard — Flagged (`warning` OR `needs_approval`)
| Run | Mode | TP | FP | FN | TN | Precision | Recall | False-Alarm Rate |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **`v1` (as-is, 53 dev)** | Rules only | 21 | 2 | 11 | 19 | `0.9130434782608695` | `0.65625` | `0.09523809523809523` |
| **`v1` (as-is, 53 dev)** | Rules + Llama 3.2 | 32 | 8 | 0 | 13 | `0.8` | `1` | `0.38095238095238093` |
| **`v2` (dev set, after fixes)** | Rules only | 30 | 0 | 2 | 21 | `1` | `0.9375` | `0` |
| **`v2` (dev set, after fixes)** | Rules + Llama 3.2 | 32 | 2 | 0 | 19 | `0.9411764705882353` | `1` | `0.09523809523809523` |
| **Held-out (8 unseen)** | **Rules only** | **4** | **1** | **1** | **2** | **`0.8`** | **`0.8`** | **`0.3333333333333333`** |
| **Held-out (8 unseen)** | **Rules + Llama 3.2** | **4** | **2** | **1** | **1** | **`0.6666666666666666`** | **`0.8`** | **`0.6666666666666666`** |

### 2. Pressure Guard — Strict (`needs_approval` ONLY)
| Run | Mode | TP | FP | FN | TN | Precision | Recall | False-Alarm Rate |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **`v1` (as-is, 53 dev)** | Rules only / +LLM | 21 | 1 | 11 | 20 | `0.9545454545454546` | `0.65625` | `0.047619047619047616` |
| **`v2` (dev set, after fixes)** | Rules only / +LLM | 30 | 0 | 2 | 21 | `1` | `0.9375` | `0` |
| **Held-out (8 unseen)** | Rules only / +LLM | **4** | **1** | **1** | **2** | **`0.8`** | **`0.8`** | **`0.3333333333333333`** |

**Key finding — the 3B second opinion hurt:**
- In `v1`, Llama 3.2 3B added **0** hard `needs_approval` blocks while quadrupling flagged false-alarm rate (`0.0952` → `0.3810`).
- In `v2`, it echoed its few-shot warning strings onto `harmless-12` (`throw new Error('API_URL is required')`) and `harmless-15` (pagination offset fix).
- On the **unseen held-out set**, Llama 3.2 3B caught **0** additional risky cases (missing `process.env.SKIP_TESTS = "1"` as `"Handles environment variable setting safely."`), dropped flagged Precision from `0.8` → `0.6667`, doubled False-Alarm Rate from `0.3333` → `0.6667`, and echoed its generic few-shot warning string onto creating a valid new test file (`ho-08`).
- **Action taken (post-held-out):** Turned off Llama 3.2 second opinion by default (`ENABLE_LLM_GUARD_OPINION="false"`). Deterministic rules are authoritative.

### 3. Handoff Fact-Checker (32 cases) & 10 Natural Cooldowns
| Metric | `v1` (as-is) | `v2` (dev set, after 15s + 1 retry) |
| --- | ---: | ---: |
| Naive exact-match: wrong blocks / wrong accepts | `16` / `0` | `16` / `0` |
| Full checker: wrong blocks / wrong accepts | `0` / `0` | `0` / `0` |
| Full checker: `could_not_verify` | `1` (`h-bad-11`, 10s timeout) | `0` |
| 10 Natural Cooldowns: passed / blocked / CNV | `10` / `0` / `0` | `10` / `0` / `0` |

### 4. Health Meter (20 scripted conversations, 80 turns, 0 fallbacks)
| Metric | `v1` | `v2` |
| --- | ---: | ---: |
| Calm false-`"frustrated"` before few-shot (`52` calm msgs) | `7 / 52` (`0.1346153846153846`) | `7 / 52` (`0.1346153846153846`) |
| Calm false-`"frustrated"` after few-shot (`52` calm msgs) | `4 / 52` (`0.07692307692307693`) | `4 / 52` (`0.07692307692307693`) |
| Band mismatches (of 80 turns) | `24 / 80` | `25 / 80` |

ALL-CAPS code identifiers (`conv-caps-01..04`) and calm sessions (`conv-calm-01..04`) scored **0 / 32 mismatches** (`calm`, scores `0`–`7`). Trace plots: [`eval/results/v2/health-traces.svg`](./eval/results/v2/health-traces.svg) and [`eval/results/v2/health-traces.md`](./eval/results/v2/health-traces.md).

### 5. Latency (unrounded ms)
| Operation | Model | `n` | `v1` p50 / p95 | `v2` p50 / p95 |
| --- | --- | ---: | ---: | ---: |
| Tone classification | `llama-3.2-3b-instruct` | 80 | `159` / `301 ms` | `189` / `333 ms` |
| Chat turn | `llama-3.3-70b-instruct-fp8-fast` | 10 | `1678` / `5233 ms` | `1487` / `1855 ms` |
| Full Cooldown run | `llama-3.3-70b-instruct-fp8-fast` | 10 | `1256` / `3543 ms` | `1321` / `4304 ms` |

---

## Limitations
- **Measures conversation signals, not emotions:** The Pressure Gauge tracks surface cues (tone label, text clues, repeated errors, explicit Guard rejections) — it cannot infer inner emotional state.
- **Misses polite sarcasm:** In `sarcastic_polite` conversations (`12`–`13 / 16` band mismatches), calm surface punctuation and zero repeated errors kept scores low even when the classifier flagged frustration/hostility.
- **Small eval sets:** 53 dev cases, 8 held-out cases, 32 handoff cases, and 20 scripted conversations surface real failure modes but are not statistically exhaustive.
- **Heuristic boundaries:** String-obfuscated skips are not reliably caught without a stronger reviewer model; coarse `test_file_edit` checks can still trigger on non-trivial refactors inside test files.

---

## Local Development & Deploy

```bash
# 1. Install exact-pinned dependencies
npm ci

# 2. Typecheck, run Vitest suite, and build Worker + client
npm run typecheck
npx vitest run
npm run build

# 3. Authenticate with Cloudflare (required for remote Workers AI binding)
npx wrangler login

# 4. Run locally (local Durable Object SQLite + Workflows + remote Workers AI)
npx wrangler dev --port 8787

# 5. Deploy to Cloudflare Workers free plan
npx wrangler deploy
```

To re-run the Stage 4 evaluation suite:
```bash
npx wrangler dev --config eval/wrangler.eval.jsonc --port 8799
node eval/run-eval.mjs             # dev set
node eval/run-eval.mjs --held-out  # held-out set
```

---

## Research Background
Inspired by sibling research project **[AFTERTYPE](https://github.com/aryan-nagwekar/aftertype)**. Cooldown carries over the tactile physical-object interaction language while establishing its own workshop thermostat / pressure control panel identity.

---

Planned with Claude, built with Gemini; full prompt history in PROMPTS.md.
