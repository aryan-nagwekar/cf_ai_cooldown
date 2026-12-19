import { filterValidCodeSnippets } from "../shared/normalizer";
import {
  EDITABLE_TECHNICAL_FIELDS,
  createEmptyTechnicalState,
  type ChatArchiveRecord,
  type EditableTechnicalField,
  type FactCheckStatus,
  type GuardAction,
  type GuardDecisionRecord,
  type GuardDecisionStatus,
  type GuardOutcome,
  type HandoffAuditAction,
  type HandoffAuditRecord,
  type HandoffDraft,
  type HealthEvent,
  type PendingConstraintProposal,
  type StrictSnapshotFields,
  type TechnicalState,
  type TechnicalStatePatch,
  type ToneLabel,
} from "../shared/types";

/**
 * Minimal SQLite execution surface shared by Cloudflare Durable Object `SqlStorage`
 * and Node's built-in `node:sqlite` test adapter.
 */
export interface SqlCursor {
  toArray(): Record<string, unknown>[];
}

export interface SqlExecutor {
  exec(query: string, ...bindings: unknown[]): SqlCursor;
}

export function ensureSchema(sql: SqlExecutor): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS technical_state (
      generation INTEGER PRIMARY KEY,
      goal TEXT NOT NULL DEFAULT '',
      relevant_code TEXT NOT NULL DEFAULT '{}',
      latest_attempt TEXT NOT NULL DEFAULT '',
      failing_tests TEXT NOT NULL DEFAULT '[]',
      constraints TEXT NOT NULL DEFAULT '[]',
      tried_approaches TEXT NOT NULL DEFAULT '[]',
      next_step TEXT NOT NULL DEFAULT '',
      user_edited_fields TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    )
  `);

  sql.exec(`
    CREATE TABLE IF NOT EXISTS health_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      generation INTEGER NOT NULL,
      turn_index INTEGER NOT NULL,
      tone_label TEXT NOT NULL,
      used_fallback INTEGER NOT NULL,
      text_clue_score REAL NOT NULL,
      behavior_score REAL NOT NULL,
      raw_score REAL NOT NULL,
      smoothed_score REAL NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);

  sql.exec(`
    CREATE INDEX IF NOT EXISTS idx_health_events_gen_turn
    ON health_events (generation, turn_index)
  `);

  sql.exec(`
    CREATE TABLE IF NOT EXISTS chat_archives (
      generation INTEGER PRIMARY KEY,
      messages_json TEXT NOT NULL,
      archived_at TEXT NOT NULL
    )
  `);

  sql.exec(`
    CREATE TABLE IF NOT EXISTS guard_decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tool_call_id TEXT NOT NULL UNIQUE,
      generation INTEGER NOT NULL,
      file_path TEXT NOT NULL,
      action TEXT NOT NULL,
      outcome TEXT NOT NULL,
      decision TEXT NOT NULL,
      flags_json TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);

  sql.exec(`
    CREATE TABLE IF NOT EXISTS handoff_audits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workflow_id TEXT NOT NULL,
      from_generation INTEGER NOT NULL,
      to_generation INTEGER,
      action TEXT NOT NULL,
      fact_check_status TEXT,
      mismatches_json TEXT NOT NULL DEFAULT '[]',
      override_reason TEXT,
      created_at TEXT NOT NULL
    )
  `);

  sql.exec(`
    CREATE TABLE IF NOT EXISTS applied_restarts (
      workflow_id TEXT PRIMARY KEY,
      from_generation INTEGER NOT NULL,
      to_generation INTEGER NOT NULL,
      applied_at TEXT NOT NULL
    )
  `);

  sql.exec(`
    CREATE TABLE IF NOT EXISTS pending_constraints (
      id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      source_excerpt TEXT NOT NULL,
      suspicious INTEGER NOT NULL DEFAULT 0,
      suspicious_reason TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL
    )
  `);

  sql.exec(`
    CREATE TABLE IF NOT EXISTS rate_limit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    )
  `);
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = k.trim();
    if (!key || typeof v !== "string") continue;
    const val = v.trim();
    if (val) out[key] = val;
  }
  return out;
}

function normalizeEditedFields(value: unknown): EditableTechnicalField[] {
  if (!Array.isArray(value)) return [];
  const allowed = new Set<string>(EDITABLE_TECHNICAL_FIELDS);
  const seen = new Set<EditableTechnicalField>();
  const out: EditableTechnicalField[] = [];
  for (const item of value) {
    if (typeof item === "string" && allowed.has(item)) {
      const typed = item as EditableTechnicalField;
      if (!seen.has(typed)) {
        seen.add(typed);
        out.push(typed);
      }
    }
  }
  return out;
}

function mergeUniqueStrings(existing: string[], incoming: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of [...existing, ...incoming]) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function rowToTechnicalState(row: Record<string, unknown>): TechnicalState {
  return {
    generation: Number(row.generation ?? 1),
    goal: typeof row.goal === "string" ? row.goal : "",
    relevant_code: normalizeStringRecord(safeJsonParse(row.relevant_code, {})),
    latest_attempt:
      typeof row.latest_attempt === "string" ? row.latest_attempt : "",
    failing_tests: normalizeStringArray(safeJsonParse(row.failing_tests, [])),
    constraints: normalizeStringArray(safeJsonParse(row.constraints, [])),
    tried_approaches: normalizeStringArray(
      safeJsonParse(row.tried_approaches, [])
    ),
    next_step: typeof row.next_step === "string" ? row.next_step : "",
    user_edited_fields: normalizeEditedFields(
      safeJsonParse(row.user_edited_fields, [])
    ),
    updated_at:
      typeof row.updated_at === "string"
        ? row.updated_at
        : new Date().toISOString(),
  };
}

function persistTechnicalState(sql: SqlExecutor, state: TechnicalState): void {
  sql.exec(
    `
    INSERT INTO technical_state (
      generation,
      goal,
      relevant_code,
      latest_attempt,
      failing_tests,
      constraints,
      tried_approaches,
      next_step,
      user_edited_fields,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(generation) DO UPDATE SET
      goal = excluded.goal,
      relevant_code = excluded.relevant_code,
      latest_attempt = excluded.latest_attempt,
      failing_tests = excluded.failing_tests,
      constraints = excluded.constraints,
      tried_approaches = excluded.tried_approaches,
      next_step = excluded.next_step,
      user_edited_fields = excluded.user_edited_fields,
      updated_at = excluded.updated_at
    `,
    state.generation,
    state.goal,
    JSON.stringify(state.relevant_code),
    state.latest_attempt,
    JSON.stringify(state.failing_tests),
    JSON.stringify(state.constraints),
    JSON.stringify(state.tried_approaches),
    state.next_step,
    JSON.stringify(state.user_edited_fields),
    state.updated_at
  );
}

export function getCurrentGeneration(sql: SqlExecutor): number {
  const row = sql
    .exec(
      `
      SELECT MAX(gen) AS max_gen FROM (
        SELECT MAX(generation) AS gen FROM technical_state
        UNION ALL
        SELECT MAX(generation) AS gen FROM health_events
        UNION ALL
        SELECT MAX(generation) AS gen FROM chat_archives
      )
      `
    )
    .toArray()[0];

  const maxGen = Number(row?.max_gen ?? 0);
  return maxGen >= 1 ? maxGen : 1;
}

export function getTechnicalState(
  sql: SqlExecutor,
  generation: number,
  now = new Date().toISOString()
): TechnicalState {
  const rows = sql
    .exec(
      `SELECT * FROM technical_state WHERE generation = ? LIMIT 1`,
      generation
    )
    .toArray();

  if (rows.length > 0) {
    return rowToTechnicalState(rows[0]);
  }

  const initial: TechnicalState = {
    ...createEmptyTechnicalState(generation),
    updated_at: now,
  };
  persistTechnicalState(sql, initial);
  return initial;
}

/**
 * Applies background model-extracted updates to `technical_state`.
 * Enforces strict user-edit precedence: any field listed in `user_edited_fields`
 * is NEVER overwritten by model extraction.
 */
export function applyModelTechnicalStateUpdate(
  sql: SqlExecutor,
  generation: number,
  patch: TechnicalStatePatch,
  now = new Date().toISOString()
): TechnicalState {
  const current = getTechnicalState(sql, generation, now);
  const locked = new Set<EditableTechnicalField>(current.user_edited_fields);
  const next: TechnicalState = {
    ...current,
    relevant_code: { ...current.relevant_code },
    failing_tests: [...current.failing_tests],
    constraints: [...current.constraints],
    tried_approaches: [...current.tried_approaches],
    user_edited_fields: [...current.user_edited_fields],
  };

  let changed = false;

  if (
    !locked.has("goal") &&
    typeof patch.goal === "string" &&
    patch.goal.trim().length > 0 &&
    patch.goal.trim() !== current.goal
  ) {
    next.goal = patch.goal.trim();
    changed = true;
  }

  if (!locked.has("relevant_code") && patch.relevant_code) {
    // Pre-Stage-3 fix (2): only accept concrete code snippets from model
    // extraction (reject prose-only descriptions).
    const incoming = filterValidCodeSnippets(
      normalizeStringRecord(patch.relevant_code)
    );
    if (Object.keys(incoming).length > 0) {
      const merged = { ...current.relevant_code, ...incoming };
      if (JSON.stringify(merged) !== JSON.stringify(current.relevant_code)) {
        next.relevant_code = merged;
        changed = true;
      }
    }
  }

  if (
    !locked.has("latest_attempt") &&
    typeof patch.latest_attempt === "string" &&
    patch.latest_attempt.trim().length > 0 &&
    patch.latest_attempt.trim() !== current.latest_attempt
  ) {
    next.latest_attempt = patch.latest_attempt.trim();
    changed = true;
  }

  if (!locked.has("failing_tests") && Array.isArray(patch.failing_tests)) {
    const incoming = normalizeStringArray(patch.failing_tests);
    if (incoming.length > 0) {
      const merged = mergeUniqueStrings(current.failing_tests, incoming);
      if (JSON.stringify(merged) !== JSON.stringify(current.failing_tests)) {
        next.failing_tests = merged;
        changed = true;
      }
    }
  }

  // Stage 3 invariant: untrusted chat extraction must NEVER silently write
  // into `constraints`. Candidate constraints are routed to `pending_constraints`
  // for explicit user confirmation instead.

  if (
    !locked.has("tried_approaches") &&
    Array.isArray(patch.tried_approaches)
  ) {
    const incoming = normalizeStringArray(patch.tried_approaches);
    if (incoming.length > 0) {
      const merged = mergeUniqueStrings(current.tried_approaches, incoming);
      if (
        JSON.stringify(merged) !== JSON.stringify(current.tried_approaches)
      ) {
        next.tried_approaches = merged;
        changed = true;
      }
    }
  }

  if (
    !locked.has("next_step") &&
    typeof patch.next_step === "string" &&
    patch.next_step.trim().length > 0 &&
    patch.next_step.trim() !== current.next_step
  ) {
    next.next_step = patch.next_step.trim();
    changed = true;
  }

  if (!changed) {
    return current;
  }

  next.updated_at = now;
  persistTechnicalState(sql, next);
  return next;
}

/**
 * Applies an explicit user edit to `technical_state` and records every edited
 * field in `user_edited_fields` so background model extraction will never overwrite it.
 */
export function applyUserTechnicalStateEdit(
  sql: SqlExecutor,
  generation: number,
  patch: TechnicalStatePatch,
  now = new Date().toISOString()
): TechnicalState {
  const current = getTechnicalState(sql, generation, now);
  const editedSet = new Set<EditableTechnicalField>(current.user_edited_fields);
  const next: TechnicalState = {
    ...current,
    relevant_code: { ...current.relevant_code },
    failing_tests: [...current.failing_tests],
    constraints: [...current.constraints],
    tried_approaches: [...current.tried_approaches],
  };

  if (Object.prototype.hasOwnProperty.call(patch, "goal")) {
    next.goal = typeof patch.goal === "string" ? patch.goal.trim() : "";
    editedSet.add("goal");
  }

  if (Object.prototype.hasOwnProperty.call(patch, "relevant_code")) {
    next.relevant_code = normalizeStringRecord(patch.relevant_code);
    editedSet.add("relevant_code");
  }

  if (Object.prototype.hasOwnProperty.call(patch, "latest_attempt")) {
    next.latest_attempt =
      typeof patch.latest_attempt === "string"
        ? patch.latest_attempt.trim()
        : "";
    editedSet.add("latest_attempt");
  }

  if (Object.prototype.hasOwnProperty.call(patch, "failing_tests")) {
    next.failing_tests = normalizeStringArray(patch.failing_tests);
    editedSet.add("failing_tests");
  }

  if (Object.prototype.hasOwnProperty.call(patch, "constraints")) {
    next.constraints = normalizeStringArray(patch.constraints);
    editedSet.add("constraints");
  }

  if (Object.prototype.hasOwnProperty.call(patch, "tried_approaches")) {
    next.tried_approaches = normalizeStringArray(patch.tried_approaches);
    editedSet.add("tried_approaches");
  }

  if (Object.prototype.hasOwnProperty.call(patch, "next_step")) {
    next.next_step =
      typeof patch.next_step === "string" ? patch.next_step.trim() : "";
    editedSet.add("next_step");
  }

  next.user_edited_fields = Array.from(editedSet);
  next.updated_at = now;
  persistTechnicalState(sql, next);
  return next;
}

export function unlockTechnicalStateField(
  sql: SqlExecutor,
  generation: number,
  field: EditableTechnicalField,
  now = new Date().toISOString()
): TechnicalState {
  const current = getTechnicalState(sql, generation, now);
  const next: TechnicalState = {
    ...current,
    user_edited_fields: current.user_edited_fields.filter((f) => f !== field),
    updated_at: now,
  };
  persistTechnicalState(sql, next);
  return next;
}

function rowToHealthEvent(row: Record<string, unknown>): HealthEvent {
  const rawTone = row.tone_label;
  const toneLabel: ToneLabel =
    rawTone === "frustrated" ||
    rawTone === "hostile" ||
    rawTone === "unknown"
      ? rawTone
      : "neutral";
  return {
    id: row.id !== undefined ? Number(row.id) : undefined,
    generation: Number(row.generation ?? 1),
    turn_index: Number(row.turn_index ?? 0),
    tone_label: toneLabel,
    used_fallback: Number(row.used_fallback ?? 0) === 1 ? 1 : 0,
    text_clue_score: Number(row.text_clue_score ?? 0),
    behavior_score: Number(row.behavior_score ?? 0),
    raw_score: Number(row.raw_score ?? 0),
    smoothed_score: Number(row.smoothed_score ?? 0),
    reason: typeof row.reason === "string" ? row.reason : "",
    created_at:
      typeof row.created_at === "string"
        ? row.created_at
        : new Date().toISOString(),
  };
}

/**
 * Append-only insert into `health_events`.
 */
export function appendHealthEvent(
  sql: SqlExecutor,
  event: Omit<HealthEvent, "id">
): HealthEvent {
  sql.exec(
    `
    INSERT INTO health_events (
      generation,
      turn_index,
      tone_label,
      used_fallback,
      text_clue_score,
      behavior_score,
      raw_score,
      smoothed_score,
      reason,
      created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    event.generation,
    event.turn_index,
    event.tone_label,
    event.used_fallback,
    event.text_clue_score,
    event.behavior_score,
    event.raw_score,
    event.smoothed_score,
    event.reason,
    event.created_at
  );

  const inserted = sql
    .exec(
      `
      SELECT * FROM health_events
      WHERE generation = ? AND turn_index = ?
      ORDER BY id DESC
      LIMIT 1
      `,
      event.generation,
      event.turn_index
    )
    .toArray()[0];

  return inserted ? rowToHealthEvent(inserted) : { ...event };
}

export function getHealthEvents(
  sql: SqlExecutor,
  generation?: number
): HealthEvent[] {
  const rows =
    typeof generation === "number"
      ? sql
          .exec(
            `SELECT * FROM health_events WHERE generation = ? ORDER BY turn_index ASC, id ASC`,
            generation
          )
          .toArray()
      : sql
          .exec(
            `SELECT * FROM health_events ORDER BY generation ASC, turn_index ASC, id ASC`
          )
          .toArray();

  return rows.map(rowToHealthEvent);
}

export function getLatestHealthEvent(
  sql: SqlExecutor,
  generation: number
): HealthEvent | null {
  const rows = sql
    .exec(
      `SELECT * FROM health_events WHERE generation = ? ORDER BY turn_index DESC, id DESC LIMIT 1`,
      generation
    )
    .toArray();

  return rows.length > 0 ? rowToHealthEvent(rows[0]) : null;
}

/**
 * Stores a generation's full chat transcript in `chat_archives`.
 * Never deletes prior generations.
 */
export function archiveChatGeneration(
  sql: SqlExecutor,
  generation: number,
  messagesJson: string,
  now = new Date().toISOString()
): ChatArchiveRecord {
  sql.exec(
    `
    INSERT INTO chat_archives (generation, messages_json, archived_at)
    VALUES (?, ?, ?)
    ON CONFLICT(generation) DO UPDATE SET
      messages_json = excluded.messages_json,
      archived_at = excluded.archived_at
    `,
    generation,
    messagesJson,
    now
  );

  return {
    generation,
    messages_json: messagesJson,
    archived_at: now,
  };
}

export function getChatArchives(sql: SqlExecutor): ChatArchiveRecord[] {
  return sql
    .exec(`SELECT * FROM chat_archives ORDER BY generation ASC`)
    .toArray()
    .map((row) => ({
      generation: Number(row.generation ?? 1),
      messages_json:
        typeof row.messages_json === "string" ? row.messages_json : "[]",
      archived_at:
        typeof row.archived_at === "string"
          ? row.archived_at
          : new Date().toISOString(),
    }));
}

export function getChatArchive(
  sql: SqlExecutor,
  generation: number
): ChatArchiveRecord | null {
  const rows = sql
    .exec(
      `SELECT * FROM chat_archives WHERE generation = ? LIMIT 1`,
      generation
    )
    .toArray();

  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    generation: Number(row.generation ?? generation),
    messages_json:
      typeof row.messages_json === "string" ? row.messages_json : "[]",
    archived_at:
      typeof row.archived_at === "string"
        ? row.archived_at
        : new Date().toISOString(),
  };
}

/* ── Stage 3: Guard Decisions ── */

function rowToGuardDecision(row: Record<string, unknown>): GuardDecisionRecord {
  return {
    id: row.id !== undefined ? Number(row.id) : undefined,
    tool_call_id: String(row.tool_call_id ?? ""),
    generation: Number(row.generation ?? 1),
    file_path: String(row.file_path ?? ""),
    action: String(row.action ?? "edit") as GuardAction,
    outcome: String(row.outcome ?? "allow") as GuardOutcome,
    decision: String(row.decision ?? "auto_allowed") as GuardDecisionStatus,
    flags_json: String(row.flags_json ?? "[]"),
    reason: String(row.reason ?? ""),
    created_at: String(row.created_at ?? new Date().toISOString()),
    updated_at: String(row.updated_at ?? new Date().toISOString()),
  };
}

export function upsertGuardDecision(
  sql: SqlExecutor,
  entry: Omit<GuardDecisionRecord, "id" | "updated_at"> & { updated_at?: string }
): GuardDecisionRecord {
  const updatedAt = entry.updated_at ?? entry.created_at;
  sql.exec(
    `
    INSERT INTO guard_decisions (
      tool_call_id,
      generation,
      file_path,
      action,
      outcome,
      decision,
      flags_json,
      reason,
      created_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(tool_call_id) DO UPDATE SET
      decision = CASE
        WHEN guard_decisions.decision IN ('approved', 'rejected')
          AND excluded.decision = 'pending_approval'
        THEN guard_decisions.decision
        ELSE excluded.decision
      END,
      reason = CASE
        WHEN excluded.reason != '' THEN excluded.reason
        ELSE guard_decisions.reason
      END,
      updated_at = excluded.updated_at
    `,
    entry.tool_call_id,
    entry.generation,
    entry.file_path,
    entry.action,
    entry.outcome,
    entry.decision,
    entry.flags_json,
    entry.reason,
    entry.created_at,
    updatedAt
  );

  const row = sql
    .exec(
      `SELECT * FROM guard_decisions WHERE tool_call_id = ? LIMIT 1`,
      entry.tool_call_id
    )
    .toArray()[0];

  return row
    ? rowToGuardDecision(row)
    : { ...entry, updated_at: updatedAt };
}

export function updateGuardApprovalStatus(
  sql: SqlExecutor,
  toolCallId: string,
  approved: boolean,
  reason = "",
  now = new Date().toISOString()
): GuardDecisionRecord | null {
  const existing = sql
    .exec(
      `SELECT * FROM guard_decisions WHERE tool_call_id = ? LIMIT 1`,
      toolCallId
    )
    .toArray()[0];
  if (!existing) return null;

  const status: GuardDecisionStatus = approved ? "approved" : "rejected";
  sql.exec(
    `
    UPDATE guard_decisions
    SET decision = ?, reason = ?, updated_at = ?
    WHERE tool_call_id = ?
    `,
    status,
    reason || String(existing.reason ?? ""),
    now,
    toolCallId
  );

  const row = sql
    .exec(
      `SELECT * FROM guard_decisions WHERE tool_call_id = ? LIMIT 1`,
      toolCallId
    )
    .toArray()[0];
  return row ? rowToGuardDecision(row) : null;
}

export function getGuardDecisions(
  sql: SqlExecutor,
  limit = 20
): GuardDecisionRecord[] {
  return sql
    .exec(`SELECT * FROM guard_decisions ORDER BY id DESC LIMIT ?`, limit)
    .toArray()
    .map(rowToGuardDecision);
}

export function countRejectedGuardDecisions(
  sql: SqlExecutor,
  generation: number
): number {
  const row = sql
    .exec(
      `SELECT COUNT(*) AS cnt FROM guard_decisions WHERE generation = ? AND decision = 'rejected'`,
      generation
    )
    .toArray()[0];
  return Number(row?.cnt ?? 0);
}

/* ── Stage 3: Handoff Audits & Idempotent Restart ── */

function rowToHandoffAudit(row: Record<string, unknown>): HandoffAuditRecord {
  return {
    id: row.id !== undefined ? Number(row.id) : undefined,
    workflow_id: String(row.workflow_id ?? ""),
    from_generation: Number(row.from_generation ?? 1),
    to_generation:
      row.to_generation !== null && row.to_generation !== undefined
        ? Number(row.to_generation)
        : null,
    action: String(row.action ?? "blocked") as HandoffAuditAction,
    fact_check_status:
      typeof row.fact_check_status === "string"
        ? (row.fact_check_status as FactCheckStatus)
        : null,
    mismatches_json: String(row.mismatches_json ?? "[]"),
    override_reason:
      typeof row.override_reason === "string" ? row.override_reason : null,
    created_at: String(row.created_at ?? new Date().toISOString()),
  };
}

export function appendHandoffAudit(
  sql: SqlExecutor,
  entry: Omit<HandoffAuditRecord, "id">
): HandoffAuditRecord {
  sql.exec(
    `
    INSERT INTO handoff_audits (
      workflow_id,
      from_generation,
      to_generation,
      action,
      fact_check_status,
      mismatches_json,
      override_reason,
      created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `,
    entry.workflow_id,
    entry.from_generation,
    entry.to_generation,
    entry.action,
    entry.fact_check_status,
    entry.mismatches_json,
    entry.override_reason,
    entry.created_at
  );

  const row = sql
    .exec(`SELECT * FROM handoff_audits ORDER BY id DESC LIMIT 1`)
    .toArray()[0];
  return row ? rowToHandoffAudit(row) : { ...entry };
}

export function getHandoffAudits(
  sql: SqlExecutor,
  limit = 20
): HandoffAuditRecord[] {
  return sql
    .exec(`SELECT * FROM handoff_audits ORDER BY id DESC LIMIT ?`, limit)
    .toArray()
    .map(rowToHandoffAudit);
}

export interface ApplyIdempotentRestartInput {
  workflowId: string;
  fromGeneration: number;
  messagesJson: string;
  strictFields: StrictSnapshotFields;
  draft: HandoffDraft;
  factCheckStatus: FactCheckStatus;
  mismatchesJson: string;
  overrideReason: string | null;
  now?: string;
}

export interface ApplyIdempotentRestartResult {
  alreadyApplied: boolean;
  fromGeneration: number;
  toGeneration: number;
  technicalState: TechnicalState;
}

/**
 * Applies a Cooldown clean-room restart IDEMPOTENTLY on `workflowId`.
 * Retrying with the same `workflowId` never increments generation twice,
 * never re-archives, and never duplicates the audit row.
 */
export function applyIdempotentRestart(
  sql: SqlExecutor,
  input: ApplyIdempotentRestartInput
): ApplyIdempotentRestartResult {
  const now = input.now ?? new Date().toISOString();

  const existing = sql
    .exec(
      `SELECT * FROM applied_restarts WHERE workflow_id = ? LIMIT 1`,
      input.workflowId
    )
    .toArray()[0];

  if (existing) {
    const toGeneration = Number(existing.to_generation);
    return {
      alreadyApplied: true,
      fromGeneration: Number(existing.from_generation),
      toGeneration,
      technicalState: getTechnicalState(sql, toGeneration, now),
    };
  }

  const fromGeneration = input.fromGeneration;
  const toGeneration = Math.max(getCurrentGeneration(sql), fromGeneration) + 1;

  // 1. Archive prior generation transcript (never delete).
  archiveChatGeneration(sql, fromGeneration, input.messagesJson, now);

  // 2. Create new generation technical_state using verbatim strict fields
  //    plus normalized LLM-written summary fields.
  const nextState: TechnicalState = {
    generation: toGeneration,
    goal: input.draft.goal,
    relevant_code: { ...input.strictFields.relevant_code },
    latest_attempt: input.strictFields.latest_attempt,
    failing_tests: [...input.strictFields.failing_tests],
    constraints: [...input.strictFields.constraints],
    tried_approaches: [...input.draft.tried_approaches],
    next_step: input.draft.next_step,
    // Keep constraints locked if they were previously locked by user confirmation.
    user_edited_fields:
      input.strictFields.constraints.length > 0 ? ["constraints"] : [],
    updated_at: now,
  };
  persistTechnicalState(sql, nextState);

  // 3. Record idempotency key.
  sql.exec(
    `
    INSERT INTO applied_restarts (workflow_id, from_generation, to_generation, applied_at)
    VALUES (?, ?, ?, ?)
    `,
    input.workflowId,
    fromGeneration,
    toGeneration,
    now
  );

  // 4. Append handoff audit row.
  appendHandoffAudit(sql, {
    workflow_id: input.workflowId,
    from_generation: fromGeneration,
    to_generation: toGeneration,
    action: input.overrideReason ? "manual_override" : "applied",
    fact_check_status: input.factCheckStatus,
    mismatches_json: input.mismatchesJson,
    override_reason: input.overrideReason,
    created_at: now,
  });

  return {
    alreadyApplied: false,
    fromGeneration,
    toGeneration,
    technicalState: nextState,
  };
}

/* ── Stage 3: Pending Constraint Confirmations ── */

function rowToPendingConstraint(
  row: Record<string, unknown>
): PendingConstraintProposal {
  return {
    id: String(row.id ?? ""),
    text: String(row.text ?? ""),
    source_excerpt: String(row.source_excerpt ?? ""),
    suspicious: Number(row.suspicious ?? 0) === 1,
    suspicious_reason:
      typeof row.suspicious_reason === "string" ? row.suspicious_reason : null,
    status: String(row.status ?? "pending") as
      | "pending"
      | "confirmed"
      | "dismissed",
    created_at: String(row.created_at ?? new Date().toISOString()),
  };
}

export function queuePendingConstraint(
  sql: SqlExecutor,
  proposal: Omit<PendingConstraintProposal, "status">
): PendingConstraintProposal | null {
  const duplicate = sql
    .exec(
      `SELECT id FROM pending_constraints WHERE lower(text) = lower(?) AND status = 'pending' LIMIT 1`,
      proposal.text
    )
    .toArray();
  if (duplicate.length > 0) return null;

  sql.exec(
    `
    INSERT INTO pending_constraints (
      id,
      text,
      source_excerpt,
      suspicious,
      suspicious_reason,
      status,
      created_at
    ) VALUES (?, ?, ?, ?, ?, 'pending', ?)
    `,
    proposal.id,
    proposal.text,
    proposal.source_excerpt,
    proposal.suspicious ? 1 : 0,
    proposal.suspicious_reason,
    proposal.created_at
  );

  const row = sql
    .exec(`SELECT * FROM pending_constraints WHERE id = ? LIMIT 1`, proposal.id)
    .toArray()[0];
  return row ? rowToPendingConstraint(row) : { ...proposal, status: "pending" };
}

export function getPendingConstraints(
  sql: SqlExecutor
): PendingConstraintProposal[] {
  return sql
    .exec(
      `SELECT * FROM pending_constraints WHERE status = 'pending' ORDER BY created_at DESC`
    )
    .toArray()
    .map(rowToPendingConstraint);
}

export function resolvePendingConstraint(
  sql: SqlExecutor,
  id: string,
  decision: "confirmed" | "dismissed",
  generation: number,
  now = new Date().toISOString()
): { constraint: PendingConstraintProposal | null; technicalState: TechnicalState } {
  const row = sql
    .exec(`SELECT * FROM pending_constraints WHERE id = ? LIMIT 1`, id)
    .toArray()[0];

  if (!row) {
    return {
      constraint: null,
      technicalState: getTechnicalState(sql, generation, now),
    };
  }

  const parsed = rowToPendingConstraint(row);
  sql.exec(
    `UPDATE pending_constraints SET status = ? WHERE id = ?`,
    decision,
    id
  );

  let state = getTechnicalState(sql, generation, now);
  if (decision === "confirmed") {
    const merged = mergeUniqueStrings(state.constraints, [parsed.text]);
    state = applyUserTechnicalStateEdit(
      sql,
      generation,
      { constraints: merged },
      now
    );
  }

  return {
    constraint: { ...parsed, status: decision },
    technicalState: state,
  };
}

/* ── Stage 5: Lightweight Per-Session Rate Limiter (Free-Tier Protection) ── */

export function checkAndRecordRateLimit(
  sql: SqlExecutor,
  kind: "chat" | "cooldown",
  maxInWindow: number,
  windowMs: number,
  nowMs = Date.now()
): { allowed: boolean; count: number; limit: number; retryAfterSeconds: number } {
  const cutoff = nowMs - windowMs;
  const rows = sql
    .exec(
      `SELECT created_at_ms FROM rate_limit_events WHERE kind = ? AND created_at_ms >= ? ORDER BY created_at_ms ASC`,
      kind,
      cutoff
    )
    .toArray();

  if (rows.length >= maxInWindow) {
    const oldest = Number(rows[0]?.created_at_ms ?? nowMs);
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + windowMs - nowMs) / 1000)
    );
    return {
      allowed: false,
      count: rows.length,
      limit: maxInWindow,
      retryAfterSeconds,
    };
  }

  sql.exec(
    `INSERT INTO rate_limit_events (kind, created_at_ms) VALUES (?, ?)`,
    kind,
    nowMs
  );

  // Prune expired rows for this kind to keep SQLite compact.
  sql.exec(
    `DELETE FROM rate_limit_events WHERE kind = ? AND created_at_ms < ?`,
    kind,
    cutoff
  );

  return {
    allowed: true,
    count: rows.length + 1,
    limit: maxInWindow,
    retryAfterSeconds: 0,
  };
}
