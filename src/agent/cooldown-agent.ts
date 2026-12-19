import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import { callable } from "agents";
import { createAI } from "agents/models/ai-sdk";
import {
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  generateText,
  streamText,
  type GenerateTextOnFinishCallback,
  type ToolSet,
  type UIMessage,
} from "ai";
import { z } from "zod";
import {
  appendHealthEvent,
  archiveChatGeneration,
  applyModelTechnicalStateUpdate,
  applyUserTechnicalStateEdit,
  ensureSchema,
  getChatArchives,
  getCurrentGeneration,
  getHealthEvents,
  getLatestHealthEvent,
  getTechnicalState,
  unlockTechnicalStateField,
  type SqlExecutor,
} from "./db";
import {
  computeHealthForTurn,
  getHealthBand,
  updateBehaviorSignalsForTurn,
} from "../shared/health-scoring";
import { parseJsonTolerant } from "../shared/tolerant-parser";
import {
  HEALTH_DISCLAIMER,
  createEmptyBehaviorSignals,
  createEmptyTechnicalState,
  createInitialHealthSnapshot,
  type ChatArchiveRecord,
  type CooldownAgentState,
  type EditableTechnicalField,
  type HealthEvent,
  type HealthSnapshot,
  type TechnicalState,
  type TechnicalStatePatch,
  type ToneLabel,
} from "../shared/types";

export const CODING_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast" as const;
export const TONE_MODEL = "@cf/meta/llama-3.2-3b-instruct" as const;
export const TONE_TIMEOUT_MS = 3000;

export interface CooldownEnv {
  AI: Ai;
  ASSETS: Fetcher;
  CooldownAgent: DurableObjectNamespace<CooldownAgent>;
}

const ToneResultSchema = z.object({
  tone: z.enum(["neutral", "frustrated", "hostile"]),
});

const TechnicalExtractionSchema = z.object({
  goal: z.string().optional(),
  relevant_code: z.record(z.string(), z.string()).optional(),
  latest_attempt: z.string().optional(),
  failing_tests: z.array(z.string()).optional(),
  constraints: z.array(z.string()).optional(),
  tried_approaches: z.array(z.string()).optional(),
  next_step: z.string().optional(),
});

function extractTextFromUIMessage(message: UIMessage | undefined): string {
  if (!message) return "";
  const parts = Array.isArray(message.parts) ? message.parts : [];
  return parts
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("\n")
    .trim();
}

function getLastUserMessageText(messages: readonly UIMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      return extractTextFromUIMessage(messages[i]);
    }
  }
  return "";
}

function formatTechnicalStateForPrompt(state: TechnicalState): string {
  const sections: string[] = [
    `Generation: ${state.generation}`,
    `Goal: ${state.goal || "(not set yet)"}`,
    `Latest attempt: ${state.latest_attempt || "(none recorded)"}`,
    `Failing tests: ${
      state.failing_tests.length > 0
        ? state.failing_tests.join("; ")
        : "(none recorded)"
    }`,
    `Constraints: ${
      state.constraints.length > 0
        ? state.constraints.join("; ")
        : "(none recorded)"
    }`,
    `Tried approaches: ${
      state.tried_approaches.length > 0
        ? state.tried_approaches.join("; ")
        : "(none recorded)"
    }`,
    `Next step: ${state.next_step || "(none recorded)"}`,
  ];

  const codeEntries = Object.entries(state.relevant_code);
  if (codeEntries.length > 0) {
    sections.push(
      `Relevant code:\n${codeEntries
        .map(([k, v]) => `- ${k}: ${v}`)
        .join("\n")}`
    );
  }

  return sections.join("\n");
}

function buildCodingSystemPrompt(state: TechnicalState): string {
  return [
    "You are cf_ai_cooldown, a calm, concise, technically rigorous debugging assistant.",
    "Focus strictly on verifiable code facts, root causes, and small, testable next steps.",
    "Do not mirror frustration or escalate tone. Acknowledge blockers matter-of-factly.",
    "Never suggest weakening or deleting tests to silence failures, and respect all stated constraints.",
    "",
    "Current verified session facts (stored separately from chat history):",
    formatTechnicalStateForPrompt(state),
  ].join("\n");
}

function buildToneClassificationPrompt(userMessage: string): string {
  return [
    "Classify the conversational tone of the user's debugging message into exactly one label:",
    '- "neutral": matter-of-fact technical question, code snippet, or normal status update',
    '- "frustrated": irritation, exasperation, repeated failure fatigue, or blunt impatience',
    '- "hostile": insults, abusive language, shouting prose, or aggressive personal attacks',
    "",
    "Ignore ALL_CAPS code identifiers (like API_URL, MAX_RETRIES), error names, logs, and code blocks.",
    'Reply with JSON only: {"tone":"neutral"|"frustrated"|"hostile"}',
    "",
    "Message:",
    userMessage.slice(0, 2000),
  ].join("\n");
}

function buildExtractionPrompt(
  current: TechnicalState,
  userMessage: string,
  assistantReply: string
): string {
  const locked =
    current.user_edited_fields.length > 0
      ? current.user_edited_fields.join(", ")
      : "(none)";

  return [
    "Extract only objective technical debugging facts from the latest user/assistant turn.",
    "Do NOT include emotions, tone descriptions, apologies, or complaints.",
    "Leave out any field you do not have new factual evidence for.",
    `Do NOT modify these user-locked fields: ${locked}`,
    "",
    "Current technical_state JSON:",
    JSON.stringify(current),
    "",
    "Latest user message:",
    userMessage.slice(0, 2500),
    "",
    "Latest assistant reply:",
    assistantReply.slice(0, 2500),
    "",
    "Return ONLY a valid JSON object matching:",
    `{
  "goal": "string (optional)",
  "relevant_code": { "filename_or_symbol": "short note or snippet" },
  "latest_attempt": "string (optional)",
  "failing_tests": ["string"],
  "constraints": ["string"],
  "tried_approaches": ["string"],
  "next_step": "string (optional)"
}`,
  ].join("\n");
}

export interface DashboardPayload {
  generation: number;
  technicalState: TechnicalState;
  health: HealthSnapshot;
  healthEvents: HealthEvent[];
  archives: ChatArchiveRecord[];
  archivesCount: number;
}

export class CooldownAgent extends AIChatAgent<CooldownEnv, CooldownAgentState> {
  initialState: CooldownAgentState = {
    generation: 1,
    technicalState: createEmptyTechnicalState(1),
    health: createInitialHealthSnapshot(1),
    archivesCount: 0,
    lastErrorSignature: null,
  };

  private get sqlDb(): SqlExecutor {
    return this.ctx.storage.sql as unknown as SqlExecutor;
  }

  async onStart(): Promise<void> {
    await super.onStart();
    this.hydrateFromSqlite();
  }

  private hydrateFromSqlite(): void {
    ensureSchema(this.sqlDb);
    const generation = getCurrentGeneration(this.sqlDb);
    const technicalState = getTechnicalState(this.sqlDb, generation);
    const latestEvent = getLatestHealthEvent(this.sqlDb, generation);
    const archives = getChatArchives(this.sqlDb);

    const behaviorSignals =
      this.state?.generation === generation &&
      this.state?.health?.behavior_signals
        ? this.state.health.behavior_signals
        : createEmptyBehaviorSignals();

    const health: HealthSnapshot = latestEvent
      ? {
          generation: latestEvent.generation,
          turn_index: latestEvent.turn_index,
          score: Math.round(latestEvent.smoothed_score),
          smoothed_score: latestEvent.smoothed_score,
          band: getHealthBand(latestEvent.smoothed_score),
          tone_label: latestEvent.tone_label,
          used_fallback: latestEvent.used_fallback === 1,
          text_clue_score: latestEvent.text_clue_score,
          behavior_score: latestEvent.behavior_score,
          raw_score: latestEvent.raw_score,
          reason: latestEvent.reason,
          disclaimer: HEALTH_DISCLAIMER,
          behavior_signals: behaviorSignals,
          updated_at: latestEvent.created_at,
        }
      : createInitialHealthSnapshot(generation);

    this.setState({
      generation,
      technicalState,
      health,
      archivesCount: archives.length,
      lastErrorSignature:
        this.state?.generation === generation
          ? (this.state?.lastErrorSignature ?? null)
          : null,
    });
  }

  private async classifyToneWithTimeout(
    userMessage: string
  ): Promise<{ toneLabel: ToneLabel | null; usedFallback: boolean }> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error("Tone classifier timed out after 3000ms"));
    }, TONE_TIMEOUT_MS);

    try {
      const ai = createAI({ binding: this.env.AI });
      const { text } = await generateText({
        model: ai(TONE_MODEL),
        prompt: buildToneClassificationPrompt(userMessage),
        maxOutputTokens: 48,
        temperature: 0,
        abortSignal: controller.signal,
      });

      const parsed = parseJsonTolerant(text);
      if (!parsed.ok) {
        return { toneLabel: null, usedFallback: true };
      }

      const validated = ToneResultSchema.safeParse(parsed.value);
      if (!validated.success) {
        return { toneLabel: null, usedFallback: true };
      }

      return { toneLabel: validated.data.tone, usedFallback: false };
    } catch {
      return { toneLabel: null, usedFallback: true };
    } finally {
      clearTimeout(timer);
    }
  }

  private async recordTurnHealth(
    generation: number,
    userMessage: string
  ): Promise<void> {
    try {
      ensureSchema(this.sqlDb);
      const latestEvent = getLatestHealthEvent(this.sqlDb, generation);
      const nextTurnIndex = latestEvent ? latestEvent.turn_index + 1 : 1;
      const previousSmoothed = latestEvent ? latestEvent.smoothed_score : null;

      const previousSignals =
        this.state?.generation === generation &&
        this.state?.health?.behavior_signals
          ? this.state.health.behavior_signals
          : createEmptyBehaviorSignals();
      const previousErrorSig =
        this.state?.generation === generation
          ? (this.state?.lastErrorSignature ?? null)
          : null;

      const behaviorResult = updateBehaviorSignalsForTurn({
        message: userMessage,
        previousSignals,
        lastErrorSignature: previousErrorSig,
      });

      const { toneLabel, usedFallback } =
        await this.classifyToneWithTimeout(userMessage);

      const { snapshot } = computeHealthForTurn({
        generation,
        turnIndex: nextTurnIndex,
        message: userMessage,
        toneLabel,
        usedFallback,
        behaviorSignals: behaviorResult.signals,
        previousSmoothedScore: previousSmoothed,
      });

      appendHealthEvent(this.sqlDb, {
        generation: snapshot.generation,
        turn_index: snapshot.turn_index,
        tone_label: snapshot.tone_label,
        used_fallback: snapshot.used_fallback ? 1 : 0,
        text_clue_score: snapshot.text_clue_score,
        behavior_score: snapshot.behavior_score,
        raw_score: snapshot.raw_score,
        smoothed_score: snapshot.smoothed_score,
        reason: snapshot.reason,
        created_at: snapshot.updated_at,
      });

      const technicalState = getTechnicalState(this.sqlDb, generation);
      const archives = getChatArchives(this.sqlDb);

      this.setState({
        generation,
        technicalState,
        health: snapshot,
        archivesCount: archives.length,
        lastErrorSignature: behaviorResult.errorSignature,
      });
    } catch (err) {
      console.error("[CooldownAgent] Failed to record turn health:", err);
    }
  }

  private async extractTechnicalStateAsync(
    generation: number,
    userMessage: string,
    assistantReply: string
  ): Promise<void> {
    try {
      ensureSchema(this.sqlDb);
      const current = getTechnicalState(this.sqlDb, generation);
      const ai = createAI({ binding: this.env.AI });

      const { text } = await generateText({
        model: ai(CODING_MODEL),
        prompt: buildExtractionPrompt(current, userMessage, assistantReply),
        maxOutputTokens: 512,
        temperature: 0,
      });

      const parsed = parseJsonTolerant(text);
      if (!parsed.ok) return;

      const validated = TechnicalExtractionSchema.safeParse(parsed.value);
      if (!validated.success) return;

      const updated = applyModelTechnicalStateUpdate(
        this.sqlDb,
        generation,
        validated.data
      );

      this.setState({
        ...this.state,
        generation,
        technicalState: updated,
      });
    } catch (err) {
      console.error(
        "[CooldownAgent] Background technical_state extraction failed:",
        err
      );
    }
  }

  async onChatMessage(
    onFinish: GenerateTextOnFinishCallback<ToolSet>,
    options?: OnChatMessageOptions
  ): Promise<Response> {
    ensureSchema(this.sqlDb);
    const generation = getCurrentGeneration(this.sqlDb);
    const technicalState = getTechnicalState(this.sqlDb, generation);
    const latestUserText = getLastUserMessageText(this.messages);

    if (latestUserText) {
      this.ctx.waitUntil(this.recordTurnHealth(generation, latestUserText));
    }

    const system = buildCodingSystemPrompt(technicalState);

    try {
      const ai = createAI({ binding: this.env.AI });
      const result = streamText({
        model: ai(CODING_MODEL),
        system,
        messages: await convertToModelMessages(this.messages),
        abortSignal: options?.abortSignal,
        onFinish: async (event) => {
          if (latestUserText && event.text.trim()) {
            this.ctx.waitUntil(
              this.extractTechnicalStateAsync(
                generation,
                latestUserText,
                event.text
              )
            );
          }
          await onFinish(event);
        },
      });

      return result.toUIMessageStreamResponse({
        onError: (err) => {
          const message = err instanceof Error ? err.message : String(err);
          return (
            `Unable to reach Workers AI (${CODING_MODEL}): ${message}. ` +
            `Run \`npx wrangler login\` for live Llama 3.3 streaming. ` +
            `Health Meter and Session Facts SQLite tables remain active locally.`
          );
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const stream = createUIMessageStream({
        execute: ({ writer }) => {
          const textId = `err-${Date.now()}`;
          writer.write({ type: "text-start", id: textId });
          writer.write({
            type: "text-delta",
            id: textId,
            delta:
              `Unable to reach Workers AI (${CODING_MODEL}): ${message}\n\n` +
              `Your Health Meter and Session Facts SQLite tables remain active locally.`,
          });
          writer.write({ type: "text-end", id: textId });
        },
      });
      return createUIMessageStreamResponse({ stream });
    }
  }

  async getDashboardState(): Promise<DashboardPayload> {
    ensureSchema(this.sqlDb);
    const generation = getCurrentGeneration(this.sqlDb);
    const technicalState = getTechnicalState(this.sqlDb, generation);
    const healthEvents = getHealthEvents(this.sqlDb, generation);
    const archives = getChatArchives(this.sqlDb);
    return {
      generation,
      technicalState,
      health: this.state?.health ?? createInitialHealthSnapshot(generation),
      healthEvents,
      archives,
      archivesCount: archives.length,
    };
  }

  async saveTechnicalStateEdits(
    patch: TechnicalStatePatch
  ): Promise<TechnicalState> {
    ensureSchema(this.sqlDb);
    const generation = getCurrentGeneration(this.sqlDb);
    const updated = applyUserTechnicalStateEdit(
      this.sqlDb,
      generation,
      patch
    );
    this.setState({
      ...this.state,
      generation,
      technicalState: updated,
    });
    return updated;
  }

  async unlockTechnicalField(
    field: EditableTechnicalField
  ): Promise<TechnicalState> {
    ensureSchema(this.sqlDb);
    const generation = getCurrentGeneration(this.sqlDb);
    const updated = unlockTechnicalStateField(this.sqlDb, generation, field);
    this.setState({
      ...this.state,
      generation,
      technicalState: updated,
    });
    return updated;
  }

  async archiveCurrentGeneration(): Promise<ChatArchiveRecord> {
    ensureSchema(this.sqlDb);
    const generation = getCurrentGeneration(this.sqlDb);
    const record = archiveChatGeneration(
      this.sqlDb,
      generation,
      JSON.stringify(this.messages ?? [])
    );
    const archives = getChatArchives(this.sqlDb);
    this.setState({
      ...this.state,
      generation,
      archivesCount: archives.length,
    });
    return record;
  }

  async getArchives(): Promise<ChatArchiveRecord[]> {
    ensureSchema(this.sqlDb);
    return getChatArchives(this.sqlDb);
  }

  async getHealthHistory(generation?: number): Promise<HealthEvent[]> {
    ensureSchema(this.sqlDb);
    return getHealthEvents(this.sqlDb, generation);
  }
}

// Register RPC methods using agents' callable() metadata without emitting TC39
// decorator syntax (which Vite 8 / workerd does not transform natively).
const registerCallable = callable();
for (const methodName of [
  "getDashboardState",
  "saveTechnicalStateEdits",
  "unlockTechnicalField",
  "archiveCurrentGeneration",
  "getArchives",
  "getHealthHistory",
] as const) {
  const fn = CooldownAgent.prototype[methodName];
  registerCallable(
    fn as unknown as (this: CooldownAgent, ...args: unknown[]) => unknown,
    {
      kind: "method",
      name: methodName,
      static: false,
      private: false,
      access: {
        has: (obj: object) => methodName in obj,
        get: (obj: object) =>
          (obj as unknown as Record<string, unknown>)[methodName],
      },
      addInitializer: () => {},
      metadata: {},
    } as ClassMethodDecoratorContext
  );
}
