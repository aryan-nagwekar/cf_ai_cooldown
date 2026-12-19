import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/ai-chat/react";
import {
  HEALTH_DISCLAIMER,
  createEmptyTechnicalState,
  createInitialHealthSnapshot,
  type CooldownAgentState,
  type EditableTechnicalField,
  type HealthSnapshot,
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
  const [composerText, setComposerText] = useState<string>("");

  const [generation, setGeneration] = useState<number>(1);
  const [technicalState, setTechnicalState] = useState<TechnicalState>(() =>
    createEmptyTechnicalState(1)
  );
  const [health, setHealth] = useState<HealthSnapshot>(() =>
    createInitialHealthSnapshot(1)
  );
  const [archivesCount, setArchivesCount] = useState<number>(0);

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
      // Preserve in-progress user edits for any dirty fields.
      for (const field of dirtyRef.current) {
        next[field] = prev[field];
      }
      return next;
    });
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
    },
  });

  const { messages, sendMessage, status, stop, error, clearError } = useAgentChat({ agent });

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
        };
        if (cancelled || !data) return;
        setGeneration(data.generation);
        applyServerTechnicalState(data.technicalState);
        if (data.health) setHealth(data.health);
        setArchivesCount(data.archivesCount ?? 0);
      } catch (err) {
        console.error("Failed to fetch dashboard state:", err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [agent, applyServerTechnicalState, connected]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, status]);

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
      setArchivesCount(Array.isArray(archives) ? archives.length : archivesCount + 1);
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
              Llama 3.3 debugging · Facts separated from chat history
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
            Session facts ({populatedCount})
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
                  Chat naturally about your bug. Technical facts are extracted
                  into durable SQLite state separately from conversation tone,
                  and any edit you make takes permanent precedence over the AI.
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
                const text = (msg.parts ?? [])
                  .filter(
                    (p): p is { type: "text"; text: string } =>
                      p.type === "text"
                  )
                  .map((p) => p.text)
                  .join("");

                return (
                  <div
                    key={msg.id}
                    className={`msg-row ${msg.role === "user" ? "user" : "assistant"}`}
                  >
                    <span className="msg-role">
                      {msg.role === "user" ? "You" : "Cooldown Assistant"}
                    </span>
                    <div className="msg-bubble">
                      <MessageContent text={text} />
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

        {/* Right Side Panel: Health Meter + Session Facts */}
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
              <span className="chip">turn: {health.turn_index}</span>
              {health.used_fallback && (
                <span className="chip fallback">fallback used</span>
              )}
            </div>

            <p className="health-disclaimer">{HEALTH_DISCLAIMER}</p>
          </section>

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
              label="Constraints (one per line)"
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
              label="Relevant code (JSON map)"
              field="relevant_code"
              value={draft.relevant_code}
              locked={lockedSet.has("relevant_code")}
              mono
              placeholder='{"src/auth.ts": "token validation helper"}'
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

          {/* Archive Card */}
          <section className="card" aria-label="Chat archives">
            <div className="archive-row">
              <span>
                Archived transcripts: <strong>{archivesCount}</strong>
              </span>
              <button
                type="button"
                className="btn"
                onClick={handleArchiveChat}
                disabled={archiving}
              >
                {archiving ? "Archiving…" : "Archive Gen " + generation}
              </button>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
