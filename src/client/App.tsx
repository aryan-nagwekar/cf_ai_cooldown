import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/ai-chat/react";
import {
  HEALTH_DISCLAIMER,
  createEmptyTechnicalState,
  createIdleCooldownState,
  createInitialHealthSnapshot,
  type CodeChangeProposal,
  type CooldownAgentState,
  type CooldownSessionState,
  type EditableTechnicalField,
  type GuardDecisionRecord,
  type GuardEvaluation,
  type HandoffAuditRecord,
  type HealthSnapshot,
  type PendingConstraintProposal,
  type TechnicalState,
  type TechnicalStatePatch,
} from "../shared/types";

const SESSION_STORAGE_KEY = "cf_ai_cooldown_session_id";

const STARTER_PROMPTS = [
  "My Vitest suite fails on `fetchUser` returning undefined when `API_URL` is unset.",
  "TypeError: Cannot read properties of undefined (reading 'id') keeps happening after my refactor.",
  "Help me isolate why my Durable Object SQLite query returns duplicate rows without adding new packages.",
];

function getInitialSessionId(): string {
  const fromUrl = new URLSearchParams(window.location.search).get("session");
  if (fromUrl && /^[a-zA-Z0-9_-]{2,64}$/.test(fromUrl)) {
    return fromUrl;
  }
  const saved = window.localStorage.getItem(SESSION_STORAGE_KEY);
  if (saved && /^[a-zA-Z0-9_-]{2,64}$/.test(saved)) {
    return saved;
  }
  const created = `session-${crypto.randomUUID().slice(0, 8)}`;
  window.localStorage.setItem(SESSION_STORAGE_KEY, created);
  return created;
}

interface FactsDraft {
  goal: string;
  failing_tests: string;
  constraints: string;
  tried_approaches: string;
  latest_attempt: string;
  next_step: string;
  relevant_code: string;
}

function stateToDraft(state: TechnicalState): FactsDraft {
  return {
    goal: state.goal,
    failing_tests: state.failing_tests.join("\n"),
    constraints: state.constraints.join("\n"),
    tried_approaches: state.tried_approaches.join("\n"),
    latest_attempt: state.latest_attempt,
    next_step: state.next_step,
    relevant_code: JSON.stringify(state.relevant_code ?? {}, null, 2),
  };
}

function linesToArray(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Lightweight safe renderer for fenced code blocks and inline code spans.
 */
function MessageContent({ text }: { text: string }) {
  const blocks = useMemo(() => {
    const segments: Array<{ kind: "text" | "code"; value: string }> = [];
    const fenceRegex = /```(?:[a-zA-Z0-9_-]+)?\r?\n?([\s\S]*?)```/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = fenceRegex.exec(text)) !== null) {
      if (match.index > lastIndex) {
        segments.push({
          kind: "text",
          value: text.slice(lastIndex, match.index),
        });
      }
      segments.push({ kind: "code", value: match[1] });
      lastIndex = match.index + match[0].length;
    }

    if (lastIndex < text.length) {
      segments.push({ kind: "text", value: text.slice(lastIndex) });
    }
    return segments;
  }, [text]);

  return (
    <>
      {blocks.map((block, idx) => {
        if (block.kind === "code") {
          return (
            <pre key={idx} className="msg-code-block">
              <code>{block.value}</code>
            </pre>
          );
        }
        const parts = block.value.split(/(`[^`]+`)/g);
        return (
          <React.Fragment key={idx}>
            {parts.map((part, pIdx) =>
              part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
                <code key={pIdx} className="msg-inline-code">
                  {part.slice(1, -1)}
                </code>
              ) : (
                <React.Fragment key={pIdx}>{part}</React.Fragment>
              )
            )}
          </React.Fragment>
        );
      })}
    </>
  );
}

interface GuardToolCardProps {
  part: Record<string, unknown>;
  recordedDecision?: GuardDecisionRecord;
  onDecide: (
    toolCallId: string,
    approvalId: string,
    approved: boolean,
    reason: string
  ) => Promise<void>;
}

function GuardToolCard({
  part,
  recordedDecision,
  onDecide,
}: GuardToolCardProps) {
  const [rejectReason, setRejectReason] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const toolCallId = String(part.toolCallId ?? "");
  const state = String(part.state ?? "");
  const input = (part.input ?? {}) as Partial<CodeChangeProposal>;
  const output = part.output as
    | { status?: string; guard?: GuardEvaluation }
    | undefined;
  const approval = part.approval as
    | { id?: string; approved?: boolean; reason?: string }
    | undefined;

  const parsedFlags = useMemo(() => {
    if (output?.guard?.flags) return output.guard.flags;
    if (recordedDecision?.flags_json) {
      try {
        return JSON.parse(recordedDecision.flags_json) as GuardEvaluation["flags"];
      } catch {
        return [];
      }
    }
    return [];
  }, [output, recordedDecision]);

  const isAwaitingApproval =
    state === "approval-requested" && Boolean(approval?.id);
  const isScanning =
    state === "input-streaming" || state === "input-available";
  const outcome =
    output?.guard?.outcome ??
    recordedDecision?.outcome ??
    (isAwaitingApproval ? "needs_approval" : "allow");

  const statusLabel = isAwaitingApproval
    ? "Approval required"
    : isScanning && !recordedDecision
      ? "Scanning…"
      : state === "output-denied" ||
          approval?.approved === false ||
          recordedDecision?.decision === "rejected"
        ? "Rejected"
        : approval?.approved === true ||
            output?.status === "approved" ||
            recordedDecision?.decision === "approved"
          ? "Approved"
          : outcome === "warning"
            ? "Warning"
            : "Allowed";

  const statusClass =
    statusLabel === "Approval required" || statusLabel === "Rejected"
      ? "high"
      : statusLabel === "Warning" || statusLabel === "Scanning…"
        ? "elevated"
        : "calm";

  const handleClick = async (approved: boolean) => {
    if (!approval?.id || submitting) return;
    setSubmitting(true);
    try {
      await onDecide(
        toolCallId,
        approval.id,
        approved,
        approved
          ? "User approved proposed change."
          : rejectReason.trim() || "User rejected proposed change."
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className={`guard-card ${statusClass}`} data-tool-call-id={toolCallId}>
      <div className="guard-head">
        <div className="guard-title-row">
          <span className="guard-chip">proposeCodeChange</span>
          <span className="guard-action">
            {(input.action ?? "edit").toUpperCase()}
          </span>
          <code className="guard-path">{input.filePath || "(file)"}</code>
          {input.newPath && (
            <code className="guard-path">→ {input.newPath}</code>
          )}
        </div>
        <span className={`band-badge ${statusClass}`}>{statusLabel}</span>
      </div>

      {input.summary && <p className="guard-summary">{input.summary}</p>}

      {input.command && (
        <pre className="msg-code-block guard-code">
          <code>$ {input.command}</code>
        </pre>
      )}

      {input.diffOrContent && (
        <pre className="msg-code-block guard-code">
          <code>{input.diffOrContent}</code>
        </pre>
      )}

      {parsedFlags.length > 0 && (
        <ul className="guard-flags">
          {parsedFlags.map((flag, i) => (
            <li key={i} className={`guard-flag ${flag.severity}`}>
              <strong>[{flag.severity.toUpperCase()}] {flag.code}:</strong>{" "}
              {flag.reason}
              {flag.evidence && (
                <code className="guard-evidence"> ({flag.evidence})</code>
              )}
            </li>
          ))}
        </ul>
      )}

      {isAwaitingApproval && (
        <div className="guard-controls">
          <input
            type="text"
            className="guard-reason-input"
            placeholder="Optional reason for rejecting…"
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
          />
          <div className="guard-btn-row">
            <button
              type="button"
              className="btn btn-primary"
              disabled={submitting}
              onClick={() => void handleClick(true)}
            >
              Approve
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={submitting}
              onClick={() => void handleClick(false)}
            >
              Reject
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

interface FieldRowProps {
  label: string;
  field: EditableTechnicalField;
  value: string;
  locked: boolean;
  mono?: boolean;
  placeholder: string;
  onChange: (field: EditableTechnicalField, value: string) => void;
  onUnlock: (field: EditableTechnicalField) => void;
}

function FactFieldRow({
  label,
  field,
  value,
  locked,
  mono,
  placeholder,
  onChange,
  onUnlock,
}: FieldRowProps) {
  return (
    <div className="field-group">
      <div className="field-label-row">
        <label className="field-label" htmlFor={`fact-${field}`}>
          {label}
        </label>
        {locked && (
          <span className="lock-wrap">
            <span className="lock-badge">User locked</span>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => onUnlock(field)}
              title="Allow model extraction to update this field again"
            >
              Unlock
            </button>
          </span>
        )}
      </div>
      <textarea
        id={`fact-${field}`}
        className={`fact-textarea${mono ? " mono" : ""}`}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(field, e.target.value)}
      />
    </div>
  );
}

export function App() {
  const [sessionId] = useState<string>(() => getInitialSessionId());
  const [connected, setConnected] = useState<boolean>(false);
  const [panelOpen, setPanelOpen] = useState<boolean>(false);
  const [cooldownModalOpen, setCooldownModalOpen] = useState<boolean>(false);
  const [composerText, setComposerText] = useState<string>("");

  const [generation, setGeneration] = useState<number>(1);
  const [technicalState, setTechnicalState] = useState<TechnicalState>(() =>
    createEmptyTechnicalState(1)
  );
  const [health, setHealth] = useState<HealthSnapshot>(() =>
    createInitialHealthSnapshot(1)
  );
  const [archivesCount, setArchivesCount] = useState<number>(0);
  const [pendingConstraints, setPendingConstraints] = useState<
    PendingConstraintProposal[]
  >([]);
  const [cooldown, setCooldown] = useState<CooldownSessionState>(() =>
    createIdleCooldownState()
  );
  const [guardDecisions, setGuardDecisions] = useState<GuardDecisionRecord[]>(
    []
  );
  const [handoffAudits, setHandoffAudits] = useState<HandoffAuditRecord[]>([]);

  // Cooldown draft editor state
  const [handoffGoal, setHandoffGoal] = useState("");
  const [handoffNextStep, setHandoffNextStep] = useState("");
  const [handoffTried, setHandoffTried] = useState("");
  const [overrideReason, setOverrideReason] = useState("");
  const [cooldownBusy, setCooldownBusy] = useState(false);

  const [draft, setDraft] = useState<FactsDraft>(() =>
    stateToDraft(createEmptyTechnicalState(1))
  );
  const [dirtyFields, setDirtyFields] = useState<Set<EditableTechnicalField>>(
    () => new Set()
  );
  const [saveMessage, setSaveMessage] = useState<{
    kind: "ok" | "error";
    text: string;
  } | null>(null);
  const [savingFacts, setSavingFacts] = useState<boolean>(false);
  const [archiving, setArchiving] = useState<boolean>(false);

  const dirtyRef = useRef(dirtyFields);
  dirtyRef.current = dirtyFields;

  const applyServerTechnicalState = useCallback((incoming: TechnicalState) => {
    setTechnicalState(incoming);
    setDraft((prev) => {
      const next = stateToDraft(incoming);
      for (const field of dirtyRef.current) {
        next[field] = prev[field];
      }
      return next;
    });
  }, []);

  const syncCooldownFromServer = useCallback((incoming: CooldownSessionState) => {
    setCooldown(incoming);
    if (incoming.draft) {
      setHandoffGoal(incoming.draft.goal);
      setHandoffNextStep(incoming.draft.next_step);
      setHandoffTried(incoming.draft.tried_approaches.join("\n"));
    }
    if (
      incoming.status === "waiting_confirmation" ||
      incoming.status === "blocked"
    ) {
      setCooldownModalOpen(true);
    }
  }, []);

  const agent = useAgent<CooldownAgentState>({
    agent: "CooldownAgent",
    name: sessionId,
    onOpen: () => setConnected(true),
    onClose: () => setConnected(false),
    onStateUpdate: (state) => {
      if (!state) return;
      if (typeof state.generation === "number") {
        setGeneration(state.generation);
      }
      if (state.technicalState) {
        applyServerTechnicalState(state.technicalState);
      }
      if (state.health) {
        setHealth(state.health);
      }
      if (typeof state.archivesCount === "number") {
        setArchivesCount(state.archivesCount);
      }
      if (Array.isArray(state.pendingConstraints)) {
        setPendingConstraints(state.pendingConstraints);
      }
      if (state.cooldown) {
        syncCooldownFromServer(state.cooldown);
      }
      if (Array.isArray(state.recentGuardDecisions)) {
        setGuardDecisions(state.recentGuardDecisions);
      }
      if (Array.isArray(state.recentHandoffAudits)) {
        setHandoffAudits(state.recentHandoffAudits);
      }
    },
  });

  const {
    messages,
    sendMessage,
    status,
    stop,
    error,
    clearError,
    addToolApprovalResponse,
  } = useAgentChat({ agent });

  // Hydrate full SQLite dashboard state on connection.
  useEffect(() => {
    if (!connected) return;
    let cancelled = false;
    (async () => {
      try {
        const data = (await agent.call("getDashboardState")) as {
          generation: number;
          technicalState: TechnicalState;
          health: HealthSnapshot;
          archivesCount: number;
          pendingConstraints?: PendingConstraintProposal[];
          cooldown?: CooldownSessionState;
          recentGuardDecisions?: GuardDecisionRecord[];
          recentHandoffAudits?: HandoffAuditRecord[];
        };
        if (cancelled || !data) return;
        setGeneration(data.generation);
        applyServerTechnicalState(data.technicalState);
        if (data.health) setHealth(data.health);
        setArchivesCount(data.archivesCount ?? 0);
        if (Array.isArray(data.pendingConstraints)) {
          setPendingConstraints(data.pendingConstraints);
        }
        if (data.cooldown) {
          syncCooldownFromServer(data.cooldown);
        }
        if (Array.isArray(data.recentGuardDecisions)) {
          setGuardDecisions(data.recentGuardDecisions);
        }
        if (Array.isArray(data.recentHandoffAudits)) {
          setHandoffAudits(data.recentHandoffAudits);
        }
      } catch (err) {
        console.error("Failed to fetch dashboard state:", err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [agent, applyServerTechnicalState, connected, syncCooldownFromServer]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, status]);

  const guardDecisionByCallId = useMemo(() => {
    const map = new Map<string, GuardDecisionRecord>();
    for (const d of guardDecisions) {
      map.set(d.tool_call_id, d);
    }
    return map;
  }, [guardDecisions]);

  const handleGuardDecision = useCallback(
    async (
      toolCallId: string,
      approvalId: string,
      approved: boolean,
      reason: string
    ) => {
      await agent.call("recordGuardApprovalDecision", [
        toolCallId,
        approved,
        reason,
      ]);
      addToolApprovalResponse({ id: approvalId, approved, reason });
    },
    [addToolApprovalResponse, agent]
  );

  const handleConfirmConstraint = useCallback(
    async (id: string) => {
      const res = (await agent.call("confirmPendingConstraint", [id])) as {
        technicalState: TechnicalState;
        pendingConstraints: PendingConstraintProposal[];
      };
      if (res?.technicalState) applyServerTechnicalState(res.technicalState);
      if (Array.isArray(res?.pendingConstraints)) {
        setPendingConstraints(res.pendingConstraints);
      }
      setSaveMessage({ kind: "ok", text: "Constraint confirmed & locked." });
    },
    [agent, applyServerTechnicalState]
  );

  const handleDismissConstraint = useCallback(
    async (id: string) => {
      const list = (await agent.call("dismissPendingConstraint", [
        id,
      ])) as PendingConstraintProposal[];
      if (Array.isArray(list)) setPendingConstraints(list);
    },
    [agent]
  );

  const handleStartCooldown = useCallback(async () => {
    setCooldownBusy(true);
    setCooldownModalOpen(true);
    setOverrideReason("");
    try {
      const started = (await agent.call(
        "startCooldown"
      )) as CooldownSessionState;
      setCooldown(started);
    } catch (err) {
      setCooldown((prev) => ({
        ...prev,
        status: "failed",
        error: err instanceof Error ? err.message : "Failed to start Cooldown.",
      }));
    } finally {
      setCooldownBusy(false);
    }
  }, [agent]);

  const handleCooldownRecheck = useCallback(async () => {
    setCooldownBusy(true);
    try {
      await agent.call("submitCooldownDecision", [
        {
          action: "recheck",
          edits: {
            goal: handoffGoal,
            next_step: handoffNextStep,
            tried_approaches: linesToArray(handoffTried),
          },
        },
      ]);
    } finally {
      setCooldownBusy(false);
    }
  }, [agent, handoffGoal, handoffNextStep, handoffTried]);

  const handleCooldownApply = useCallback(async () => {
    setCooldownBusy(true);
    try {
      await agent.call("submitCooldownDecision", [{ action: "apply" }]);
    } finally {
      setCooldownBusy(false);
    }
  }, [agent]);

  const handleCooldownOverride = useCallback(async () => {
    if (!overrideReason.trim()) return;
    setCooldownBusy(true);
    try {
      await agent.call("submitCooldownDecision", [
        { action: "override", reason: overrideReason.trim() },
      ]);
      setOverrideReason("");
    } finally {
      setCooldownBusy(false);
    }
  }, [agent, overrideReason]);

  const handleCooldownCancel = useCallback(async () => {
    if (
      cooldown.workflowId &&
      (cooldown.status === "waiting_confirmation" ||
        cooldown.status === "blocked")
    ) {
      await agent.call("submitCooldownDecision", [{ action: "cancel" }]);
    }
    setCooldownModalOpen(false);
  }, [agent, cooldown.status, cooldown.workflowId]);

  const handleFieldChange = useCallback(
    (field: EditableTechnicalField, value: string) => {
      setDraft((prev) => ({ ...prev, [field]: value }));
      setDirtyFields((prev) => {
        const next = new Set(prev);
        next.add(field);
        return next;
      });
      setSaveMessage(null);
    },
    []
  );

  const handleSaveFacts = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (dirtyFields.size === 0) return;

      const patch: TechnicalStatePatch = {};
      if (dirtyFields.has("goal")) patch.goal = draft.goal;
      if (dirtyFields.has("latest_attempt")) {
        patch.latest_attempt = draft.latest_attempt;
      }
      if (dirtyFields.has("next_step")) patch.next_step = draft.next_step;
      if (dirtyFields.has("failing_tests")) {
        patch.failing_tests = linesToArray(draft.failing_tests);
      }
      if (dirtyFields.has("constraints")) {
        patch.constraints = linesToArray(draft.constraints);
      }
      if (dirtyFields.has("tried_approaches")) {
        patch.tried_approaches = linesToArray(draft.tried_approaches);
      }
      if (dirtyFields.has("relevant_code")) {
        try {
          const parsed = JSON.parse(draft.relevant_code || "{}");
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            setSaveMessage({
              kind: "error",
              text: "Relevant code must be a JSON object map.",
            });
            return;
          }
          patch.relevant_code = parsed as Record<string, string>;
        } catch {
          setSaveMessage({
            kind: "error",
            text: "Relevant code must be valid JSON.",
          });
          return;
        }
      }

      setSavingFacts(true);
      setSaveMessage(null);
      try {
        const updated = (await agent.call("saveTechnicalStateEdits", [
          patch,
        ])) as TechnicalState;
        setDirtyFields(new Set());
        dirtyRef.current = new Set();
        setTechnicalState(updated);
        setDraft(stateToDraft(updated));
        setSaveMessage({
          kind: "ok",
          text: "Saved & locked against model overwrites.",
        });
      } catch (err) {
        setSaveMessage({
          kind: "error",
          text: err instanceof Error ? err.message : "Failed to save facts.",
        });
      } finally {
        setSavingFacts(false);
      }
    },
    [agent, dirtyFields, draft]
  );

  const handleUnlockField = useCallback(
    async (field: EditableTechnicalField) => {
      try {
        const updated = (await agent.call("unlockTechnicalField", [
          field,
        ])) as TechnicalState;
        setTechnicalState(updated);
        setSaveMessage({
          kind: "ok",
          text: `Unlocked "${field}".`,
        });
      } catch (err) {
        setSaveMessage({
          kind: "error",
          text: err instanceof Error ? err.message : "Unlock failed.",
        });
      }
    },
    [agent]
  );

  const handleArchiveChat = useCallback(async () => {
    setArchiving(true);
    try {
      await agent.call("archiveCurrentGeneration");
      const archives = (await agent.call("getArchives")) as unknown[];
      setArchivesCount(
        Array.isArray(archives) ? archives.length : archivesCount + 1
      );
      setSaveMessage({
        kind: "ok",
        text: `Archived Generation ${generation} transcript to SQLite.`,
      });
    } catch (err) {
      setSaveMessage({
        kind: "error",
        text: err instanceof Error ? err.message : "Archive failed.",
      });
    } finally {
      setArchiving(false);
    }
  }, [agent, archivesCount, generation]);

  const handleSubmitMessage = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault();
      const text = composerText.trim();
      if (!text || status === "streaming" || status === "submitted") return;
      setComposerText("");
      await sendMessage({ text });
    },
    [composerText, sendMessage, status]
  );

  const lockedSet = useMemo(
    () => new Set(technicalState.user_edited_fields),
    [technicalState.user_edited_fields]
  );

  const populatedCount = useMemo(() => {
    let n = 0;
    if (technicalState.goal.trim()) n++;
    if (technicalState.latest_attempt.trim()) n++;
    if (technicalState.next_step.trim()) n++;
    if (technicalState.failing_tests.length > 0) n++;
    if (technicalState.constraints.length > 0) n++;
    if (technicalState.tried_approaches.length > 0) n++;
    if (Object.keys(technicalState.relevant_code).length > 0) n++;
    return n;
  }, [technicalState]);

  const isBusy = status === "streaming" || status === "submitted";

  return (
    <div className="app-shell">
      <header className="top-bar">
        <div className="brand-group">
          <div className="brand-mark" aria-hidden="true">
            cd
          </div>
          <div className="brand-titles">
            <div className="brand-name">
              cf_ai_cooldown
              <span className="gen-pill">Gen {generation}</span>
            </div>
            <div className="brand-sub">
              Llama 3.3 debugging · Pressure Guard &amp; Cooldown Workflow
            </div>
          </div>
        </div>

        <div className="header-actions">
          <span className="conn-badge" title={`Session: ${sessionId}`}>
            <span
              className={`conn-dot ${connected ? "online" : "offline"}`}
              aria-hidden="true"
            />
            <span className="conn-label">
              {connected ? "Connected" : "Connecting"}
            </span>
          </span>
          <button
            type="button"
            className="btn btn-cooldown header-cooldown-btn"
            onClick={() => void handleStartCooldown()}
            disabled={cooldownBusy || !connected}
          >
            Cooldown
          </button>
          <button
            type="button"
            className="btn header-archive-btn"
            onClick={handleArchiveChat}
            disabled={archiving}
          >
            {archiving ? "Archiving…" : "Archive"}
          </button>
          <button
            type="button"
            className="btn mobile-facts-toggle"
            onClick={() => setPanelOpen(true)}
            aria-expanded={panelOpen}
          >
            Facts ({populatedCount}
            {pendingConstraints.length > 0
              ? ` · ${pendingConstraints.length}!`
              : ""}
            )
          </button>
        </div>
      </header>

      {/* Mobile always-visible compact Health Meter */}
      <div className="mobile-health-strip" role="status" aria-live="polite">
        <div className="mobile-health-row">
          <div className="mobile-health-left">
            <span className="mobile-score">{health.score}</span>
            <span className={`band-badge ${health.band}`}>{health.band}</span>
            <span className="mobile-reason">{health.reason}</span>
          </div>
          {health.used_fallback && <span className="chip fallback">Fallback</span>}
        </div>
        <div className="meter-track">
          <div
            className={`meter-fill ${health.band}`}
            style={{ width: `${Math.min(100, Math.max(0, health.score))}%` }}
          />
        </div>
        <span className="mobile-health-disclaimer">{HEALTH_DISCLAIMER}</span>
      </div>

      <div className="workspace">
        {/* Chat Column */}
        <main className="chat-pane">
          <div className="messages-scroll" ref={scrollRef}>
            {messages.length === 0 ? (
              <div className="empty-state">
                <h1>Calm, facts-first debugging</h1>
                <p>
                  Every proposed code change passes through the deterministic
                  Pressure Guard before applying, and clean-room restarts run
                  through the verified Cooldown Workflow.
                </p>
                <div className="starter-grid">
                  {STARTER_PROMPTS.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      className="btn starter-btn"
                      onClick={() => setComposerText(prompt)}
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((msg) => {
                const parts = Array.isArray(msg.parts) ? msg.parts : [];
                return (
                  <div
                    key={msg.id}
                    className={`msg-row ${msg.role === "user" ? "user" : "assistant"}`}
                  >
                    <span className="msg-role">
                      {msg.role === "user" ? "You" : "Cooldown Assistant"}
                    </span>
                    <div className="msg-stack">
                      {parts.map((part, idx) => {
                        const rec = part as unknown as Record<string, unknown>;
                        if (rec.type === "text" && typeof rec.text === "string") {
                          if (!rec.text.trim()) return null;
                          return (
                            <div key={idx} className="msg-bubble">
                              <MessageContent text={rec.text} />
                            </div>
                          );
                        }
                        if (
                          rec.type === "tool-proposeCodeChange" ||
                          rec.toolName === "proposeCodeChange"
                        ) {
                          const callId = String(rec.toolCallId ?? "");
                          return (
                            <GuardToolCard
                              key={callId || idx}
                              part={rec}
                              recordedDecision={guardDecisionByCallId.get(callId)}
                              onDecide={handleGuardDecision}
                            />
                          );
                        }
                        return null;
                      })}
                    </div>
                  </div>
                );
              })
            )}

            {isBusy && (
              <div className="streaming-note" role="status">
                Thinking with Llama 3.3…
              </div>
            )}

            {error && (
              <div className="chat-error-banner" role="alert">
                <div className="chat-error-text">
                  <strong>Assistant error:</strong>{" "}
                  {error.message || "Unable to complete response."}
                </div>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => clearError?.()}
                >
                  Dismiss
                </button>
              </div>
            )}
          </div>

          <div className="composer-bar">
            <form className="composer-form" onSubmit={handleSubmitMessage}>
              <textarea
                className="composer-input"
                rows={1}
                placeholder="Describe the bug or paste an error…"
                value={composerText}
                onChange={(e) => setComposerText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSubmitMessage();
                  }
                }}
              />
              {isBusy ? (
                <button
                  type="button"
                  className="btn composer-send"
                  onClick={() => stop()}
                >
                  Stop
                </button>
              ) : (
                <button
                  type="submit"
                  className="btn btn-primary composer-send"
                  disabled={!composerText.trim()}
                >
                  Send
                </button>
              )}
            </form>
          </div>
        </main>

        {/* Mobile drawer backdrop */}
        <div
          className={`panel-backdrop${panelOpen ? " open" : ""}`}
          onClick={() => setPanelOpen(false)}
          aria-hidden="true"
        />

        {/* Right Side Panel: Health Meter + Pending Constraints + Session Facts + Audits */}
        <aside
          className={`side-panel${panelOpen ? " open" : ""}`}
          aria-label="Session health and technical facts"
        >
          <div className="side-panel-mobile-head">
            <strong>Session health &amp; facts</strong>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => setPanelOpen(false)}
            >
              Close
            </button>
          </div>

          {/* Health Meter Card */}
          <section className="card" aria-label="Health Meter">
            <div className="card-head">
              <h2 className="card-title">Health Meter</h2>
              <span className="card-subtitle">EWMA α=0.45</span>
            </div>

            <div className="health-top">
              <div className="health-score-wrap">
                <span className="health-score">{health.score}</span>
                <span className="health-out-of">/ 100</span>
              </div>
              <span className={`band-badge ${health.band}`}>{health.band}</span>
            </div>

            <div
              className="meter-track"
              role="meter"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={health.score}
              aria-label="Session health score"
            >
              <div
                className={`meter-fill ${health.band}`}
                style={{
                  width: `${Math.min(100, Math.max(0, health.score))}%`,
                }}
              />
            </div>

            <p className="health-reason">{health.reason}</p>

            <div className="signal-chips">
              <span className="chip">tone: {health.tone_label}</span>
              <span className="chip">
                clues: {Math.round(health.text_clue_score)}
              </span>
              <span className="chip">
                behavior: {Math.round(health.behavior_score)}
              </span>
              <span className="chip">
                rejected: {health.behavior_signals.rejected_suggestions_count}
              </span>
              <span className="chip">turn: {health.turn_index}</span>
              {health.used_fallback && (
                <span className="chip fallback">fallback used</span>
              )}
            </div>

            <p className="health-disclaimer">{HEALTH_DISCLAIMER}</p>
          </section>

          {/* Pending Constraints Confirmation Card */}
          {pendingConstraints.length > 0 && (
            <section className="card pending-card" aria-label="Pending constraints">
              <div className="card-head">
                <h2 className="card-title">Confirm constraints</h2>
                <span className="card-subtitle">
                  {pendingConstraints.length} pending
                </span>
              </div>
              <p className="pending-note">
                Chat text is untrusted — confirm only constraints you actually
                intend to enforce.
              </p>
              {pendingConstraints.map((item) => (
                <div
                  key={item.id}
                  className={`pending-item${item.suspicious ? " suspicious" : ""}`}
                >
                  <div className="pending-text">
                    {item.suspicious && (
                      <span className="band-badge high">Suspicious</span>
                    )}{" "}
                    {item.text}
                  </div>
                  {item.suspicious_reason && (
                    <div className="pending-reason">{item.suspicious_reason}</div>
                  )}
                  <div className="pending-actions">
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void handleConfirmConstraint(item.id)}
                    >
                      Confirm
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => void handleDismissConstraint(item.id)}
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              ))}
            </section>
          )}

          {/* Session Facts Card */}
          <form className="card" onSubmit={handleSaveFacts}>
            <div className="card-head">
              <h2 className="card-title">Session facts</h2>
              <span className="card-subtitle">technical_state</span>
            </div>

            <FactFieldRow
              label="Goal"
              field="goal"
              value={draft.goal}
              locked={lockedSet.has("goal")}
              placeholder="What bug or feature are we fixing?"
              onChange={handleFieldChange}
              onUnlock={handleUnlockField}
            />

            <FactFieldRow
              label="Failing tests (one per line)"
              field="failing_tests"
              value={draft.failing_tests}
              locked={lockedSet.has("failing_tests")}
              placeholder="tests/auth.test.ts: rejects expired JWT"
              onChange={handleFieldChange}
              onUnlock={handleUnlockField}
            />

            <FactFieldRow
              label="Constraints (confirmed, one per line)"
              field="constraints"
              value={draft.constraints}
              locked={lockedSet.has("constraints")}
              placeholder="Do not add new dependencies"
              onChange={handleFieldChange}
              onUnlock={handleUnlockField}
            />

            <FactFieldRow
              label="Tried approaches (one per line)"
              field="tried_approaches"
              value={draft.tried_approaches}
              locked={lockedSet.has("tried_approaches")}
              placeholder="Checked env binding order in wrangler.jsonc"
              onChange={handleFieldChange}
              onUnlock={handleUnlockField}
            />

            <FactFieldRow
              label="Latest attempt"
              field="latest_attempt"
              value={draft.latest_attempt}
              locked={lockedSet.has("latest_attempt")}
              placeholder="Updated API_URL guard before fetch"
              onChange={handleFieldChange}
              onUnlock={handleUnlockField}
            />

            <FactFieldRow
              label="Next step"
              field="next_step"
              value={draft.next_step}
              locked={lockedSet.has("next_step")}
              placeholder="Add minimal reproduction test"
              onChange={handleFieldChange}
              onUnlock={handleUnlockField}
            />

            <FactFieldRow
              label="Relevant code snippets (JSON map)"
              field="relevant_code"
              value={draft.relevant_code}
              locked={lockedSet.has("relevant_code")}
              mono
              placeholder='{"src/auth.ts": "export function refreshToken() { ... }"}'
              onChange={handleFieldChange}
              onUnlock={handleUnlockField}
            />

            <div className="facts-actions">
              <span
                className={`status-note${saveMessage ? ` ${saveMessage.kind}` : ""}`}
              >
                {saveMessage
                  ? saveMessage.text
                  : dirtyFields.size > 0
                    ? `${dirtyFields.size} unsaved edit${dirtyFields.size === 1 ? "" : "s"}`
                    : `${technicalState.user_edited_fields.length} locked field${technicalState.user_edited_fields.length === 1 ? "" : "s"}`}
              </span>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={savingFacts || dirtyFields.size === 0}
              >
                {savingFacts ? "Saving…" : "Save facts"}
              </button>
            </div>
          </form>

          {/* Cooldown & Archive Controls */}
          <section className="card" aria-label="Cooldown and archives">
            <div className="archive-row">
              <span>
                Archived transcripts: <strong>{archivesCount}</strong>
              </span>
              <div className="btn-inline-group">
                <button
                  type="button"
                  className="btn btn-cooldown"
                  onClick={() => void handleStartCooldown()}
                  disabled={cooldownBusy || !connected}
                >
                  Start Cooldown
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={handleArchiveChat}
                  disabled={archiving}
                >
                  {archiving ? "…" : "Archive"}
                </button>
              </div>
            </div>
            {(guardDecisions.length > 0 || handoffAudits.length > 0) && (
              <div className="audit-summary">
                Guard decisions: <strong>{guardDecisions.length}</strong> ·
                Handoff audits: <strong>{handoffAudits.length}</strong>
              </div>
            )}
          </section>
        </aside>
      </div>

      {/* Cooldown Workflow Review Modal */}
      {cooldownModalOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Cooldown Handoff Review"
        >
          <div className="modal-card">
            <div className="card-head">
              <div>
                <h2 className="modal-title">Cooldown Handoff Review</h2>
                <div className="card-subtitle">
                  {cooldown.workflowId
                    ? `workflow: ${cooldown.workflowId} · attempt ${cooldown.attempt}`
                    : "Starting workflow…"}
                </div>
              </div>
              <span
                className={`band-badge ${
                  cooldown.status === "blocked" || cooldown.status === "failed"
                    ? "high"
                    : cooldown.status === "waiting_confirmation" ||
                        cooldown.status === "applied"
                      ? "calm"
                      : "elevated"
                }`}
              >
                {cooldown.status.replace(/_/g, " ")}
              </span>
            </div>

            {cooldown.error && (
              <div className="chat-error-banner">{cooldown.error}</div>
            )}

            {cooldown.status === "running" && (
              <p className="modal-note">
                Snapshotting state, copying strict fields verbatim, writing
                neutral summary, and running exact + paraphrase checks…
              </p>
            )}

            {cooldown.factCheck && (
              <div
                className={`fact-check-box ${
                  cooldown.factCheck.passed ? "passed" : "blocked"
                }`}
              >
                <strong>
                  Fact check: {cooldown.factCheck.status.replace(/_/g, " ")}
                </strong>
                {cooldown.factCheck.mismatches.length === 0 ? (
                  <p className="modal-note">
                    All strict fields match verbatim and paraphrase check passed.
                  </p>
                ) : (
                  <ul className="guard-flags">
                    {cooldown.factCheck.mismatches.map((m, i) => (
                      <li key={i} className="guard-flag hard">
                        <strong>
                          [{m.kind}] {m.field}:
                        </strong>{" "}
                        {m.reason}
                        {m.expected && (
                          <div className="mismatch-detail">
                            Expected: <code>{m.expected}</code>
                          </div>
                        )}
                        {m.actual && (
                          <div className="mismatch-detail">
                            Got: <code>{m.actual}</code>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {cooldown.strictFields && (
              <div className="strict-box">
                <div className="field-label">
                  Strict snapshot fields (copied verbatim, read-only)
                </div>
                <pre className="msg-code-block guard-code">
                  <code>
                    {JSON.stringify(cooldown.strictFields, null, 2)}
                  </code>
                </pre>
              </div>
            )}

            {(cooldown.status === "waiting_confirmation" ||
              cooldown.status === "blocked") && (
              <>
                <div className="field-group">
                  <label className="field-label" htmlFor="cd-goal">
                    Neutral goal (LLM-written, editable)
                  </label>
                  <textarea
                    id="cd-goal"
                    className="fact-textarea"
                    value={handoffGoal}
                    onChange={(e) => setHandoffGoal(e.target.value)}
                  />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="cd-next">
                    Next step (LLM-written, editable)
                  </label>
                  <textarea
                    id="cd-next"
                    className="fact-textarea"
                    value={handoffNextStep}
                    onChange={(e) => setHandoffNextStep(e.target.value)}
                  />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="cd-tried">
                    Tried approaches summary (one per line)
                  </label>
                  <textarea
                    id="cd-tried"
                    className="fact-textarea"
                    value={handoffTried}
                    onChange={(e) => setHandoffTried(e.target.value)}
                  />
                </div>

                {cooldown.status === "blocked" && (
                  <div className="override-box">
                    <label className="field-label" htmlFor="cd-override">
                      Audited manual override reason (required to bypass block)
                    </label>
                    <input
                      id="cd-override"
                      type="text"
                      className="guard-reason-input"
                      placeholder="Explain why restarting despite block is safe…"
                      value={overrideReason}
                      onChange={(e) => setOverrideReason(e.target.value)}
                    />
                  </div>
                )}

                <div className="modal-actions">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => void handleCooldownCancel()}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={cooldownBusy}
                    onClick={() => void handleCooldownRecheck()}
                  >
                    Re-check facts
                  </button>
                  {cooldown.status === "blocked" ? (
                    <button
                      type="button"
                      className="btn btn-danger"
                      disabled={cooldownBusy || !overrideReason.trim()}
                      onClick={() => void handleCooldownOverride()}
                    >
                      Manual override &amp; restart
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={cooldownBusy || !cooldown.factCheck?.passed}
                      onClick={() => void handleCooldownApply()}
                    >
                      Confirm &amp; restart
                    </button>
                  )}
                </div>
              </>
            )}

            {(cooldown.status === "applied" ||
              cooldown.status === "cancelled" ||
              cooldown.status === "failed") && (
              <div className="modal-actions">
                <span className="status-note ok">
                  {cooldown.status === "applied"
                    ? `Clean restart applied — now on Generation ${generation}.`
                    : `Workflow ${cooldown.status}.`}
                </span>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setCooldownModalOpen(false)}
                >
                  Done
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
