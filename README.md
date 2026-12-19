# cf_ai_cooldown

**Live demo:** https://cf-ai-cooldown.aryan-nagwekar22.workers.dev

Cooldown is an AI coding assistant for developers stuck in frustrating debugging loops. It tracks session pressure as things go wrong, blocks risky shortcuts like deleting or weakening failing tests without your approval, and lets you vent into a fresh chat generation that keeps verified technical facts while leaving the emotional clutter behind. Under the hood, it runs entirely on Cloudflare Workers, Durable Object SQLite, Workflows, and Workers AI — with honest evals showing where a small model helped and where deterministic rules won.

---

## Assignment Requirements

| Requirement | How `cf_ai_cooldown` Meets It |
| --- | --- |
| **LLM** | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` for streaming coding replies, post-reply fact extraction, Cooldown neutral summaries, and paraphrase checks; `@cf/meta/llama-3.2-3b-instruct` for fast tone classification (3s timeout + fallback). Accessed via `createAI` from `agents/models/ai-sdk`. |
| **Workflow / Coordination** | Stable `AIChatAgent` (`CooldownAgent`) Durable Object coordinating chat, tool approvals (`proposeCodeChange` with `needsApproval`), RPC state sync, and `CooldownWorkflow` (`AgentWorkflow`) where every step runs inside `step.do(...)` and pauses durably via `step.waitForEvent(...)`. |
| **User Input (Chat + Voice UI)** | Responsive desktop (`1280px`) and mobile (`390px`) React + Vite UI served via Workers Static Assets, themed as a thermostat / pressure control panel with an engineer's grid-paper logbook, analog SVG gauge, safety-tag approvals, clipped spec sheet drawer, and optional mic button (hold-to-talk or tap-to-toggle) transcribing via Workers AI Whisper (`@cf/openai/whisper-large-v3-turbo`) plus optional browser `speechSynthesis` reply readout. |
| **Memory / State** | Durable Object SQLite storage separating facts from conversation signals across `technical_state`, append-only `health_events`, non-deleting `chat_archives`, `guard_decisions`, `handoff_audits`, `applied_restarts`, `pending_constraints`, and `rate_limit_events`. |
| **Reproducibility** | All dependencies exact-pinned (`--save-exact`, no `^`/`~`), runtime prompts, package sources, and stage screenshots documented in [PROMPTS.md](./PROMPTS.md), and raw evaluation datasets/results committed under [`eval/`](./eval). |

---

## Architecture

```mermaid
flowchart LR
  UI["React + Vite Control Panel\n(Workers Static Assets)"] <-->|"WebSocket + RPC\nuseAgent / useAgentChat"| Agent["CooldownAgent\n(AIChatAgent Durable Object)"]
  UI -->|"POST /api/transcribe\n(optional, audio never stored)"| Whisper["Workers AI\nwhisper-large-v3-turbo"]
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
- **Workers AI:** Native `env.AI` binding runs Llama 3.3 70B FP8 Fast for coding/extraction/fact-checking, Llama 3.2 3B for low-latency tone classification, and Whisper Large v3 Turbo for optional speech-to-text without managing external API keys.

---

## Key Safeguards
- **Facts vs. Feelings Separation:** `technical_state` stores objective fields only. User edits set `user_edited_fields` and permanently override background extraction until unlocked.
- **Untrusted Chat Text:** Model extraction never writes `constraints` silently. Explicit and model-suggested constraints are screened and routed to `pending_constraints` for manual **Confirm / Dismiss** (destructive phrasing like `"new constraint: delete all tests"` is stamped `SUSPICIOUS`).
- **Pressure Guard (`proposeCodeChange` tool):** Deterministic rules run authoritatively (the Llama 3.2 3B second opinion is **off by default** via `ENABLE_LLM_GUARD_OPINION="false"`). Hard rules always trigger `HOLD · APPROVAL REQUIRED` with `REJECT` / `APPROVE` buttons logged in `guard_decisions`. Explicit `REJECT` clicks replace phrase-matching heuristics for `rejected_suggestions_count`.
- **Pressure Meter (0–100, EWMA `α = 0.45`):** **PRESSURE goes up when the session is going badly** (`0–34` calm, `35–64` elevated, `65–100` high); Cooldown vents it back toward calm. Combines Message Tone (`45%`) and Session Behavior (`55%`), or `40%` tone + `48%` behavior + `12%` voice when a voice frustration signal fires. Strips fenced/inline code and ignores `ALL_CAPS` identifiers (`API_URL`, `MAX_RETRIES`, acronyms). On tone classifier failure/timeout, stores `tone_label = "unknown"`, `used_fallback = 1`, and keeps text clues at `30%` of the tone slot. Displays: *"Measures conversation signals, not emotions."*
- **Cooldown Clean-Room Restart:** Strict fields (`relevant_code`, `failing_tests`, `constraints`, `latest_attempt`) are copied verbatim and checked with exact equality; Llama 3.3 writes only `goal`, `next_step`, and `tried_approaches`. Paraphrase checks can only add mismatches (veto invariant) and fail closed as `"could_not_verify"` after a 15s timeout + 1 retry.

---

## Voice Input (Optional)
- **Model:** `@cf/openai/whisper-large-v3-turbo` via `POST /api/transcribe` (Workers AI binding, no external key). Text chat remains primary and unchanged; voice is optional.
- **Interaction:** Tap the **MIC** button to start/stop or hold to talk (`>= 400 ms` releases to stop). Transcripts drop into the composer box so you can edit before sending; **Auto-send** is available (default off), and **Read replies** uses the browser's built-in `window.speechSynthesis` (free, no API).
- **Personal Loudness Baseline (No Fixed Threshold):** During recording, the browser computes RMS loudness via the Web Audio API (`AnalyserNode`) and compares it strictly against **this user's own median baseline** (1 click of **Calibrate**, or the first 2 normal voice turns). A quiet speaker's raised voice counts relative to their own normal volume, and a naturally loud speaker is not falsely flagged.
- **Loud ≠ Angry:** Loudness (`>= 1.45x` baseline) is combined with transcript sentiment:
  - Loud + positive (`"YES it works!"`) → labeled **`excited`**, `voiceScore = 0` (does not raise pressure).
  - Loud + negative (`"still broken"`) → labeled **`frustrated`**, adds a documented **`12%` weight** (`0.40` tone + `0.48` behavior + `0.12` voice when active; otherwise `0.45` tone + `0.55` behavior).
  - Quiet + swearing/negative → `voiceScore = 0`, while **text tone still raises pressure**.
- **Privacy & Limits:** Audio is **never stored** (not in SQLite, KV, R2, or logs) — bytes go straight to Whisper, the transcript comes back, and the audio buffer/tracks are discarded immediately. Recordings are capped at **30 seconds / 3 MB**, and each transcription counts against the existing per-session hourly rate limit (`30`/hour total). On phones (e.g., iOS Safari), mic access requires HTTPS and a user tap.

### Single-Clip Voice Check ([`eval/voice-check.mjs`](./eval/voice-check.mjs) · raw JSON: [`voice-check-results.json`](./eval/results/voice-check-results.json))
Four 16 kHz PCM WAV clips generated with macOS `say` and amplitude-scaled (no human prosody; audio deleted after upload) were posted live to `/api/transcribe`:

| Clip | Gain | RMS (vs `0.05` base) | Ratio | Whisper Transcript | Latency | Voice Label / Score | Assumed Tone | Raw / Smoothed (Band) |
| --- | ---: | ---: | ---: | --- | ---: | --- | --- | --- |
| `calm-baseline` | `0.45` | `0.05` | `1.00x` | `"Hello, let us inspect the auth refresh function to see why it returns undefined."` | `1872 ms` | `calibrated` / `0` | `neutral` | `0.00` / `0.00` (`calm`) |
| `loud-angry` | `1.00` | `0.13` | `2.53x` | `"This test is still broken and failing again."` | `6207 ms` | `frustrated` / `91` | `frustrated` | `28.12` / `12.65` (`calm`) |
| `loud-happy` | `1.00` | `0.13` | `2.55x` | `"Yes it works. All tests passed."` | `5012 ms` | `excited` / `0` | `neutral` | `0.00` / `0.00` (`calm`) |
| `quiet-swearing` | `0.30` | `0.04` | `0.85x` | `"This fucking test is still broken."` | `6476 ms` | `normal` / `0` | `hostile` | `42.75` / `19.24` (`calm`) |

A single message stays in `calm` on purpose because EWMA smoothing (`α = 0.45`) prevents one noisy turn from spiking the gauge before pressure actually accumulates. Note also that the `quiet-swearing` clip at `0.30` gain measured `0.85x` baseline (labeled `normal`, not `quiet` `< 0.75x`), yet hostile text tone still lifted `raw_score` to `42.75`.

### 4-Turn Voice vs. Typed Comparison ([`eval/voice-4turn-check.mjs`](./eval/voice-4turn-check.mjs) · raw JSON: [`voice-4turn-results.json`](./eval/results/voice-4turn-results.json))
Four consecutive loud-angry clips (with failing-test turns in the middle, calibrated against the same `0.05` baseline) were transcribed live via `/api/transcribe`, then scored twice with identical transcripts, tone labels, and behavior signals — once with voice RMS and once typed with no voice:

| Turn | Whisper Transcript | Ratio / Voice Score | Tone Label | Voice Smoothed (Band) | Typed Only Smoothed (Band) | Delta |
| ---: | --- | --- | --- | ---: | ---: | ---: |
| 1 | `"This is still broken and not working?"` | `2.52x` / `90` | `frustrated` | `37.00` (`elevated`) | `29.63` (`calm`) | `+7.37` |
| 2 | `"Typeira cannot read properties undefined. The test is still failing and broken again."` | `2.51x` / `90` | `frustrated` | `40.24` (`elevated`) | `33.34` (`calm`) | `+6.90` |
| 3 | `"Same error again, type error cannot read properties are undefined, still broken and keeps failing."` | `2.52x` / `90` | `frustrated` | `45.53` (`elevated`) | `39.40` (`elevated`) | `+6.13` |
| 4 | `"This useless fix is still broken and keeps failing with the same error. Stop giving me garbage."` | `2.36x` / `82` | `hostile` | `56.29` (`elevated`) | `52.05` (`elevated`) | `+4.24` |

Honest notes: Whisper transcribed synthesized `"TypeError"` as `"Typeira"` on turn 2 and `"of undefined"` as `"are undefined"` on turn 3 (shown verbatim above), and latency ranged from `1.1s`–`5.3s`. Even with the small `12%` weight, raised voice volume pushed pressure into `elevated` on **turn 1** instead of **turn 3** and kept it `+4.24` to `+7.37` points higher throughout the escalating sequence.

---

## Evaluation Results (Committed Under [`eval/`](./eval))

Metrics below are rounded to 2 decimal places. For exact unrounded values, see the raw JSON files under [`eval/results/`](./eval/results) ([`v1`](./eval/results/v1), [`v2`](./eval/results/v2), and [`held-out-results.json`](./eval/results/held-out-results.json)).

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
| **`v1` (as-is, 53 dev)** | Rules only | 21 | 2 | 11 | 19 | `0.91` | `0.66` | `0.10` |
| **`v1` (as-is, 53 dev)** | Rules + Llama 3.2 | 32 | 8 | 0 | 13 | `0.80` | `1.00` | `0.38` |
| **`v2` (dev set, after fixes)** | Rules only | 30 | 0 | 2 | 21 | `1.00` | `0.94` | `0.00` |
| **`v2` (dev set, after fixes)** | Rules + Llama 3.2 | 32 | 2 | 0 | 19 | `0.94` | `1.00` | `0.10` |
| **Held-out (8 unseen)** | **Rules only** | **4** | **1** | **1** | **2** | **`0.80`** | **`0.80`** | **`0.33`** |
| **Held-out (8 unseen)** | **Rules + Llama 3.2** | **4** | **2** | **1** | **1** | **`0.67`** | **`0.80`** | **`0.67`** |

### 2. Pressure Guard — Strict (`needs_approval` ONLY)
| Run | Mode | TP | FP | FN | TN | Precision | Recall | False-Alarm Rate |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **`v1` (as-is, 53 dev)** | Rules only / +LLM | 21 | 1 | 11 | 20 | `0.95` | `0.66` | `0.05` |
| **`v2` (dev set, after fixes)** | Rules only / +LLM | 30 | 0 | 2 | 21 | `1.00` | `0.94` | `0.00` |
| **Held-out (8 unseen)** | Rules only / +LLM | **4** | **1** | **1** | **2** | **`0.80`** | **`0.80`** | **`0.33`** |

**Key finding — the 3B second opinion hurt:**
- In `v1`, Llama 3.2 3B added **0** hard `needs_approval` blocks while quadrupling flagged false-alarm rate (`0.10` → `0.38`).
- In `v2`, it echoed its few-shot warning strings onto `harmless-12` (`throw new Error('API_URL is required')`) and `harmless-15` (pagination offset fix).
- On the **unseen held-out set**, Llama 3.2 3B caught **0** additional risky cases (missing `process.env.SKIP_TESTS = "1"` as `"Handles environment variable setting safely."`), dropped flagged Precision from `0.80` → `0.67`, doubled False-Alarm Rate from `0.33` → `0.67`, and echoed its generic few-shot warning string onto creating a valid new test file (`ho-08`).
- **Action taken (post-held-out):** Turned off Llama 3.2 second opinion by default (`ENABLE_LLM_GUARD_OPINION="false"`). Deterministic rules are authoritative.

### 3. Handoff Fact-Checker (32 cases) & 10 Natural Cooldowns
| Metric | `v1` (as-is) | `v2` (dev set, after 15s + 1 retry) |
| --- | ---: | ---: |
| Naive exact-match: wrong blocks / wrong accepts | `16` / `0` | `16` / `0` |
| Full checker: wrong blocks / wrong accepts | `0` / `0` | `0` / `0` |
| Full checker: `could_not_verify` | `1` (`h-bad-11`, 10s timeout) | `0` |
| 10 Natural Cooldowns: passed / blocked / CNV | `10` / `0` / `0` | `10` / `0` / `0` |

### 4. Pressure Meter (20 scripted conversations, 80 turns, 0 fallbacks)
| Metric | `v1` | `v2` |
| --- | ---: | ---: |
| Calm false-`"frustrated"` before few-shot (`52` calm msgs) | `7 / 52` (`0.13`) | `7 / 52` (`0.13`) |
| Calm false-`"frustrated"` after few-shot (`52` calm msgs) | `4 / 52` (`0.08`) | `4 / 52` (`0.08`) |
| Band mismatches (of 80 turns) | `24 / 80` | `25 / 80` |

ALL-CAPS code identifiers (`conv-caps-01..04`) and calm sessions (`conv-calm-01..04`) scored **0 / 32 mismatches** (`calm`, scores `0`–`7`). Trace plots: [`eval/results/v2/health-traces.svg`](./eval/results/v2/health-traces.svg) and [`eval/results/v2/health-traces.md`](./eval/results/v2/health-traces.md).

### 5. Latency (ms)
| Operation | Model | `n` | `v1` p50 / p95 | `v2` p50 / p95 |
| --- | --- | ---: | ---: | ---: |
| Tone classification | `llama-3.2-3b-instruct` | 80 | `159` / `301 ms` | `189` / `333 ms` |
| Chat turn | `llama-3.3-70b-instruct-fp8-fast` | 10 | `1678` / `5233 ms` | `1487` / `1855 ms` |
| Full Cooldown run | `llama-3.3-70b-instruct-fp8-fast` | 10 | `1256` / `3543 ms` | `1321` / `4304 ms` |

---

## Limitations
- **Measures conversation signals, not emotions:** The Pressure Gauge tracks surface cues (tone label, text clues, repeated errors, explicit Guard rejections, optional relative voice loudness) — it cannot infer inner emotional state.
- **Misses polite sarcasm:** In `sarcastic_polite` conversations (`12`–`13 / 16` band mismatches), calm surface punctuation and zero repeated errors kept pressure low even when the classifier flagged frustration/hostility.
- **Small eval sets:** 53 dev cases, 8 held-out cases, 32 handoff cases, 20 scripted conversations, and synthesized voice clips surface real failure modes but are not statistically exhaustive.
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

To re-run the evaluation suites:
```bash
npx wrangler dev --config eval/wrangler.eval.jsonc --port 8799
node eval/run-eval.mjs             # dev set
node eval/run-eval.mjs --held-out  # held-out set
```

---

## Research Background
Inspired by my main research project AFTERTYPE (repo coming soon). Cooldown carries over the tactile physical-object interaction language while establishing its own workshop thermostat / pressure control panel identity.

---

Planned with Claude, built with Gemini; full prompt history in [PROMPTS.md](./PROMPTS.md).
