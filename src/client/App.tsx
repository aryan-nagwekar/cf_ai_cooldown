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
import {
  VOICE_MAX_RECORDING_SECONDS,
  createEmptyVoiceBaseline,
  type VoiceBaseline,
} from "../shared/voice-signal";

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

function formatClock(date = new Date()): string {
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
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
 * Analog semicircle pressure gauge (ice blue → amber → hot red).
 * Pure SVG + CSS needle rotation (smoothly animated, respects prefers-reduced-motion).
 */
function PressureGauge({ score, mini }: { score: number; mini?: boolean }) {
  const clamped = Math.max(0, Math.min(100, score));
  // -90deg (far left = 0) to +90deg (far right = 100)
  const angle = -90 + (clamped / 100) * 180;

  return (
    <svg
      className={mini ? "mobile-dial-mini" : "dial-svg"}
      viewBox="0 0 240 132"
      role="img"
      aria-label={`Analog pressure gauge at ${Math.round(clamped)} out of 100`}
    >
      {/* Dial housing backplate */}
      <path
        d="M 22 118 A 98 98 0 0 1 218 118"
        fill="#FFFFFF"
        stroke="#16181C"
        strokeWidth="3"
      />
      {/* Ice Blue calm arc (0–35%) */}
      <path
        d="M 30 118 A 90 90 0 0 1 79.1 37.8"
        fill="none"
        stroke="#7FD4F5"
        strokeWidth="16"
      />
      {/* Amber elevated arc (35–65%) */}
      <path
        d="M 79.1 37.8 A 90 90 0 0 1 160.9 37.8"
        fill="none"
        stroke="#FFB020"
        strokeWidth="16"
      />
      {/* Hot Red high arc (65–100%) */}
      <path
        d="M 160.9 37.8 A 90 90 0 0 1 210 118"
        fill="none"
        stroke="#FF3B2F"
        strokeWidth="16"
      />
      {/* Inner crisp border */}
      <path
        d="M 38 118 A 82 82 0 0 1 202 118"
        fill="none"
        stroke="#16181C"
        strokeWidth="1.5"
      />
      {!mini && (
        <>
          <text x="34" y="109" fontSize="9" fontWeight="700" fill="#16181C">
            0
          </text>
          <text x="74" y="54" fontSize="9" fontWeight="700" fill="#16181C">
            35
          </text>
          <text x="155" y="54" fontSize="9" fontWeight="700" fill="#16181C">
            65
          </text>
          <text x="191" y="109" fontSize="9" fontWeight="700" fill="#16181C">
            100
          </text>
        </>
      )}
      {/* Sweeping needle */}
      <g
        className="dial-needle"
        style={{ transform: `rotate(${angle}deg)` }}
      >
        <polygon points="116,118 124,118 120,26" fill="#16181C" />
        <polygon points="118.5,118 121.5,118 120,34" fill="#FF3B2F" />
      </g>
      {/* Pivot cap */}
      <circle
        cx="120"
        cy="118"
        r="10"
        fill="#16181C"
        stroke="#F4F1EA"
        strokeWidth="2.5"
      />
      <circle cx="120" cy="118" r="3" fill="#8CF5C5" />
    </svg>
  );
}

function VentIcon() {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 2v20M2 12h20M4.93 4.93l14.14 14.14M19.07 4.93L4.93 19.07"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
      <circle cx="12" cy="12" r="3" fill="currentColor" />
    </svg>
  );
}

function MicIcon({ active }: { active?: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      {active ? (
        <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" />
      ) : (
        <>
          <rect
            x="9"
            y="3"
            width="6"
            height="11"
            rx="3"
            stroke="currentColor"
            strokeWidth="2.2"
          />
          <path
            d="M5 11a7 7 0 0 0 14 0M12 18v3M8 21h8"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
        </>
      )}
    </svg>
  );
}

function pickAudioMimeType(): { mimeType: string; ext: string } {
  if (typeof MediaRecorder === "undefined" || !MediaRecorder.isTypeSupported) {
    return { mimeType: "", ext: "webm" };
  }
  const candidates: Array<{ mimeType: string; ext: string }> = [
    { mimeType: "audio/webm;codecs=opus", ext: "webm" },
    { mimeType: "audio/webm", ext: "webm" },
    { mimeType: "audio/mp4", ext: "mp4" },
  ];
  for (const c of candidates) {
    if (MediaRecorder.isTypeSupported(c.mimeType)) return c;
  }
  return { mimeType: "", ext: "webm" };
}

function stripCodeForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " (code block omitted) ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function formatSeconds(sec: number): string {
  const s = Math.max(0, Math.min(VOICE_MAX_RECORDING_SECONDS, Math.floor(sec)));
  return `0:${String(s).padStart(2, "0")}`;
}

/**
 * Renders logbook message content with inset mono code blocks and hot-red FAIL tags.
 */
function MessageContent({ text }: { text: string }) {
  const blocks = useMemo(() => {
    const segments: Array<{ kind: "text" | "code"; value: string }> = [];
    const fenceRegex = /```(?:[a-zA-Z0-9_-]+)?\r?\n?([\s\S]*?)```/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = fenceRegex.exec(text)) !== null) {
      if (match.index > lastIndex) {
        segments.push({ kind: "text", value: text.slice(lastIndex, match.index) });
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
            <pre key={idx} className="inset-code">
              <code>{block.value}</code>
            </pre>
          );
        }

        const lines = block.value.split("\n");
        return (
          <React.Fragment key={idx}>
            {lines.map((line, lIdx) => {
              const isFailLine =
                /^\s*(?:FAIL(?:\s|:|·|-)|AssertionError\b|TypeError:|ReferenceError:|SyntaxError:|Error:|Expected .+ got )/i.test(
                  line
                ) && line.trim().length <= 180;
              if (isFailLine && !line.trim().startsWith("`")) {
                return (
                  <React.Fragment key={lIdx}>
                    <span className="fail-badge">
                      FAIL · {line.trim().replace(/^FAIL\s*[:·-]?\s*/i, "")}
                    </span>
                    {lIdx < lines.length - 1 ? "\n" : null}
                  </React.Fragment>
                );
              }
              const parts = line.split(/(`[^`]+`)/g);
              return (
                <React.Fragment key={lIdx}>
                  {parts.map((part, pIdx) =>
                    part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
                      <code key={pIdx} className="inline-code">
                        {part.slice(1, -1)}
                      </code>
                    ) : (
                      <React.Fragment key={pIdx}>{part}</React.Fragment>
                    )
                  )}
                  {lIdx < lines.length - 1 ? "\n" : null}
                </React.Fragment>
              );
            })}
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

function GuardSafetyTag({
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
    ? "HOLD · APPROVAL REQUIRED"
    : isScanning && !recordedDecision
      ? "SCANNING…"
      : state === "output-denied" ||
          approval?.approved === false ||
          recordedDecision?.decision === "rejected"
        ? "REJECTED"
        : approval?.approved === true ||
            output?.status === "approved" ||
            recordedDecision?.decision === "approved"
          ? "APPROVED"
          : outcome === "warning"
            ? "WARNING"
            : "ALLOWED";

  const statusClass =
    statusLabel.startsWith("HOLD") || statusLabel === "REJECTED"
      ? "high"
      : statusLabel === "WARNING" || statusLabel === "SCANNING…"
        ? "elevated"
        : "calm";

  const actionTag =
    input.action === "delete"
      ? "TEST FILE DELETE"
      : (input.action ?? "edit").toUpperCase();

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
    <div className={`safety-tag ${statusClass}`} data-tool-call-id={toolCallId}>
      <div className="safety-tag-header">
        <div className="safety-tag-title">
          <span className="eyelet" aria-hidden="true" />
          <span>
            {statusLabel} / {actionTag}
          </span>
          <code className="tag-path">{input.filePath || "(file)"}</code>
          {input.newPath && (
            <code className="tag-path">→ {input.newPath}</code>
          )}
        </div>
        <span className={`band-stamp ${statusClass}`}>{statusLabel}</span>
      </div>

      {input.summary && <p className="tag-summary">{input.summary}</p>}

      {input.command && (
        <pre className="inset-code">
          <code>$ {input.command}</code>
        </pre>
      )}

      {input.diffOrContent && (
        <pre className="inset-code">
          <code>{input.diffOrContent}</code>
        </pre>
      )}

      {parsedFlags.length > 0 && (
        <ul className="tag-flags">
          {parsedFlags.map((flag, i) => (
            <li key={i} className={`tag-flag ${flag.severity}`}>
              [{flag.severity.toUpperCase()}] {flag.code}: {flag.reason}
              {flag.evidence ? ` (${flag.evidence})` : ""}
            </li>
          ))}
        </ul>
      )}

      {isAwaitingApproval && (
        <div className="tag-controls">
          <input
            type="text"
            className="tag-input"
            placeholder="Optional rejection note…"
            aria-label="Optional rejection note"
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
          />
          <div className="tag-btn-row">
            <button
              type="button"
              className="btn btn-hot"
              disabled={submitting}
              onClick={() => void handleClick(false)}
            >
              Reject
            </button>
            <button
              type="button"
              className="btn"
              disabled={submitting}
              onClick={() => void handleClick(true)}
            >
              Approve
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
  monoTall?: boolean;
  placeholder: string;
  onChange: (field: EditableTechnicalField, value: string) => void;
  onUnlock: (field: EditableTechnicalField) => void;
}

function SpecRow({
  label,
  field,
  value,
  locked,
  monoTall,
  placeholder,
  onChange,
  onUnlock,
  children,
}: FieldRowProps & { children?: React.ReactNode }) {
  return (
    <div className="spec-row">
      <div className="spec-row-head">
        <label className="spec-label" htmlFor={`fact-${field}`}>
          {label}
        </label>
        {locked && (
          <span className="lock-wrap">
            <span className="locked-tag">LOCKED</span>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => onUnlock(field)}
            >
              Unlock
            </button>
          </span>
        )}
      </div>
      {children}
      <textarea
        id={`fact-${field}`}
        className={`spec-textarea${monoTall ? " mono-tall" : ""}`}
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
  const [timestamps] = useState<Map<string, string>>(() => new Map());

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
  const [voiceBaseline, setVoiceBaseline] = useState<VoiceBaseline>(() =>
    createEmptyVoiceBaseline()
  );

  // Voice recording & playback state
  const [voiceStatus, setVoiceStatus] = useState<
    "idle" | "recording" | "calibrating" | "transcribing"
  >("idle");
  const [voiceSeconds, setVoiceSeconds] = useState<number>(0);
  const [voiceLevel, setVoiceLevel] = useState<number>(0);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [autoSendVoice, setAutoSendVoice] = useState<boolean>(false);
  const [readRepliesAloud, setReadRepliesAloud] = useState<boolean>(false);
  const [pendingVoiceRms, setPendingVoiceRms] = useState<number | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const meterTimerRef = useRef<number | null>(null);
  const tickTimerRef = useRef<number | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const rmsSamplesRef = useRef<number[]>([]);
  const voiceModeRef = useRef<"transcribe" | "calibrate">("transcribe");
  const pressStartRef = useRef<number>(0);
  const suppressClickRef = useRef<boolean>(false);
  const autoSendRef = useRef<boolean>(autoSendVoice);
  autoSendRef.current = autoSendVoice;
  const voiceStatusRef = useRef(voiceStatus);
  voiceStatusRef.current = voiceStatus;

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
      if (typeof state.generation === "number") setGeneration(state.generation);
      if (state.technicalState) applyServerTechnicalState(state.technicalState);
      if (state.health) setHealth(state.health);
      if (typeof state.archivesCount === "number") {
        setArchivesCount(state.archivesCount);
      }
      if (Array.isArray(state.pendingConstraints)) {
        setPendingConstraints(state.pendingConstraints);
      }
      if (state.cooldown) syncCooldownFromServer(state.cooldown);
      if (Array.isArray(state.recentGuardDecisions)) {
        setGuardDecisions(state.recentGuardDecisions);
      }
      if (Array.isArray(state.recentHandoffAudits)) {
        setHandoffAudits(state.recentHandoffAudits);
      }
      if (state.voiceBaseline) {
        setVoiceBaseline(state.voiceBaseline);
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
          voiceBaseline?: VoiceBaseline;
        };
        if (cancelled || !data) return;
        setGeneration(data.generation);
        applyServerTechnicalState(data.technicalState);
        if (data.health) setHealth(data.health);
        setArchivesCount(data.archivesCount ?? 0);
        if (Array.isArray(data.pendingConstraints)) {
          setPendingConstraints(data.pendingConstraints);
        }
        if (data.cooldown) syncCooldownFromServer(data.cooldown);
        if (Array.isArray(data.recentGuardDecisions)) {
          setGuardDecisions(data.recentGuardDecisions);
        }
        if (Array.isArray(data.recentHandoffAudits)) {
          setHandoffAudits(data.recentHandoffAudits);
        }
        if (data.voiceBaseline) {
          setVoiceBaseline(data.voiceBaseline);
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
    for (const d of guardDecisions) map.set(d.tool_call_id, d);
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
      setSaveMessage({ kind: "ok", text: "Constraint locked." });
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
              text: "Must be a JSON object map.",
            });
            return;
          }
          patch.relevant_code = parsed as Record<string, string>;
        } catch {
          setSaveMessage({ kind: "error", text: "Invalid JSON." });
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
        setSaveMessage({ kind: "ok", text: "Saved & locked." });
      } catch (err) {
        setSaveMessage({
          kind: "error",
          text: err instanceof Error ? err.message : "Save failed.",
        });
      } finally {
        setSavingFacts(false);
      }
    },
    [agent, dirtyFields, draft]
  );

  const handleUnlockField = useCallback(
    async (field: EditableTechnicalField) => {
      const updated = (await agent.call("unlockTechnicalField", [
        field,
      ])) as TechnicalState;
      setTechnicalState(updated);
      setSaveMessage({ kind: "ok", text: `Unlocked ${field}.` });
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
        text: `Archived Gen ${generation}.`,
      });
    } finally {
      setArchiving(false);
    }
  }, [agent, archivesCount, generation]);

  const cleanupAudioResources = useCallback(() => {
    if (meterTimerRef.current !== null) {
      window.clearInterval(meterTimerRef.current);
      meterTimerRef.current = null;
    }
    if (tickTimerRef.current !== null) {
      window.clearInterval(tickTimerRef.current);
      tickTimerRef.current = null;
    }
    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) {
        track.stop();
      }
      mediaStreamRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    mediaRecorderRef.current = null;
    setVoiceLevel(0);
    setVoiceSeconds(0);
  }, []);

  useEffect(() => {
    return () => {
      cleanupAudioResources();
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, [cleanupAudioResources]);

  const computeUtteranceRms = useCallback((): number => {
    const samples = rmsSamplesRef.current;
    if (samples.length === 0) return 0;
    const voiced = samples.filter((v) => v >= 0.002);
    const list = voiced.length >= 3 ? voiced : samples;
    const sum = list.reduce((acc, v) => acc + v, 0);
    return sum / list.length;
  }, []);

  const stopRecording = useCallback(() => {
    const rec = mediaRecorderRef.current;
    if (rec && rec.state === "recording") {
      try {
        rec.stop();
      } catch {
        cleanupAudioResources();
        setVoiceStatus("idle");
      }
    }
  }, [cleanupAudioResources]);

  const startRecording = useCallback(
    async (mode: "transcribe" | "calibrate") => {
      if (
        voiceStatusRef.current !== "idle" ||
        status === "streaming" ||
        status === "submitted"
      ) {
        return;
      }
      setVoiceError(null);

      if (
        typeof navigator === "undefined" ||
        !navigator.mediaDevices?.getUserMedia
      ) {
        setVoiceError(
          "Microphone unavailable in this browser (HTTPS required on phone/Safari)."
        );
        return;
      }
      if (typeof MediaRecorder === "undefined") {
        setVoiceError("Audio recording (MediaRecorder) is not supported here.");
        return;
      }

      voiceModeRef.current = mode;
      chunksRef.current = [];
      rmsSamplesRef.current = [];

      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (err) {
        setVoiceError(
          err instanceof Error && err.name === "NotAllowedError"
            ? "Microphone permission denied. Text chat still works."
            : "Could not access microphone."
        );
        return;
      }

      mediaStreamRef.current = stream;

      // Web Audio API RMS meter (measures loudness relative to user's baseline).
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext })
            .webkitAudioContext;
        if (AudioCtx) {
          const ctx = new AudioCtx();
          if (ctx.state === "suspended") {
            void ctx.resume().catch(() => {});
          }
          const source = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 1024;
          source.connect(analyser);
          audioCtxRef.current = ctx;

          const data = new Float32Array(analyser.fftSize);
          meterTimerRef.current = window.setInterval(() => {
            analyser.getFloatTimeDomainData(data);
            let sq = 0;
            for (let i = 0; i < data.length; i++) {
              sq += data[i] * data[i];
            }
            const rms = Math.sqrt(sq / data.length);
            rmsSamplesRef.current.push(rms);
            // Visual meter only (0..100%), never used as a fixed frustration threshold.
            setVoiceLevel(Math.min(100, Math.round(rms * 420)));
          }, 60);
        }
      } catch {
        // Transcription still works even if Web Audio meter isn't available.
      }

      const { mimeType, ext } = pickAudioMimeType();
      let recorder: MediaRecorder;
      try {
        recorder = mimeType
          ? new MediaRecorder(stream, { mimeType })
          : new MediaRecorder(stream);
      } catch {
        cleanupAudioResources();
        setVoiceError("Failed to initialize audio recorder.");
        return;
      }

      mediaRecorderRef.current = recorder;
      setVoiceStatus(mode === "calibrate" ? "calibrating" : "recording");
      setVoiceSeconds(0);

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          chunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = async () => {
        const utteranceRms = computeUtteranceRms();
        const blobType = recorder.mimeType || mimeType || "audio/webm";
        const chunks = chunksRef.current;
        const currentMode = voiceModeRef.current;
        chunksRef.current = [];
        rmsSamplesRef.current = [];
        cleanupAudioResources();

        if (currentMode === "calibrate") {
          if (utteranceRms < 0.0005) {
            setVoiceStatus("idle");
            setVoiceError("Audio was too quiet to calibrate. Try speaking normally.");
            return;
          }
          try {
            const next = (await agent.call("recordVoiceBaselineSample", [
              utteranceRms,
              true,
            ])) as VoiceBaseline;
            if (next) setVoiceBaseline(next);
            setVoiceError(null);
          } catch (err) {
            setVoiceError(
              err instanceof Error ? err.message : "Calibration failed."
            );
          } finally {
            setVoiceStatus("idle");
          }
          return;
        }

        const audioBlob = new Blob(chunks, { type: blobType });
        if (audioBlob.size === 0) {
          setVoiceStatus("idle");
          setVoiceError("Recording was empty. Hold or tap to speak.");
          return;
        }

        setVoiceStatus("transcribing");
        try {
          const form = new FormData();
          form.append("audio", audioBlob, `clip.${ext}`);
          form.append("sessionId", sessionId);

          const res = await fetch("/api/transcribe", {
            method: "POST",
            body: form,
          });
          const data = (await res.json()) as {
            transcript?: string;
            error?: string;
          };

          if (!res.ok) {
            setVoiceError(data.error || `Transcription failed (${res.status}).`);
            return;
          }

          const transcript = (data.transcript ?? "").trim();
          if (!transcript) {
            setVoiceError("No speech detected in clip. Try again.");
            return;
          }

          setVoiceError(null);
          if (autoSendRef.current) {
            setPendingVoiceRms(null);
            await sendMessage(
              { text: transcript },
              utteranceRms > 0 ? { body: { voiceRms: utteranceRms } } : undefined
            );
          } else {
            setComposerText((prev) =>
              prev.trim() ? `${prev.trim()} ${transcript}` : transcript
            );
            setPendingVoiceRms(utteranceRms > 0 ? utteranceRms : null);
          }
        } catch (err) {
          setVoiceError(
            err instanceof Error ? err.message : "Transcription request failed."
          );
        } finally {
          setVoiceStatus("idle");
        }
      };

      recorder.start();

      const startedAt = Date.now();
      tickTimerRef.current = window.setInterval(() => {
        const elapsed = Math.floor((Date.now() - startedAt) / 1000);
        setVoiceSeconds(elapsed);
        if (elapsed >= VOICE_MAX_RECORDING_SECONDS) {
          stopRecording();
        }
      }, 250);
    },
    [agent, cleanupAudioResources, computeUtteranceRms, sendMessage, sessionId, status, stopRecording]
  );

  const handleMicPointerDown = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      pressStartRef.current = Date.now();
      suppressClickRef.current = true;
      if (voiceStatusRef.current === "recording" || voiceStatusRef.current === "calibrating") {
        stopRecording();
      } else if (voiceStatusRef.current === "idle") {
        void startRecording("transcribe");
      }
    },
    [startRecording, stopRecording]
  );

  const handleMicPointerUp = useCallback(() => {
    const heldMs = Date.now() - pressStartRef.current;
    // Hold-to-talk: releasing after >= 400ms stops immediately; short tap keeps recording open.
    if (
      heldMs >= 400 &&
      (voiceStatusRef.current === "recording" ||
        voiceStatusRef.current === "calibrating")
    ) {
      stopRecording();
    }
  }, [stopRecording]);

  const handleMicClick = useCallback(() => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    // Keyboard activation fallback (Enter/Space)
    if (voiceStatusRef.current === "recording" || voiceStatusRef.current === "calibrating") {
      stopRecording();
    } else if (voiceStatusRef.current === "idle") {
      void startRecording("transcribe");
    }
  }, [startRecording, stopRecording]);

  // Optional browser speechSynthesis readout when replies finish streaming.
  const prevBusyRef = useRef<boolean>(false);
  const lastSpokenIdRef = useRef<string | null>(null);
  const isBusyNow = status === "streaming" || status === "submitted";
  useEffect(() => {
    const finished = prevBusyRef.current && !isBusyNow;
    prevBusyRef.current = isBusyNow;
    if (!finished || !readRepliesAloud) return;
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;

    const lastAssistant = [...messages]
      .reverse()
      .find((m) => m.role === "assistant");
    if (!lastAssistant || lastAssistant.id === lastSpokenIdRef.current) return;

    const textParts = Array.isArray(lastAssistant.parts)
      ? lastAssistant.parts
          .filter(
            (p) =>
              (p as unknown as Record<string, unknown>).type === "text" &&
              typeof (p as unknown as Record<string, unknown>).text === "string"
          )
          .map((p) => String((p as unknown as Record<string, unknown>).text))
      : [];
    const spoken = stripCodeForSpeech(textParts.join(" "));
    if (!spoken) return;

    lastSpokenIdRef.current = lastAssistant.id;
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(spoken);
    window.speechSynthesis.speak(utter);
  }, [isBusyNow, messages, readRepliesAloud]);

  const handleSubmitMessage = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault();
      const text = composerText.trim();
      if (!text || status === "streaming" || status === "submitted") return;
      const rmsToSend = pendingVoiceRms;
      setComposerText("");
      setPendingVoiceRms(null);
      await sendMessage(
        { text },
        rmsToSend && rmsToSend > 0 ? { body: { voiceRms: rmsToSend } } : undefined
      );
    },
    [composerText, pendingVoiceRms, sendMessage, status]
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

  const stepLine =
    cooldown.status === "running"
      ? "SNAPSHOT ✓ · COPY FACTS … · FACT CHECK …"
      : cooldown.status === "waiting_confirmation"
        ? "SNAPSHOT ✓ · COPY FACTS ✓ · FACT CHECK ✓"
        : cooldown.status === "blocked"
          ? `SNAPSHOT ✓ · COPY FACTS ✓ · FACT CHECK ⚠ ${cooldown.factCheck?.mismatches[0]?.field ?? "BLOCKED"}`
          : cooldown.status === "applied"
            ? "SNAPSHOT ✓ · COPY FACTS ✓ · FACT CHECK ✓ · VENTED ✓"
            : `WORKFLOW · ${cooldown.status.toUpperCase()}`;

  return (
    <div className="app-shell" data-band={health.band}>
      <div className="device-frame">
        {/* Top Bezel */}
        <header className="top-bezel">
          <div className="brand-plate">
            <span className="screw" aria-hidden="true" />
            <div>
              <h1 className="brand-title">
                COOLDOWN
                <span className="caption-pill">GEN {generation}</span>
              </h1>
              <div className="brand-meta">
                PANEL / LLAMA 3.3 / PRESSURE GUARD / SQLITE DO
              </div>
            </div>
          </div>

          <div className="bezel-controls">
            <span className="caption-pill" title={`Session: ${sessionId}`}>
              <span
                className={`conn-dot ${connected ? "online" : "offline"}`}
                aria-hidden="true"
              />
              <span className="conn-label">
                {connected ? "ONLINE" : "LINKING"}
              </span>
            </span>
            <button
              type="button"
              className="btn btn-dark header-cooldown-btn"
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
              {archiving ? "Saving…" : "Archive"}
            </button>
            <button
              type="button"
              className="btn mobile-facts-btn"
              onClick={() => setPanelOpen(true)}
              aria-expanded={panelOpen}
            >
              Specs ({populatedCount}
              {pendingConstraints.length > 0
                ? ` · ${pendingConstraints.length}!`
                : ""}
              )
            </button>
            <span className="screw" aria-hidden="true" />
          </div>
        </header>

        {/* Hazard-stripe Error Banner */}
        {error && (
          <div className="hazard-banner" role="alert">
            <div className="hazard-inner">
              <strong>Fault /</strong>
              {error.message || "Unable to complete response."}
            </div>
            <button
              type="button"
              className="btn"
              onClick={() => clearError?.()}
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Mobile Compact Gauge Strip */}
        <div className="mobile-gauge-strip" role="status" aria-live="polite">
          <div className="mobile-gauge-row">
            <div className="mobile-gauge-left">
              <PressureGauge score={health.score} mini />
              <span className="mobile-readout">
                {health.score}/100 · {health.band.toUpperCase()}
              </span>
            </div>
            <button
              type="button"
              className="btn btn-dark"
              style={{ minHeight: 32, padding: "4px 9px", fontSize: 10 }}
              onClick={() => void handleStartCooldown()}
              disabled={cooldownBusy || !connected}
            >
              Cooldown
            </button>
          </div>
          <span className="disclaimer-line">{HEALTH_DISCLAIMER}</span>
        </div>

        {/* Main Workspace */}
        <div className="panel-grid">
          {/* Engineer's Logbook */}
          <main className="logbook-pane">
            <div className="logbook-scroll" ref={scrollRef}>
              {messages.length === 0 ? (
                <div className="empty-log">
                  <span className="caption-pill">LOGBOOK / READY</span>
                  <h2>Cool the session before you cut corners</h2>
                  <p>
                    Every turn is logged on grid paper, facts are extracted into
                    the clipped spec sheet separately from conversation pressure,
                    and every code change passes the deterministic Pressure
                    Guard first.
                  </p>
                  <div className="starter-list">
                    {STARTER_PROMPTS.map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        className="btn starter-item"
                        onClick={() => setComposerText(prompt)}
                      >
                        {prompt}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                messages.map((msg) => {
                  if (!timestamps.has(msg.id)) {
                    timestamps.set(msg.id, formatClock());
                  }
                  const stamp = timestamps.get(msg.id) ?? "";
                  const parts = Array.isArray(msg.parts) ? msg.parts : [];
                  return (
                    <article
                      key={msg.id}
                      className={`log-entry ${msg.role === "user" ? "user" : "assistant"}`}
                    >
                      <div className="log-header">
                        <span
                          className={`log-tag ${msg.role === "user" ? "user" : "assistant"}`}
                        >
                          {msg.role === "user" ? "YOU" : "AGENT"}
                        </span>
                        <span className="log-time">{stamp}</span>
                      </div>
                      {parts.map((part, idx) => {
                        const rec = part as unknown as Record<string, unknown>;
                        if (rec.type === "text" && typeof rec.text === "string") {
                          if (!rec.text.trim()) return null;
                          return (
                            <div key={idx} className="log-body">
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
                            <GuardSafetyTag
                              key={callId || idx}
                              part={rec}
                              recordedDecision={guardDecisionByCallId.get(callId)}
                              onDecide={handleGuardDecision}
                            />
                          );
                        }
                        return null;
                      })}
                    </article>
                  );
                })
              )}

              {isBusy && (
                <div className="working-readout" role="status">
                  ● LOGGING RESPONSE / LLAMA 3.3…
                </div>
              )}
            </div>

            <div className="composer-bar">
              {(voiceStatus === "recording" ||
                voiceStatus === "calibrating" ||
                voiceStatus === "transcribing") && (
                <div className="voice-active-bar" role="status" aria-live="polite">
                  <span className="voice-rec-dot" aria-hidden="true" />
                  <span className="voice-status-text">
                    {voiceStatus === "calibrating"
                      ? `CALIBRATING NORMAL VOICE · ${formatSeconds(voiceSeconds)} / 0:${VOICE_MAX_RECORDING_SECONDS}`
                      : voiceStatus === "transcribing"
                        ? "TRANSCRIBING WITH WHISPER…"
                        : `REC · ${formatSeconds(voiceSeconds)} / 0:${VOICE_MAX_RECORDING_SECONDS}`}
                  </span>
                  {voiceStatus !== "transcribing" && (
                    <span className="voice-level-track" aria-hidden="true">
                      <span
                        className="voice-level-fill"
                        style={{ width: `${voiceLevel}%` }}
                      />
                    </span>
                  )}
                </div>
              )}

              {voiceError && (
                <div className="voice-error-line" role="alert">
                  <strong>VOICE /</strong> {voiceError}
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ minHeight: 24, padding: "1px 6px", fontSize: 9.5 }}
                    onClick={() => setVoiceError(null)}
                  >
                    Dismiss
                  </button>
                </div>
              )}

              <form className="composer-form" onSubmit={handleSubmitMessage}>
                <div className="composer-wrap">
                  <label className="composer-label" htmlFor="log-entry-input">
                    NEW LOG ENTRY / SHIFT+ENTER FOR NEWLINE
                    {pendingVoiceRms ? " · VOICE RMS ATTACHED" : ""}
                  </label>
                  <textarea
                    id="log-entry-input"
                    className="composer-input"
                    rows={1}
                    placeholder="Log bug or tap mic…"
                    value={composerText}
                    onChange={(e) => setComposerText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        void handleSubmitMessage();
                      }
                    }}
                  />
                </div>
                <button
                  type="button"
                  className={`btn mic-btn${
                    voiceStatus === "recording" || voiceStatus === "calibrating"
                      ? " recording"
                      : ""
                  }`}
                  onPointerDown={handleMicPointerDown}
                  onPointerUp={handleMicPointerUp}
                  onPointerCancel={handleMicPointerUp}
                  onClick={handleMicClick}
                  disabled={isBusy || voiceStatus === "transcribing"}
                  aria-pressed={
                    voiceStatus === "recording" || voiceStatus === "calibrating"
                  }
                  aria-label={
                    voiceStatus === "recording" || voiceStatus === "calibrating"
                      ? "Stop recording"
                      : "Hold or tap to record voice message"
                  }
                  title="Tap to start/stop, or hold to talk (max 30s)"
                >
                  <MicIcon
                    active={
                      voiceStatus === "recording" ||
                      voiceStatus === "calibrating"
                    }
                  />
                  <span>
                    {voiceStatus === "recording" ||
                    voiceStatus === "calibrating"
                      ? "STOP"
                      : voiceStatus === "transcribing"
                        ? "…"
                        : "MIC"}
                  </span>
                </button>
                {isBusy ? (
                  <button
                    type="button"
                    className="btn btn-hot composer-send"
                    onClick={() => stop()}
                  >
                    STOP
                  </button>
                ) : (
                  <button
                    type="submit"
                    className="btn btn-dark composer-send"
                    disabled={!composerText.trim()}
                  >
                    LOG
                  </button>
                )}
              </form>

              <div className="voice-meta-row">
                <span className="voice-privacy">
                  Audio transcribed, never stored. Max 30s.
                </span>
                <div className="voice-options">
                  <button
                    type="button"
                    className="btn btn-ghost voice-cal-btn"
                    disabled={
                      !connected || isBusy || voiceStatus === "transcribing"
                    }
                    onClick={() => {
                      if (voiceStatus === "calibrating") {
                        stopRecording();
                      } else {
                        void startRecording("calibrate");
                      }
                    }}
                    title="Say a normal sentence to set your personal loudness baseline"
                  >
                    {voiceStatus === "calibrating"
                      ? "Finish cal"
                      : voiceBaseline.calibrated
                        ? "Baseline: ready"
                        : `Calibrate (${voiceBaseline.samples.length}/2)`}
                  </button>
                  <label className="voice-toggle">
                    <input
                      type="checkbox"
                      checked={autoSendVoice}
                      onChange={(e) => setAutoSendVoice(e.target.checked)}
                    />
                    <span>Auto-send</span>
                  </label>
                  <label className="voice-toggle">
                    <input
                      type="checkbox"
                      checked={readRepliesAloud}
                      onChange={(e) => {
                        setReadRepliesAloud(e.target.checked);
                        if (
                          !e.target.checked &&
                          typeof window !== "undefined" &&
                          "speechSynthesis" in window
                        ) {
                          window.speechSynthesis.cancel();
                        }
                      }}
                    />
                    <span>Read replies</span>
                  </label>
                </div>
              </div>
            </div>
          </main>

          {/* Mobile Drawer Backdrop */}
          <div
            className={`panel-backdrop${panelOpen ? " open" : ""}`}
            onClick={() => setPanelOpen(false)}
            aria-hidden="true"
          />

          {/* Right Thermostat & Spec Sheet Panel */}
          <aside
            className={`instrument-pane${panelOpen ? " open" : ""}`}
            aria-label="Pressure gauge and session spec sheet"
          >
            <div className="drawer-mobile-head">
              <span className="caption-pill">PANEL / SPECS</span>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setPanelOpen(false)}
              >
                Close
              </button>
            </div>

            {/* Analog Pressure Gauge + Vent Button */}
            <section className="gauge-module" aria-label="Pressure gauge">
              <div className="module-bar">
                <span className="module-kicker">
                  THERMOSTAT / EWMA α=0.45
                </span>
                <span className={`band-stamp ${health.band}`}>
                  {health.band}
                </span>
              </div>

              <div className="gauge-and-vent">
                <div className="dial-wrap">
                  <PressureGauge score={health.score} />
                </div>
                <button
                  type="button"
                  className="vent-button"
                  onClick={() => void handleStartCooldown()}
                  disabled={cooldownBusy || !connected}
                  aria-label="Start Cooldown clean-room restart workflow"
                >
                  <VentIcon />
                  <span>Cooldown</span>
                </button>
              </div>

              <div
                className={`readout-screen${cooldown.status === "blocked" ? " flash-amber" : ""}`}
                role="meter"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={health.score}
              >
                <div className="readout-primary">
                  PRESSURE {health.score} / 100 · {health.band.toUpperCase()}
                </div>
                <p className="readout-reason">{health.reason}</p>
                <div className="readout-chips">
                  <span className="readout-chip">tone: {health.tone_label}</span>
                  <span className="readout-chip">
                    clues: {Math.round(health.text_clue_score)}
                  </span>
                  <span className="readout-chip">
                    beh: {Math.round(health.behavior_score)}
                  </span>
                  <span className="readout-chip">
                    rej: {health.behavior_signals.rejected_suggestions_count}
                  </span>
                  <span className="readout-chip">turn: {health.turn_index}</span>
                  {health.voice_label && (
                    <span
                      className={`readout-chip${
                        health.voice_label === "frustrated" ? " warn" : ""
                      }`}
                    >
                      voice:{" "}
                      {health.voice_ratio != null
                        ? `${health.voice_label} (${health.voice_ratio.toFixed(1)}x)`
                        : health.voice_label}
                    </span>
                  )}
                  {health.used_fallback && (
                    <span className="readout-chip warn">fallback</span>
                  )}
                </div>
              </div>

              <p className="disclaimer-line">{HEALTH_DISCLAIMER}</p>
            </section>

            {/* Confirm Constraints Safety Tags */}
            {pendingConstraints.length > 0 && (
              <section
                className="safety-tag elevated"
                aria-label="Confirm constraints"
              >
                <div className="safety-tag-header">
                  <div className="safety-tag-title">
                    <span className="eyelet" aria-hidden="true" />
                    <span>CONSTRAINTS / CONFIRMATION REQUIRED</span>
                  </div>
                  <span className="band-stamp elevated">
                    {pendingConstraints.length} PENDING
                  </span>
                </div>
                <p className="tag-summary">
                  Chat text is untrusted — confirm only constraints you actually
                  want enforced.
                </p>
                {pendingConstraints.map((item) => (
                  <div
                    key={item.id}
                    className={`safety-tag${item.suspicious ? " high" : ""}`}
                    style={{ boxShadow: "none", padding: 9 }}
                  >
                    <div className="tag-summary">
                      {item.suspicious && (
                        <>
                          <span className="band-stamp high">SUSPICIOUS</span>{" "}
                        </>
                      )}
                      {item.text}
                    </div>
                    {item.suspicious_reason && (
                      <div className="tag-flag hard">
                        {item.suspicious_reason}
                      </div>
                    )}
                    <div className="tag-btn-row">
                      <button
                        type="button"
                        className="btn btn-dark"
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

            {/* Clipped Spec Sheet (Session Facts) */}
            <form className="spec-sheet" onSubmit={handleSaveFacts}>
              <div className="binder-clip" aria-hidden="true">
                SPEC
              </div>
              <div className="module-bar">
                <span className="caption-pill">SESSION FACTS</span>
                <span className="module-kicker">technical_state</span>
              </div>

              <SpecRow
                label="Goal"
                field="goal"
                value={draft.goal}
                locked={lockedSet.has("goal")}
                placeholder="What bug are we isolating?"
                onChange={handleFieldChange}
                onUnlock={handleUnlockField}
              />

              <SpecRow
                label="Failing tests"
                field="failing_tests"
                value={draft.failing_tests}
                locked={lockedSet.has("failing_tests")}
                placeholder="tests/auth.test.ts: missing API_URL"
                onChange={handleFieldChange}
                onUnlock={handleUnlockField}
              />

              <SpecRow
                label="Constraints (checklist)"
                field="constraints"
                value={draft.constraints}
                locked={lockedSet.has("constraints")}
                placeholder="Do not add new dependencies"
                onChange={handleFieldChange}
                onUnlock={handleUnlockField}
              >
                {technicalState.constraints.length > 0 && (
                  <ul className="constraint-checklist">
                    {technicalState.constraints.map((c, idx) => (
                      <li key={idx}>
                        <span className="check-box" aria-hidden="true">
                          ✓
                        </span>
                        <span>{c}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </SpecRow>

              <SpecRow
                label="Tried approaches"
                field="tried_approaches"
                value={draft.tried_approaches}
                locked={lockedSet.has("tried_approaches")}
                placeholder="Moved API_URL check inside function"
                onChange={handleFieldChange}
                onUnlock={handleUnlockField}
              />

              <SpecRow
                label="Latest attempt"
                field="latest_attempt"
                value={draft.latest_attempt}
                locked={lockedSet.has("latest_attempt")}
                placeholder="Checked wrangler.jsonc bindings"
                onChange={handleFieldChange}
                onUnlock={handleUnlockField}
              />

              <SpecRow
                label="Next step"
                field="next_step"
                value={draft.next_step}
                locked={lockedSet.has("next_step")}
                placeholder="Add minimal reproduction test"
                onChange={handleFieldChange}
                onUnlock={handleUnlockField}
              />

              <SpecRow
                label="Relevant code (JSON snippets)"
                field="relevant_code"
                value={draft.relevant_code}
                locked={lockedSet.has("relevant_code")}
                monoTall
                placeholder='{"src/auth.ts": "export function refresh() {}"}'
                onChange={handleFieldChange}
                onUnlock={handleUnlockField}
              />

              <div className="spec-footer">
                <span
                  className={`status-note${saveMessage ? ` ${saveMessage.kind}` : ""}`}
                >
                  {saveMessage
                    ? saveMessage.text
                    : dirtyFields.size > 0
                      ? `${dirtyFields.size} unsaved`
                      : `${technicalState.user_edited_fields.length} locked`}
                </span>
                <button
                  type="submit"
                  className="btn btn-dark"
                  disabled={savingFacts || dirtyFields.size === 0}
                >
                  {savingFacts ? "Saving…" : "Save specs"}
                </button>
              </div>
            </form>

            {/* Archive & Audit Strip */}
            <section className="archive-strip" aria-label="Archives and audit trail">
              <span>
                ARCHIVES <strong>{archivesCount}</strong> · GUARD{" "}
                <strong>{guardDecisions.length}</strong> · HANDOFF{" "}
                <strong>{handoffAudits.length}</strong>
              </span>
              <button
                type="button"
                className="btn"
                style={{ minHeight: 30, padding: "4px 10px", fontSize: 10 }}
                onClick={handleArchiveChat}
                disabled={archiving}
              >
                {archiving ? "…" : "Archive"}
              </button>
            </section>
          </aside>
        </div>
      </div>

      {/* Cooldown Vent / Handoff Review Modal */}
      {cooldownModalOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Cooldown Handoff Review"
        >
          <div className="modal-card">
            <div className="module-bar">
              <div>
                <h2 className="modal-title">COOLDOWN / VENT SEQUENCE</h2>
                <div className="module-kicker">
                  {cooldown.workflowId
                    ? `${cooldown.workflowId} / ATTEMPT ${cooldown.attempt}`
                    : "INITIALIZING WORKFLOW"}
                </div>
              </div>
              <span
                className={`band-stamp ${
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

            <div
              className={`step-screen${cooldown.status === "blocked" ? " blocked" : ""}`}
            >
              {stepLine}
            </div>

            {cooldown.error && (
              <div className="hazard-inner">
                <strong>Fault /</strong> {cooldown.error}
              </div>
            )}

            {cooldown.factCheck && (
              <div
                className={`fact-check-box ${
                  cooldown.factCheck.passed ? "passed" : "blocked"
                }`}
              >
                <strong>
                  FACT CHECK / {cooldown.factCheck.status.replace(/_/g, " ").toUpperCase()}
                </strong>
                {cooldown.factCheck.mismatches.length === 0 ? (
                  <div style={{ marginTop: 4 }}>
                    Strict fields match verbatim and paraphrase check passed.
                  </div>
                ) : (
                  <ul className="tag-flags" style={{ marginTop: 6 }}>
                    {cooldown.factCheck.mismatches.map((m, i) => (
                      <li key={i} className="tag-flag hard">
                        [{m.kind}] {m.field}: {m.reason}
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
              <div>
                <div className="spec-label" style={{ marginBottom: 4 }}>
                  Strict Snapshot Fields (verbatim, read-only)
                </div>
                <pre className="inset-code">
                  <code>
                    {JSON.stringify(cooldown.strictFields, null, 2)}
                  </code>
                </pre>
              </div>
            )}

            {(cooldown.status === "waiting_confirmation" ||
              cooldown.status === "blocked") && (
              <>
                <div className="spec-row" style={{ borderBottom: "none", paddingBottom: 0 }}>
                  <label className="spec-label" htmlFor="cd-goal">
                    Neutral goal (LLM-written, editable)
                  </label>
                  <textarea
                    id="cd-goal"
                    className="spec-textarea"
                    value={handoffGoal}
                    onChange={(e) => setHandoffGoal(e.target.value)}
                  />
                </div>
                <div className="spec-row" style={{ borderBottom: "none", paddingBottom: 0 }}>
                  <label className="spec-label" htmlFor="cd-next">
                    Next step (LLM-written, editable)
                  </label>
                  <textarea
                    id="cd-next"
                    className="spec-textarea"
                    value={handoffNextStep}
                    onChange={(e) => setHandoffNextStep(e.target.value)}
                  />
                </div>
                <div className="spec-row" style={{ borderBottom: "none", paddingBottom: 0 }}>
                  <label className="spec-label" htmlFor="cd-tried">
                    Tried approaches (one per line)
                  </label>
                  <textarea
                    id="cd-tried"
                    className="spec-textarea"
                    value={handoffTried}
                    onChange={(e) => setHandoffTried(e.target.value)}
                  />
                </div>

                {cooldown.status === "blocked" && (
                  <div>
                    <label className="spec-label" htmlFor="cd-override">
                      Audited manual override reason (required)
                    </label>
                    <input
                      id="cd-override"
                      type="text"
                      className="tag-input"
                      style={{ marginTop: 4 }}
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
                      className="btn btn-hot"
                      disabled={cooldownBusy || !overrideReason.trim()}
                      onClick={() => void handleCooldownOverride()}
                    >
                      Manual override &amp; vent
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-dark"
                      disabled={cooldownBusy || !cooldown.factCheck?.passed}
                      onClick={() => void handleCooldownApply()}
                    >
                      Confirm &amp; vent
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
                    ? `Vented cleanly — now on GEN ${generation}.`
                    : `Workflow ${cooldown.status}.`}
                </span>
                <button
                  type="button"
                  className="btn btn-dark"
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
