export type EditableTechnicalField =
  | "goal"
  | "relevant_code"
  | "latest_attempt"
  | "failing_tests"
  | "constraints"
  | "tried_approaches"
  | "next_step";

export const EDITABLE_TECHNICAL_FIELDS: readonly EditableTechnicalField[] = [
  "goal",
  "relevant_code",
  "latest_attempt",
  "failing_tests",
  "constraints",
  "tried_approaches",
  "next_step",
] as const;

export interface TechnicalState {
  generation: number;
  goal: string;
  relevant_code: Record<string, string>;
  latest_attempt: string;
  failing_tests: string[];
  constraints: string[];
  tried_approaches: string[];
  next_step: string;
  user_edited_fields: EditableTechnicalField[];
  updated_at: string;
}

export type TechnicalStatePatch = Partial<
  Pick<TechnicalState, EditableTechnicalField>
>;

export type ToneLabel = "neutral" | "frustrated" | "hostile" | "unknown";

export type HealthBand = "calm" | "elevated" | "high";

export const HEALTH_DISCLAIMER =
  "Measures conversation signals, not emotions." as const;

export interface BehaviorSignals {
  repeated_same_error_count: number;
  rejected_suggestions_count: number;
  consecutive_failed_attempts: number;
}

export interface HealthEvent {
  id?: number;
  generation: number;
  turn_index: number;
  tone_label: ToneLabel;
  used_fallback: 0 | 1;
  text_clue_score: number;
  behavior_score: number;
  raw_score: number;
  smoothed_score: number;
  reason: string;
  created_at: string;
}

export interface HealthSnapshot {
  generation: number;
  turn_index: number;
  score: number;
  smoothed_score: number;
  band: HealthBand;
  tone_label: ToneLabel;
  used_fallback: boolean;
  text_clue_score: number;
  behavior_score: number;
  raw_score: number;
  reason: string;
  disclaimer: typeof HEALTH_DISCLAIMER;
  behavior_signals: BehaviorSignals;
  updated_at: string;
}

export interface ChatArchiveRecord {
  generation: number;
  messages_json: string;
  archived_at: string;
}

export interface CooldownAgentState {
  generation: number;
  technicalState: TechnicalState;
  health: HealthSnapshot;
  archivesCount: number;
  lastErrorSignature: string | null;
}

export function createEmptyTechnicalState(generation = 1): TechnicalState {
  return {
    generation,
    goal: "",
    relevant_code: {},
    latest_attempt: "",
    failing_tests: [],
    constraints: [],
    tried_approaches: [],
    next_step: "",
    user_edited_fields: [],
    updated_at: new Date().toISOString(),
  };
}

export function createEmptyBehaviorSignals(): BehaviorSignals {
  return {
    repeated_same_error_count: 0,
    rejected_suggestions_count: 0,
    consecutive_failed_attempts: 0,
  };
}

export function createInitialHealthSnapshot(generation = 1): HealthSnapshot {
  return {
    generation,
    turn_index: 0,
    score: 0,
    smoothed_score: 0,
    band: "calm",
    tone_label: "neutral",
    used_fallback: false,
    text_clue_score: 0,
    behavior_score: 0,
    raw_score: 0,
    reason: "Session started — no friction signals yet.",
    disclaimer: HEALTH_DISCLAIMER,
    behavior_signals: createEmptyBehaviorSignals(),
    updated_at: new Date().toISOString(),
  };
}
