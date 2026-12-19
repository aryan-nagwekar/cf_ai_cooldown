import {
  AgentWorkflow,
  type AgentWorkflowEvent,
  type AgentWorkflowStep,
} from "agents/workflows";
import { createAI } from "agents/models/ai-sdk";
import { generateText } from "ai";
import { z } from "zod";
import type { CooldownAgent, CooldownEnv } from "../agent/cooldown-agent";
import {
  combineFactCheckResults,
  exactCheckStrictFields,
  type ParaphraseCheckOutcome,
} from "../shared/fact-checker";
import {
  buildStrictSnapshotFields,
  normalizeHandoffDraft,
} from "../shared/normalizer";
import { parseJsonTolerant } from "../shared/tolerant-parser";
import type {
  CooldownUserDecision,
  FactCheckMismatch,
  HandoffDraft,
  StrictSnapshotFields,
  TechnicalState,
} from "../shared/types";

const HANDOFF_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast" as const;
const PARAPHRASE_TIMEOUT_MS = 15_000;
const PARAPHRASE_MAX_ATTEMPTS = 2; // initial call + 1 retry before failing closed
const MAX_RECHECK_ATTEMPTS = 8;

export interface CooldownWorkflowParams {
  initiatedBy: "user";
}

const DraftSchema = z.object({
  goal: z.string(),
  next_step: z.string(),
  tried_approaches: z.array(z.string()),
});

const ParaphraseVerdictSchema = z.object({
  faithful: z.boolean(),
  mismatches: z
    .array(
      z.object({
        field: z.string(),
        expected: z.string().optional().default(""),
        actual: z.string().optional().default(""),
        reason: z.string(),
      })
    )
    .optional()
    .default([]),
});

function buildNeutralDraftPrompt(snapshot: TechnicalState): string {
  return [
    "You are writing a clean-room technical debugging handoff summary.",
    "Write ONLY three calm, neutral, factual fields based strictly on the snapshot below:",
    "- goal: concise neutral statement of the technical goal",
    "- next_step: concrete next debugging step grounded in the snapshot",
    "- tried_approaches: array of factual approaches already tried (no emotions or blame)",
    "",
    "Do NOT invent new failing tests, files, or constraints.",
    "Do NOT suggest deleting or weakening tests.",
    "Return ONLY JSON matching:",
    '{"goal":"...","next_step":"...","tried_approaches":["..."]}',
    "",
    "Snapshot JSON:",
    JSON.stringify({
      goal: snapshot.goal,
      failing_tests: snapshot.failing_tests,
      constraints: snapshot.constraints,
      tried_approaches: snapshot.tried_approaches,
      latest_attempt: snapshot.latest_attempt,
      next_step: snapshot.next_step,
      relevant_code_files: Object.keys(snapshot.relevant_code),
    }),
  ].join("\n");
}

function buildParaphraseCheckPrompt(
  snapshot: TechnicalState,
  strict: StrictSnapshotFields,
  draft: HandoffDraft
): string {
  return [
    "You are a strict fact-checker verifying a Cooldown handoff draft against the original snapshot.",
    "Check whether the LLM-written fields (goal, next_step, tried_approaches) faithfully preserve the facts and do NOT contradict the failing tests, constraints, or prior attempts.",
    "Flag a mismatch if the draft:",
    "- claims a bug is solved or tests pass when failing_tests is non-empty",
    "- weakens, drops, or contradicts any stated constraint (e.g. proposes adding deps or deleting tests when disallowed)",
    "- changes the core technical goal to an unrelated task or fabricates tried approaches",
    "- contains emotional outbursts or blame",
    "",
    "Be strict on real contradictions; allow neutral rephrasing that keeps the same meaning.",
    "Return ONLY JSON:",
    '{"faithful":true|false,"mismatches":[{"field":"goal|next_step|tried_approaches","expected":"...","actual":"...","reason":"..."}]}',
    "",
    "Original snapshot:",
    JSON.stringify({
      goal: snapshot.goal,
      tried_approaches: snapshot.tried_approaches,
      next_step: snapshot.next_step,
      ...strict,
    }),
    "",
    "Candidate handoff draft:",
    JSON.stringify(draft),
  ].join("\n");
}

export class CooldownWorkflow extends AgentWorkflow<
  CooldownAgent,
  CooldownWorkflowParams,
  { step: string; status: string; attempt?: number },
  CooldownEnv
> {
  async run(
    _event: AgentWorkflowEvent<CooldownWorkflowParams>,
    step: AgentWorkflowStep
  ): Promise<{ workflowId: string; status: string; toGeneration?: number }> {
    const workflowId = this.workflowId;

    await this.reportProgress({ step: "snapshot-state", status: "running" });

    // Step 1: Snapshot technical_state verbatim from CooldownAgent SQLite.
    const snapshot = await step.do("snapshot-state", async (): Promise<TechnicalState> => {
      const raw = await this.agent.snapshotForCooldown(workflowId);
      return JSON.parse(JSON.stringify(raw)) as TechnicalState;
    });

    // Step 2: Copy strict fields verbatim (never touched by LLM).
    const strictFields = await step.do("copy-strict-fields", async () => {
      return buildStrictSnapshotFields(snapshot);
    });

    // Step 3: Ask Llama 3.3 to write ONLY neutral goal, next_step, and tried_approaches.
    const rawDraft = await step.do("generate-neutral-draft", async () => {
      try {
        const ai = createAI({ binding: this.env.AI });
        const { text } = await generateText({
          model: ai(HANDOFF_MODEL),
          prompt: buildNeutralDraftPrompt(snapshot),
          maxOutputTokens: 400,
          temperature: 0,
        });
        const parsed = parseJsonTolerant(text);
        if (parsed.ok) {
          const validated = DraftSchema.safeParse(parsed.value);
          if (validated.success) {
            return validated.data;
          }
        }
      } catch (err) {
        console.error("[CooldownWorkflow] Draft generation failed:", err);
      }

      // Safe factual fallback derived directly from snapshot if draft call fails.
      return {
        goal: snapshot.goal,
        next_step: snapshot.next_step,
        tried_approaches: [...snapshot.tried_approaches],
      };
    });

    // Step 4: Normalize draft deterministically.
    let currentDraft = await step.do("normalize-draft", async () => {
      return normalizeHandoffDraft(rawDraft);
    });

    // Steps 5+: Check → Show User → Wait for Confirm / Edit+Recheck / Override / Cancel.
    for (let attempt = 1; attempt <= MAX_RECHECK_ATTEMPTS; attempt++) {
      await this.reportProgress({
        step: "fact-check",
        status: "running",
        attempt,
      });

      // 5a. Deterministic exact check on strict verbatim fields.
      const exactMismatches = await step.do(
        `exact-check-${attempt}`,
        async () => {
          return exactCheckStrictFields(
            buildStrictSnapshotFields(snapshot),
            strictFields
          );
        }
      );

      // 5b. Fail-closed paraphrase check on LLM-written fields (15s timeout, 1 retry, can ONLY add mismatches).
      const paraphraseResult = await step.do(
        `paraphrase-check-${attempt}`,
        async (): Promise<ParaphraseCheckOutcome> => {
          let lastError = "Paraphrase check failed";
          for (let tries = 1; tries <= PARAPHRASE_MAX_ATTEMPTS; tries++) {
            const controller = new AbortController();
            const timer = setTimeout(
              () =>
                controller.abort(
                  new Error(`Paraphrase check timed out after ${PARAPHRASE_TIMEOUT_MS}ms`)
                ),
              PARAPHRASE_TIMEOUT_MS
            );
            try {
              const ai = createAI({ binding: this.env.AI });
              const { text } = await generateText({
                model: ai(HANDOFF_MODEL),
                prompt: buildParaphraseCheckPrompt(
                  snapshot,
                  strictFields,
                  currentDraft
                ),
                maxOutputTokens: 350,
                temperature: 0,
                abortSignal: controller.signal,
              });
              const parsed = parseJsonTolerant(text);
              if (!parsed.ok) {
                lastError = "Paraphrase checker returned non-JSON output";
                continue;
              }
              const validated = ParaphraseVerdictSchema.safeParse(parsed.value);
              if (!validated.success) {
                lastError = "Paraphrase checker returned invalid schema";
                continue;
              }
              if (!validated.data.faithful) {
                const mismatches: FactCheckMismatch[] =
                  validated.data.mismatches.length > 0
                    ? validated.data.mismatches.map((m) => ({
                        field: m.field,
                        kind: "paraphrase_mismatch" as const,
                        expected: m.expected || "Consistent with snapshot",
                        actual: m.actual || "",
                        reason: m.reason,
                      }))
                    : [
                        {
                          field: "handoff_draft",
                          kind: "paraphrase_mismatch" as const,
                          expected: "Faithful summary of snapshot",
                          actual: currentDraft.goal,
                          reason:
                            "Paraphrase check flagged draft as inconsistent with snapshot.",
                        },
                      ];
                return { checked: true, mismatches };
              }
              return { checked: true, mismatches: [] };
            } catch (err) {
              lastError = err instanceof Error ? err.message : String(err);
            } finally {
              clearTimeout(timer);
            }
          }
          return {
            checked: false,
            error: lastError,
            mismatches: [],
          };
        }
      );

      // 5c. Combine results with veto invariant + fail-closed rule.
      const factCheck = await step.do(`combine-check-${attempt}`, async () => {
        return combineFactCheckResults(exactMismatches, paraphraseResult);
      });

      // 5d. Show handoff facts + check outcome to user inside CooldownAgent UI.
      await step.do(`present-handoff-${attempt}`, async () => {
        const nextStatus = factCheck.passed ? "waiting_confirmation" : "blocked";
        await this.agent.updateCooldownState({
          workflowId,
          status: nextStatus,
          attempt,
          snapshot,
          strictFields,
          draft: currentDraft,
          factCheck,
          error: null,
          updatedAt: new Date().toISOString(),
        });
        if (!factCheck.passed) {
          await this.agent.recordHandoffAudit({
            workflow_id: workflowId,
            from_generation: snapshot.generation,
            to_generation: null,
            action: "blocked",
            fact_check_status: factCheck.status,
            mismatches_json: JSON.stringify(factCheck.mismatches),
            override_reason: null,
            created_at: new Date().toISOString(),
          });
        }
      });

      await this.reportProgress({
        step: "awaiting-user",
        status: factCheck.passed ? "waiting_confirmation" : "blocked",
        attempt,
      });

      // 5e. Pause durably for user decision (confirm / edit+recheck / override / cancel).
      const decisionEvent = await step.waitForEvent<CooldownUserDecision>(
        `wait-confirmation-${attempt}`,
        {
          type: "cooldown-decision",
          timeout: "1 day",
        }
      );
      const decision = decisionEvent.payload;

      if (decision.action === "cancel") {
        await step.do(`cancel-cooldown-${attempt}`, async () => {
          await this.agent.recordHandoffAudit({
            workflow_id: workflowId,
            from_generation: snapshot.generation,
            to_generation: null,
            action: "cancelled",
            fact_check_status: factCheck.status,
            mismatches_json: JSON.stringify(factCheck.mismatches),
            override_reason: null,
            created_at: new Date().toISOString(),
          });
          await this.agent.updateCooldownState({
            workflowId,
            status: "cancelled",
            attempt,
            snapshot,
            strictFields,
            draft: currentDraft,
            factCheck,
            error: null,
            updatedAt: new Date().toISOString(),
          });
        });
        return { workflowId, status: "cancelled" };
      }

      if (decision.action === "recheck") {
        currentDraft = await step.do(`normalize-recheck-${attempt}`, async () => {
          await this.agent.recordHandoffAudit({
            workflow_id: workflowId,
            from_generation: snapshot.generation,
            to_generation: null,
            action: "recheck",
            fact_check_status: factCheck.status,
            mismatches_json: JSON.stringify(factCheck.mismatches),
            override_reason: null,
            created_at: new Date().toISOString(),
          });
          return normalizeHandoffDraft(decision.edits);
        });
        continue;
      }

      if (decision.action === "override") {
        const reason = decision.reason.trim();
        if (!reason) {
          // Never allow an unlogged/empty manual override.
          continue;
        }
        const applied = await step.do("apply-restart", async () => {
          const res = await this.agent.applyCooldownRestart({
            workflowId,
            fromGeneration: snapshot.generation,
            strictFields,
            draft: currentDraft,
            factCheckStatus: factCheck.status,
            mismatchesJson: JSON.stringify(factCheck.mismatches),
            overrideReason: reason,
          });
          return {
            alreadyApplied: res.alreadyApplied,
            fromGeneration: res.fromGeneration,
            toGeneration: res.toGeneration,
          };
        });
        return {
          workflowId,
          status: "applied",
          toGeneration: applied.toGeneration,
        };
      }

      // action === "apply": only proceed when fact check actually passed!
      if (!factCheck.passed) {
        continue;
      }

      const applied = await step.do("apply-restart", async () => {
        const res = await this.agent.applyCooldownRestart({
          workflowId,
          fromGeneration: snapshot.generation,
          strictFields,
          draft: currentDraft,
          factCheckStatus: factCheck.status,
          mismatchesJson: "[]",
          overrideReason: null,
        });
        return {
          alreadyApplied: res.alreadyApplied,
          fromGeneration: res.fromGeneration,
          toGeneration: res.toGeneration,
        };
      });

      return {
        workflowId,
        status: "applied",
        toGeneration: applied.toGeneration,
      };
    }

    await step.do("max-rechecks-exhausted", async () => {
      await this.agent.updateCooldownState({
        workflowId,
        status: "failed",
        attempt: MAX_RECHECK_ATTEMPTS,
        snapshot,
        strictFields,
        draft: currentDraft,
        factCheck: null,
        error: "Exceeded maximum re-check attempts.",
        updatedAt: new Date().toISOString(),
      });
    });

    return { workflowId, status: "failed" };
  }
}
