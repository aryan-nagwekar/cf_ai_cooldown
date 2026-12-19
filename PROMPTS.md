# PROMPTS.md — cf_ai_cooldown

Architecture, pinned package sources, and prompt history for `cf_ai_cooldown`.

## Stage 2 Overview

`cf_ai_cooldown` is an AI coding-help assistant on Cloudflare that detects when a debugging session is degrading, stores technical facts separately from emotional chat history inside Durable Object SQLite, and prepares for clean-room restarts (Stage 3).

### Stage Boundary
- **Implemented in Stage 2:**
  - Exact-pinned project scaffold with Vite + `@cloudflare/vite-plugin` v1 + Wrangler v4.
  - `CooldownAgent` extending stable `AIChatAgent` (`@cloudflare/ai-chat`) with SQLite storage (`technical_state`, `health_events`, `chat_archives`).
  - Streaming coding replies using `@cf/meta/llama-3.3-70b-instruct-fp8-fast` via `createAI` from `agents/models/ai-sdk`.
  - Tone classification using `@cf/meta/llama-3.2-3b-instruct` with 3-second abort timeout and deterministic text-clue fallback (`used_fallback = 1`, `tone_label = "unknown"`, text clues kept at 30% of the tone slot instead of 100%).
  - Code-aware Health Meter (EWMA `alpha = 0.45`, 45% tone / 55% behavior) with band, one-line reason, and exact disclaimer.
  - Async post-reply `technical_state` extraction (`ctx.waitUntil`) with strict user-edit precedence.
  - Callable `chat_archives` persistence helper (never deletes prior generations).
  - Tolerant JSON parser (`src/shared/tolerant-parser.ts`).
  - Responsive mobile + desktop React chat UI with collapsible Session Facts panel and Health Meter.
  - Vitest test suite + `it.todo` stubs for Stage 3 (`normalizer`, `fact-checker`, `pressure-guard`).
- **Deferred to Stage 3 (stubs only):**
  - Pressure Guard (HITL approval for test weakening/deletion or constraint violations; warning vs approval for soft flags).
  - Cooldown Workflow (snapshot copy + exact check + LLM neutralizer for `goal`, `next_step`, `tried_approaches` + fail-closed paraphrase check with logged manual override).

## Stage 3 Additions

- **Few-shot tone classifier (`@cf/meta/llama-3.2-3b-instruct`):** Added explicit neutral bug-report examples so calm error reports stay `"neutral"`. A lone `"frustrated"` label is down-weighted (`LONE_FRUSTRATED_SCORE = 20`) when deterministic text clues and behavior signals are both zero.
- **Code-only `relevant_code`:** Extraction prompt requires verbatim code snippets with concrete syntax; `filterValidCodeSnippets` rejects prose-only descriptions.
- **Untrusted constraints:** Chat extraction never writes `constraints` directly. Both deterministic screening (`extractConstraintCandidates` / `assessConstraintTrust`) and model-suggested constraints (`suggested_constraints`) route to `pending_constraints` for explicit Confirm/Dismiss.
- **Pressure Guard (`src/shared/pressure-guard.ts` + `proposeCodeChange` tool):** Deterministic rules run first (test delete/edit/rename, removed assertions, skip/xfail/only markers, commented-out asserts, bypass flags, constraint violations = always HITL approval; soft flags = warning when calm, approval when elevated/high). Optional Llama second opinion runs only on unclear cases with no hard flags and can never clear a rule-based flag. Reject button decisions replace the phrase-matching heuristic for `rejected_suggestions_count`.
- **Cooldown Workflow (`src/workflows/cooldown-workflow.ts`):** `AgentWorkflow` with every step in `step.do`: `snapshot-state` → `copy-strict-fields` → `generate-neutral-draft` → `normalize-draft` → `exact-check-N` → `paraphrase-check-N` (fail-closed `"could_not_verify"`, veto invariant) → `present-handoff-N` → `wait-confirmation-N` (`apply` / `recheck` / audited `override` / `cancel`) → idempotent `apply-restart` keyed on `workflowId`.

## Exact-Pinned Dependencies & Sources

All packages are pinned with `--save-exact` (no `^` or `~`). Versions verified against the npm registry (`npm view <pkg> version`) on 2026-12-19:

### Runtime Dependencies
| Package | Exact Version | Source / Justification |
| --- | --- | --- |
| `agents` | `0.37.1` | npm registry latest (`npm view agents version`); provides `routeAgentRequest`, `callable`, `useAgent`, and `createAI` from `agents/models/ai-sdk` (replaces deprecated `workers-ai-provider`). |
| `@cloudflare/ai-chat` | `0.12.6` | Locked by Stage 2 handoff brief (`npm view @cloudflare/ai-chat@0.12.6 version`); stable `AIChatAgent` + `useAgentChat` compatible with `ai@^7.0.0` and `agents@>=0.35.2 <1.0.0`. |
| `ai` | `7.1.14` | Locked by Stage 2 handoff brief (`npm view ai@7.1.14 version`); Vercel AI SDK v7 (`streamText`, `generateText`, `convertToModelMessages`). |
| `@ai-sdk/provider` | `4.0.43` | npm registry latest matching `agents` peer dep `^4.0.22`. |
| `@ai-sdk/react` | `4.0.211` | npm registry latest matching `@cloudflare/ai-chat` peer dep `^3.0.0 \|\| ^4.0.0`. |
| `react` | `19.3.1` | npm registry latest matching `agents` / `@cloudflare/ai-chat` peer dep `^19.0.0`. |
| `react-dom` | `19.3.1` | npm registry latest matching `react@19.3.1`. |
| `zod` | `4.6.7` | npm registry latest matching `agents` peer dep `^4.0.0` and `ai` peer dep `^4.1.8`. |

### Dev Dependencies
| Package | Exact Version | Source / Justification |
| --- | --- | --- |
| `wrangler` | `4.176.0` | Locked by Stage 2 handoff brief (`npm view wrangler@4.176.0 version`). |
| `@cloudflare/vite-plugin` | `1.72.0` | Locked by Stage 2 handoff brief (`npm view @cloudflare/vite-plugin@1.72.0 version`); v1 pinned for clean `wrangler.jsonc` and `wrangler dev` compatibility. |
| `@cloudflare/workers-types` | `5.20261217.1` | npm registry latest for Workers runtime + `Ai` + `DurableObjectState` SQLite types. |
| `vite` | `8.4.4` | npm registry latest matching `@cloudflare/vite-plugin` peer dep `^8.0.0`. |
| `@vitejs/plugin-react` | `6.3.1` | npm registry latest matching `vite@^8.0.0`. |
| `typescript` | `7.1.2` | npm registry latest. |
| `@types/react` | `19.3.4` | npm registry latest for React 19. |
| `@types/react-dom` | `19.3.0` | npm registry latest for React 19 DOM. |
| `vitest` | `4.1.12` | Resolved by npm against peer dependencies during install (`npm install --save-dev --save-exact vitest`). |

## Workers AI Models (Exact IDs)
- **Coding replies & state extraction:** `@cf/meta/llama-3.3-70b-instruct-fp8-fast`
- **Tone classification (small model, 3s abort timeout):** `@cf/meta/llama-3.2-3b-instruct`
- **Provider:** `createAI({ binding: this.env.AI })` from `agents/models/ai-sdk` (never `workers-ai-provider`).

## Prompt History

### 1. Coding Assistant System Prompt (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`)
Grounded in structured `technical_state` only — deliberately separates factual debugging state from emotional tone in the chat history:

```text
You are cf_ai_cooldown, a calm, concise, technically rigorous debugging assistant.
Focus strictly on verifiable code facts, root causes, and small, testable next steps.
Do not mirror frustration or escalate tone. Acknowledge blockers matter-of-factly.
Never suggest weakening or deleting tests to silence failures, and respect all stated constraints.

Current verified session facts (Generation <N>):
<formatted technical_state fields: goal, failing_tests, constraints, tried_approaches, latest_attempt, next_step, relevant_code>
```

### 2. Tone Classification Prompt (`@cf/meta/llama-3.2-3b-instruct`)
Aborted after 3000ms. Parsed via `parseJsonTolerant`. Any error/timeout/invalid label sets `used_fallback = 1` and scores using deterministic text clues only:

```text
Classify the conversational tone of the user's debugging message into exactly one label:
- "neutral": matter-of-fact technical question, code snippet, or normal status update
- "frustrated": irritation, exasperation, repeated failure fatigue, or blunt impatience
- "hostile": insults, abusive language, shouting prose, or aggressive personal attacks

Ignore ALL_CAPS code identifiers (like API_URL, MAX_RETRIES), error names, logs, and code blocks.
Reply with JSON only: {"tone":"neutral"|"frustrated"|"hostile"}
```

### 3. Post-Reply Technical State Extraction Prompt (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`)
Runs asynchronously via `this.ctx.waitUntil(...)` after each coding reply finishes streaming. Output is parsed via `parseJsonTolerant` and validated with Zod before passing to `applyModelTechnicalStateUpdate`, which enforces user-edit precedence inside SQLite even if the model includes a locked field:

```text
Extract only objective technical debugging facts from the latest user/assistant turn.
Do NOT include emotions, tone descriptions, apologies, or complaints.
Leave out any field you do not have new factual evidence for.
Do NOT modify these user-locked fields: <user_edited_fields>

Current technical_state JSON:
<technical_state>

Return ONLY a valid JSON object matching:
{
  "goal": "string (optional)",
  "relevant_code": { "filename_or_symbol": "short note or snippet" },
  "latest_attempt": "string (optional)",
  "failing_tests": ["string"],
  "constraints": ["string"],
  "tried_approaches": ["string"],
  "next_step": "string (optional)"
}
```
