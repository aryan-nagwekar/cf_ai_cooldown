import type { VoiceSignalLabel } from "./voice-signal";
import {
  HEALTH_DISCLAIMER,
  createEmptyBehaviorSignals,
  type BehaviorSignals,
  type HealthBand,
  type HealthSnapshot,
  type ToneLabel,
} from "./types";

/**
 * Pressure / Health Meter scoring (0-100, EWMA alpha = 0.45):
 * Higher score = worse session state (PRESSURE goes UP when the session is going badly).
 * Bands: calm (0-34), elevated (35-64), high (65-100). Cooldown vents it back toward calm.
 */
export const HEALTH_EWMA_ALPHA = 0.45;
export const TONE_WEIGHT = 0.45;
export const BEHAVIOR_WEIGHT = 0.55;
/**
 * When a voice turn carries a positive voice-frustration score (louder than
 * the user's baseline + negative wording), voice contributes a small 12%
 * share while text tone (40%) and session behavior (48%) remain dominant.
 */
export const VOICE_SIGNAL_WEIGHT = 0.12;
export const VOICE_MODE_TONE_WEIGHT = 0.4;
export const VOICE_MODE_BEHAVIOR_WEIGHT = 0.48;
export const TONE_CLASS_SUBWEIGHT = 0.7;
export const TEXT_CLUE_SUBWEIGHT = 0.3;
export const FALLBACK_TEXT_CLUE_WEIGHT = TEXT_CLUE_SUBWEIGHT;

export type ClassifiedToneLabel = Exclude<ToneLabel, "unknown">;

export const TONE_LABEL_SCORES: Record<ClassifiedToneLabel, number> = {
  neutral: 0,
  frustrated: 55,
  hostile: 95,
};

/**
 * Down-weighted score when the 3B classifier alone outputs "frustrated" while
 * both deterministic text clues and behavior signals are zero.
 */
export const LONE_FRUSTRATED_SCORE = 20;

/**
 * Minimum tone score floor when the classifier confidently reports "hostile"
 * so zero text clues do not dilute it down to 66.5.
 */
export const HOSTILE_MIN_TONE_SCORE = 95;

const TECHNICAL_ACRONYMS = new Set([
  "API",
  "URL",
  "URI",
  "HTTP",
  "HTTPS",
  "SQL",
  "CSS",
  "HTML",
  "JSON",
  "XML",
  "DOM",
  "CLI",
  "SDK",
  "ENV",
  "CPU",
  "GPU",
  "RAM",
  "TCP",
  "UDP",
  "DNS",
  "TLS",
  "SSL",
  "SSH",
  "JWT",
  "CORS",
  "CSRF",
  "REST",
  "CRUD",
  "ORM",
  "NPM",
  "NPX",
  "CI",
  "CD",
  "PR",
  "ID",
  "UUID",
  "EOF",
  "NAN",
  "NULL",
  "TRUE",
  "FALSE",
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
  "OK",
  "UI",
  "UX",
  "DB",
  "DO",
  "AI",
  "LLM",
  "EWMA",
  "HITL",
  "TS",
  "JS",
  "JSX",
  "TSX",
  "MD",
  "YAML",
  "TOML",
  "CSV",
  "SVG",
  "PNG",
  "PDF",
  "UTF",
  "ASCII",
  "REGEX",
  "AWS",
  "GCP",
  "CF",
  "KV",
  "RPC",
  "WS",
  "WSS",
  "TTL",
  "LRU",
  "AST",
  "SSR",
  "CSR",
  "SPA",
  "HMR",
  "LTS",
  "ESM",
  "CJS",
  "ERR",
  "WARN",
  "INFO",
  "DEBUG",
  "TODO",
  "FIXME",
  "NOTE",
  "HACK",
  "TCP",
  "IPC",
  "PID",
  "TTY",
  "EOF",
  "MIME",
  "CORS",
  "HTML",
  "SDK",
  "IDE",
  "EOL",
  "SDK",
  "SQLITE",
  "WRANGLER",
  "VITE",
  "NODE",
  "REACT",
]);

const FRUSTRATION_PHRASES: readonly string[] = [
  "still failing",
  "still broken",
  "still doesn't work",
  "still not working",
  "doesn't work",
  "does not work",
  "didn't work",
  "did not work",
  "not working",
  "keeps failing",
  "same error",
  "same failure",
  "again and again",
  "ugh",
  "frustrated",
  "frustrating",
  "stuck",
  "nothing works",
  "wasting time",
  "already tried",
  "wrong again",
  "why won't",
  "makes no sense",
  "fed up",
  "come on",
  "broken again",
  "annoying",
];

const HOSTILITY_PHRASES: readonly string[] = [
  "useless",
  "stupid",
  "garbage",
  "trash",
  "terrible",
  "horrible",
  "hate this",
  "idiot",
  "dumb",
  "ridiculous",
  "pathetic",
  "worst",
  "shut up",
  "completely broken",
  "worthless",
  "clueless",
];

const FAILURE_PHRASES: readonly string[] = [
  "error:",
  "typeerror",
  "referenceerror",
  "syntaxerror",
  "assertionerror",
  "failed",
  "failure",
  "failing",
  "exception",
  "traceback",
  "crash",
  "crashed",
  "broken",
  "doesn't work",
  "did not work",
  "didn't work",
  "not working",
  "exit code",
  "status 500",
  "timeout",
  "timed out",
];

export function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function getHealthBand(score: number): HealthBand {
  const clamped = clampScore(Math.round(score));
  if (clamped < 35) return "calm";
  if (clamped < 65) return "elevated";
  return "high";
}

/**
 * Strips fenced code blocks and inline code spans from message text
 * so code syntax, constants, and logs are never mistaken for shouted prose.
 */
export function stripCodeFromText(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/`[^`]*`/g, " ");
}

/**
 * Extracts real shouted prose words after removing code blocks, inline code,
 * URLs, identifiers containing underscores/digits, and common technical acronyms.
 */
export function findShoutedProseWords(text: string): string[] {
  const withoutCode = stripCodeFromText(text)
    // Remove URLs
    .replace(/https?:\/\/\S+/gi, " ")
    // Remove key=value / env assignment tokens
    .replace(/\b[A-Za-z0-9_.-]+=\S*/g, " ")
    // Remove dotted identifiers like process.env.API_URL or foo.BAR
    .replace(/\b[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+\b/g, " ")
    // Remove path-like tokens like /api/v1/FOO or src/BAR
    .replace(/\b[A-Za-z0-9_.-]*\/[A-Za-z0-9_./-]*\b/g, " ");

  const rawTokens = withoutCode.split(/\s+/);
  const shouted: string[] = [];

  for (const rawToken of rawTokens) {
    // Strip leading/trailing prose punctuation while keeping internal `_`, `-`, digits.
    const cleaned = rawToken.replace(/^[^A-Za-z0-9_]+|[^A-Za-z0-9_]+$/g, "");
    if (cleaned.length < 2) continue;
    // Ignore identifiers with underscores (e.g., API_URL, MAX_RETRIES, snake_case)
    if (cleaned.includes("_")) continue;
    // Ignore tokens containing digits (e.g., HTTP2, ERR404, SHA256, V2)
    if (/\d/.test(cleaned)) continue;
    // Ignore mixed-case / lowercase words
    if (!/^[A-Z]{2,}$/.test(cleaned)) continue;
    // Ignore known technical acronyms
    if (TECHNICAL_ACRONYMS.has(cleaned)) continue;

    shouted.push(cleaned);
  }

  return shouted;
}

export interface TextClueAnalysis {
  score: number;
  shoutedWords: string[];
  hasRepeatedPunctuation: boolean;
  frustrationMatches: string[];
  hostilityMatches: string[];
}

export function analyzeTextClues(text: string): TextClueAnalysis {
  const prose = stripCodeFromText(text);
  const lower = prose.toLowerCase();

  const shoutedWords = findShoutedProseWords(text);
  const shoutedScore =
    shoutedWords.length === 0
      ? 0
      : shoutedWords.length === 1
        ? 15
        : shoutedWords.length === 2
          ? 30
          : 40;

  const punctMatches = prose.match(/[!?]{2,}/g) ?? [];
  const hasRepeatedPunctuation = punctMatches.length > 0;
  const punctScore =
    punctMatches.length === 0 ? 0 : punctMatches.length === 1 ? 15 : 25;

  const frustrationMatches = FRUSTRATION_PHRASES.filter((phrase) =>
    lower.includes(phrase)
  );
  const frustrationScore = Math.min(35, frustrationMatches.length * 15);

  const hostilityMatches = HOSTILITY_PHRASES.filter((phrase) =>
    lower.includes(phrase)
  );
  const hostilityScore = Math.min(50, hostilityMatches.length * 25);

  const score = clampScore(
    shoutedScore + punctScore + frustrationScore + hostilityScore
  );

  return {
    score: round2(score),
    shoutedWords,
    hasRepeatedPunctuation,
    frustrationMatches,
    hostilityMatches,
  };
}

export function computeBehaviorScore(signals: BehaviorSignals): number {
  const repeated = Math.max(0, signals.repeated_same_error_count);
  const rejected = Math.max(0, signals.rejected_suggestions_count);
  const failed = Math.max(0, signals.consecutive_failed_attempts);

  const repeatedComponent = Math.min(50, repeated * 20);
  const rejectedComponent = Math.min(30, rejected * 15);
  const failedComponent = Math.min(45, failed * 15);

  return round2(clampScore(repeatedComponent + rejectedComponent + failedComponent));
}

export function computeEwma(
  rawScore: number,
  previousSmoothed: number | null,
  alpha = HEALTH_EWMA_ALPHA
): number {
  const clampedRaw = clampScore(rawScore);
  if (previousSmoothed === null || !Number.isFinite(previousSmoothed)) {
    return round2(clampedRaw);
  }
  return round2(
    clampScore(alpha * clampedRaw + (1 - alpha) * clampScore(previousSmoothed))
  );
}

export function extractErrorSignature(text: string): string | null {
  const normalizedLines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const line of normalizedLines) {
    const match = line.match(
      /((?:typeerror|referenceerror|syntaxerror|assertionerror|error:|exception:)[^\n—–]*)/i
    );
    if (match?.[1]) {
      return match[1]
        .trim()
        .toLowerCase()
        .replace(/\bline\s+\d+\b/g, "line N")
        .replace(/:\d+:\d+/g, ":N:N")
        .replace(/\s+/g, " ")
        .slice(0, 140);
    }
    if (/(?:failed|fail\s+)/i.test(line)) {
      return line
        .toLowerCase()
        .replace(/\bline\s+\d+\b/g, "line N")
        .replace(/:\d+:\d+/g, ":N:N")
        .replace(/\s+/g, " ")
        .slice(0, 140);
    }
  }
  return null;
}

export interface TurnBehaviorInput {
  message: string;
  previousSignals: BehaviorSignals;
  lastErrorSignature: string | null;
  /** Authoritative count of explicit Reject decisions from guard_decisions. */
  rejectedSuggestionsCountOverride?: number;
}

export interface TurnBehaviorResult {
  signals: BehaviorSignals;
  errorSignature: string | null;
}

export function updateBehaviorSignalsForTurn(
  input: TurnBehaviorInput
): TurnBehaviorResult {
  const lower = input.message.toLowerCase();
  const next: BehaviorSignals = {
    repeated_same_error_count: input.previousSignals.repeated_same_error_count,
    rejected_suggestions_count: input.previousSignals.rejected_suggestions_count,
    consecutive_failed_attempts: input.previousSignals.consecutive_failed_attempts,
  };

  const signature = extractErrorSignature(input.message);
  let lastSig = input.lastErrorSignature;

  if (signature) {
    if (lastSig && signature === lastSig) {
      next.repeated_same_error_count += 1;
    }
    lastSig = signature;
  }

  // Stage 3: rejected suggestions come strictly from explicit Guard Reject
  // button decisions recorded in SQLite (not phrase-matching heuristics).
  if (typeof input.rejectedSuggestionsCountOverride === "number") {
    next.rejected_suggestions_count = Math.max(
      0,
      input.rejectedSuggestionsCountOverride
    );
  }

  const looksLikeFailure =
    signature !== null ||
    FAILURE_PHRASES.some((phrase) => lower.includes(phrase));

  const looksLikeSuccess =
    /\b(?:that worked|fixed it|it works|tests? pass(?:ed|ing)?|resolved|solved|all green)\b/i.test(
      input.message
    );

  if (looksLikeSuccess && !looksLikeFailure) {
    next.consecutive_failed_attempts = 0;
    next.repeated_same_error_count = 0;
    lastSig = null;
  } else if (looksLikeFailure) {
    next.consecutive_failed_attempts += 1;
  }

  return { signals: next, errorSignature: lastSig };
}

export function buildHealthReason(params: {
  toneLabel: ToneLabel;
  usedFallback: boolean;
  textClues: TextClueAnalysis;
  behaviorSignals: BehaviorSignals;
  smoothedScore: number;
  voiceReason?: string | null;
  voiceScore?: number;
}): string {
  const parts: string[] = [];

  if (params.behaviorSignals.consecutive_failed_attempts >= 2) {
    const n = params.behaviorSignals.consecutive_failed_attempts;
    if (params.behaviorSignals.repeated_same_error_count >= 1) {
      parts.push(`${n} failed attempts on the same error`);
    } else {
      parts.push(`${n} consecutive failed attempts`);
    }
  } else if (params.behaviorSignals.repeated_same_error_count >= 1) {
    const n = params.behaviorSignals.repeated_same_error_count + 1;
    parts.push(`Same error repeated (${n}x)`);
  }

  if (params.behaviorSignals.rejected_suggestions_count >= 1) {
    const n = params.behaviorSignals.rejected_suggestions_count;
    parts.push(`${n} rejected suggestion${n === 1 ? "" : "s"}`);
  }

  if (params.textClues.shoutedWords.length >= 2) {
    parts.push(`${params.textClues.shoutedWords.length} shouted prose words`);
  }

  if (!params.usedFallback && params.toneLabel !== "neutral" && params.toneLabel !== "unknown") {
    if (
      params.toneLabel === "frustrated" &&
      params.textClues.score === 0 &&
      computeBehaviorScore(params.behaviorSignals) === 0
    ) {
      parts.push("mild classifier frustration signal (down-weighted)");
    } else {
      parts.push(`${params.toneLabel} message tone`);
    }
  }

  if (params.usedFallback) {
    parts.push("tone classifier fallback (text clues weighted 30%)");
  }

  if (params.voiceReason && (params.voiceScore ?? 0) > 0) {
    parts.push(params.voiceReason);
  } else if (params.voiceReason && parts.length === 0) {
    parts.push(params.voiceReason);
  }

  if (parts.length === 0) {
    if (params.smoothedScore >= 35) {
      return "Elevated session friction signals detected.";
    }
    return "Steady session — no repeated failures or escalation signals.";
  }

  const sentence = parts.join("; ");
  return sentence.charAt(0).toUpperCase() + sentence.slice(1) + ".";
}

export interface ComputeHealthTurnInput {
  generation: number;
  turnIndex: number;
  message: string;
  toneLabel: ToneLabel | null;
  usedFallback: boolean;
  behaviorSignals: BehaviorSignals;
  previousSmoothedScore: number | null;
  alpha?: number;
  now?: string;
  /** Optional voice-vs-baseline signal (only adds weight when > 0). */
  voiceScore?: number;
  voiceLabel?: VoiceSignalLabel;
  voiceRatio?: number | null;
  voiceReason?: string | null;
}

export interface ComputeHealthTurnOutput {
  snapshot: HealthSnapshot;
  textClues: TextClueAnalysis;
}

export function computeHealthForTurn(
  input: ComputeHealthTurnInput
): ComputeHealthTurnOutput {
  const textClues = analyzeTextClues(input.message);
  const behaviorScore = computeBehaviorScore(input.behaviorSignals);
  const classifiedLabel: ClassifiedToneLabel | null =
    !input.usedFallback &&
    input.toneLabel &&
    input.toneLabel !== "unknown"
      ? input.toneLabel
      : null;
  const effectiveToneLabel: ToneLabel = classifiedLabel ?? "unknown";

  // Pre-Stage-3 fix: down-weight a lone "frustrated" label from the 3B model
  // when deterministic text clues and session behavior are both zero.
  const isLoneFrustrated =
    classifiedLabel === "frustrated" &&
    textClues.score === 0 &&
    behaviorScore === 0;
  const toneClassScore =
    classifiedLabel === null
      ? 0
      : isLoneFrustrated
        ? LONE_FRUSTRATED_SCORE
        : TONE_LABEL_SCORES[classifiedLabel];

  // When the small-model classifier fails or times out, do not promote text
  // clues to 100% of the tone slot — keep them at the same 30% sub-weight.
  // Conversely, when the classifier confidently reports "hostile", do not let
  // zero text clues dilute its tone score below HOSTILE_MIN_TONE_SCORE.
  const blendedToneScore =
    classifiedLabel === null
      ? round2(clampScore(FALLBACK_TEXT_CLUE_WEIGHT * textClues.score))
      : round2(
          clampScore(
            TONE_CLASS_SUBWEIGHT * toneClassScore +
              TEXT_CLUE_SUBWEIGHT * textClues.score
          )
        );
  const messageToneScore =
    classifiedLabel === "hostile"
      ? Math.max(blendedToneScore, HOSTILE_MIN_TONE_SCORE)
      : blendedToneScore;

  const activeVoiceScore =
    typeof input.voiceScore === "number" && input.voiceScore > 0
      ? clampScore(input.voiceScore)
      : 0;

  const rawScore =
    activeVoiceScore > 0
      ? round2(
          clampScore(
            VOICE_MODE_TONE_WEIGHT * messageToneScore +
              VOICE_MODE_BEHAVIOR_WEIGHT * behaviorScore +
              VOICE_SIGNAL_WEIGHT * activeVoiceScore
          )
        )
      : round2(
          clampScore(
            TONE_WEIGHT * messageToneScore + BEHAVIOR_WEIGHT * behaviorScore
          )
        );
  const smoothedScore = computeEwma(
    rawScore,
    input.previousSmoothedScore,
    input.alpha ?? HEALTH_EWMA_ALPHA
  );
  const band = getHealthBand(smoothedScore);
  const reason = buildHealthReason({
    toneLabel: effectiveToneLabel,
    usedFallback: input.usedFallback,
    textClues,
    behaviorSignals: input.behaviorSignals,
    smoothedScore,
    voiceReason: input.voiceReason,
    voiceScore: activeVoiceScore,
  });

  const snapshot: HealthSnapshot = {
    generation: input.generation,
    turn_index: input.turnIndex,
    score: Math.round(smoothedScore),
    smoothed_score: smoothedScore,
    band,
    tone_label: effectiveToneLabel,
    used_fallback: input.usedFallback,
    text_clue_score: textClues.score,
    behavior_score: behaviorScore,
    raw_score: rawScore,
    reason,
    disclaimer: HEALTH_DISCLAIMER,
    behavior_signals: { ...input.behaviorSignals },
    voice_label: input.voiceLabel,
    voice_ratio: input.voiceRatio ?? null,
    voice_score: activeVoiceScore,
    updated_at: input.now ?? new Date().toISOString(),
  };

  return { snapshot, textClues };
}

export interface RestartRetainOptions {
  keepRepeatedError?: boolean;
  keepConsecutiveFailures?: boolean;
  keepRejectedSuggestions?: boolean;
}

/**
 * Pure helper for Stage 3 restart wiring:
 * Resets tone to 0 (neutral), while retaining behavior signals that remain factually true.
 */
export function computeRestartHealthState(
  previousSignals: BehaviorSignals,
  newGeneration: number,
  retain: RestartRetainOptions = {},
  now?: string
): HealthSnapshot {
  const keepRepeated = retain.keepRepeatedError ?? true;
  const keepFailed = retain.keepConsecutiveFailures ?? true;
  const keepRejected = retain.keepRejectedSuggestions ?? false;

  const retainedSignals: BehaviorSignals = {
    ...createEmptyBehaviorSignals(),
    repeated_same_error_count: keepRepeated
      ? Math.max(0, previousSignals.repeated_same_error_count)
      : 0,
    consecutive_failed_attempts: keepFailed
      ? Math.max(0, previousSignals.consecutive_failed_attempts)
      : 0,
    rejected_suggestions_count: keepRejected
      ? Math.max(0, previousSignals.rejected_suggestions_count)
      : 0,
  };

  const behaviorScore = computeBehaviorScore(retainedSignals);
  const rawScore = round2(clampScore(BEHAVIOR_WEIGHT * behaviorScore));
  const smoothedScore = rawScore;
  const band = getHealthBand(smoothedScore);

  const retainedParts: string[] = [];
  if (retainedSignals.consecutive_failed_attempts > 0) {
    retainedParts.push(
      `${retainedSignals.consecutive_failed_attempts} unresolved failed attempt${
        retainedSignals.consecutive_failed_attempts === 1 ? "" : "s"
      }`
    );
  }
  if (retainedSignals.repeated_same_error_count > 0) {
    retainedParts.push(
      `repeated error (${retainedSignals.repeated_same_error_count + 1}x)`
    );
  }
  if (retainedSignals.rejected_suggestions_count > 0) {
    retainedParts.push(
      `${retainedSignals.rejected_suggestions_count} rejected suggestion${
        retainedSignals.rejected_suggestions_count === 1 ? "" : "s"
      }`
    );
  }

  const reason =
    retainedParts.length > 0
      ? `Tone reset on restart; retained factual signals: ${retainedParts.join(", ")}.`
      : "Clean restart — tone reset to 0 with no active failure signals.";

  return {
    generation: newGeneration,
    turn_index: 0,
    score: Math.round(smoothedScore),
    smoothed_score: smoothedScore,
    band,
    tone_label: "neutral",
    used_fallback: false,
    text_clue_score: 0,
    behavior_score: behaviorScore,
    raw_score: rawScore,
    reason,
    disclaimer: HEALTH_DISCLAIMER,
    behavior_signals: retainedSignals,
    updated_at: now ?? new Date().toISOString(),
  };
}
