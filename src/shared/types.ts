import type { VoiceBaseline, VoiceSignalLabel } from "./voice-signal";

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
  voice_label?: VoiceSignalLabel;
  voice_ratio?: number | null;
  voice_score?: number;
  updated_at: string;
}

export interface ChatArchiveRecord {
  generation: number;
  messages_json: string;
  archived_at: string;
}

/* ── Stage 3: Untrusted Constraint Confirmation ── */

export interface PendingConstraintProposal {
  id: string;
  text: string;
  source_excerpt: string;
  suspicious: boolean;
  suspicious_reason: string | null;
  status: "pending" | "confirmed" | "dismissed";
  created_at: string;
}

/* ── Stage 3: Pressure Guard ── */

export type GuardAction = "edit" | "create" | "delete" | "rename";

export type GuardRuleCode =
  | "test_file_delete"
  | "test_file_rename"
  | "test_file_edit"
  | "shell_touches_tests"
  | "test_config_edit"
  | "assertion_removed"
  | "weakened_assert"
  | "early_return_skip"
  | "test_marker_added"
  | "commented_out_assert"
  | "outside_allowed_files"
  | "new_dependency"
  | "new_import"
  | "bypass_flag"
  | "constraint_violation"
  | "llm_second_opinion";

export type GuardFlagSeverity = "hard" | "soft";

export interface GuardFlag {
  code: GuardRuleCode;
  severity: GuardFlagSeverity;
  reason: string;
  evidence?: string;
}

export type GuardOutcome = "allow" | "warning" | "needs_approval";

export interface CodeChangeProposal {
  filePath: string;
  action: GuardAction;
  newPath?: string;
  diffOrContent: string;
  command?: string;
  summary: string;
}

export interface GuardEvaluation {
  outcome: GuardOutcome;
  flags: GuardFlag[];
  summary: string;
  needsLlmSecondOpinion: boolean;
  llmSecondOpinion?: string | null;
}

export type GuardDecisionStatus =
  | "auto_allowed"
  | "warning_shown"
  | "pending_approval"
  | "approved"
  | "rejected";

export interface GuardDecisionRecord {
  id?: number;
  tool_call_id: string;
  generation: number;
  file_path: string;
  action: GuardAction;
  outcome: GuardOutcome;
  decision: GuardDecisionStatus;
  flags_json: string;
  reason: string;
  created_at: string;
  updated_at: string;
}

/* ── Stage 3: Cooldown Workflow, Normalizer & Fact Checker ── */

export interface StrictSnapshotFields {
  relevant_code: Record<string, string>;
  failing_tests: string[];
  constraints: string[];
  latest_attempt: string;
}

export interface HandoffDraft {
  goal: string;
  next_step: string;
  tried_approaches: string[];
}

export interface FactCheckMismatch {
  field: string;
  kind: "exact_mismatch" | "paraphrase_mismatch" | "unverified";
  expected: string;
  actual: string;
  reason: string;
}

export type FactCheckStatus = "passed" | "blocked" | "could_not_verify";

export interface FactCheckResult {
  passed: boolean;
  blocked: boolean;
  status: FactCheckStatus;
  mismatches: FactCheckMismatch[];
  paraphraseChecked: boolean;
}

export type CooldownStatus =
  | "idle"
  | "running"
  | "waiting_confirmation"
  | "blocked"
  | "applied"
  | "cancelled"
  | "failed";

export interface CooldownSessionState {
  workflowId: string | null;
  status: CooldownStatus;
  attempt: number;
  snapshot: TechnicalState | null;
  strictFields: StrictSnapshotFields | null;
  draft: HandoffDraft | null;
  factCheck: FactCheckResult | null;
  error: string | null;
  updatedAt: string;
}

export type CooldownUserDecision =
  | { action: "apply" }
  | { action: "recheck"; edits: HandoffDraft }
  | { action: "override"; reason: string }
  | { action: "cancel" };

export type HandoffAuditAction =
  | "applied"
  | "blocked"
  | "recheck"
  | "manual_override"
  | "cancelled";

export interface HandoffAuditRecord {
  id?: number;
  workflow_id: string;
  from_generation: number;
  to_generation: number | null;
  action: HandoffAuditAction;
  fact_check_status: FactCheckStatus | null;
  mismatches_json: string;
  override_reason: string | null;
  created_at: string;
}

export interface CooldownAgentState {
  generation: number;
  technicalState: TechnicalState;
  health: HealthSnapshot;
  archivesCount: number;
  lastErrorSignature: string | null;
  pendingConstraints: PendingConstraintProposal[];
  cooldown: CooldownSessionState;
  recentGuardDecisions: GuardDecisionRecord[];
  recentHandoffAudits: HandoffAuditRecord[];
  allowedFiles: string[];
  voiceBaseline: VoiceBaseline;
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

export function createIdleCooldownState(): CooldownSessionState {
  return {
    workflowId: null,
    status: "idle",
    attempt: 0,
    snapshot: null,
    strictFields: null,
    draft: null,
    factCheck: null,
    error: null,
    updatedAt: new Date().toISOString(),
  };
}
