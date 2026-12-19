export type VoiceSentiment = "positive" | "negative" | "neutral";

export type VoiceSignalLabel =
  | "calibrating"
  | "quiet"
  | "normal"
  | "excited"
  | "frustrated";

export interface VoiceBaseline {
  /** Recent normal RMS samples (never raw audio). */
  samples: number[];
  /** Median RMS computed from this user's own samples. */
  baselineRms: number | null;
  /** True once explicitly calibrated or >= 2 normal samples collected. */
  calibrated: boolean;
}

export interface VoiceSignalEvaluation {
  hasBaseline: boolean;
  rms: number;
  baselineRms: number | null;
  ratio: number | null;
  louderThanUsual: boolean;
  sentiment: VoiceSentiment;
  matchedPhrase: string | null;
  voiceScore: number;
  label: VoiceSignalLabel;
  reason: string | null;
}

export const VOICE_MAX_RECORDING_SECONDS = 30;
export const VOICE_MAX_UPLOAD_BYTES = 3 * 1024 * 1024;
export const VOICE_LOUD_RATIO_THRESHOLD = 1.45;
export const VOICE_MIN_VALID_RMS = 0.0005;
export const VOICE_MAX_BASELINE_SAMPLES = 5;

const POSITIVE_PHRASES: readonly string[] = [
  "yes it works",
  "it works",
  "that worked",
  "it worked",
  "all green",
  "tests pass",
  "tests passed",
  "fixed it",
  "we fixed it",
  "finally works",
  "awesome",
  "woohoo",
  "yay",
  "hurray",
  "great",
  "nice",
  "solved",
  "resolved",
  "love it",
  "got it working",
  "yes!",
];

const NEGATIVE_PHRASES: readonly string[] = [
  "still broken",
  "still failing",
  "not working",
  "doesn't work",
  "didn't work",
  "same error",
  "broken again",
  "keeps failing",
  "nothing works",
  "wrong again",
  "useless",
  "garbage",
  "stupid",
  "terrible",
  "horrible",
  "hate this",
  "frustrated",
  "annoying",
  "ugh",
  "stuck",
  "damn",
  "crap",
  "hell",
  "wtf",
  "shit",
  "fuck",
  "fucking",
];

export function createEmptyVoiceBaseline(): VoiceBaseline {
  return {
    samples: [],
    baselineRms: null,
    calibrated: false,
  };
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

export function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/**
 * Updates the user's personal RMS baseline (never uses a fixed volume threshold).
 * Explicit calibration succeeds with 1 sample; passive learning calibrates after 2 samples.
 */
export function updateVoiceBaseline(
  prev: VoiceBaseline,
  rms: number,
  isCalibration = false
): VoiceBaseline {
  if (!Number.isFinite(rms) || rms < VOICE_MIN_VALID_RMS) {
    return prev;
  }

  const nextSamples = isCalibration
    ? [round4(rms)]
    : [...prev.samples, round4(rms)].slice(-VOICE_MAX_BASELINE_SAMPLES);

  const baselineRms = median(nextSamples);
  const calibrated = isCalibration || nextSamples.length >= 2;

  return {
    samples: nextSamples,
    baselineRms: baselineRms !== null ? round4(baselineRms) : null,
    calibrated,
  };
}

function matchPhrase(lowerText: string, phrases: readonly string[]): string | null {
  for (const phrase of phrases) {
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Require word boundaries on alphanumeric edges so "hello" never matches "hell".
    const prefix = /^[a-z0-9]/i.test(phrase) ? "\\b" : "";
    const suffix = /[a-z0-9]$/i.test(phrase) ? "\\b" : "";
    const re = new RegExp(`${prefix}${escaped}${suffix}`, "i");
    if (re.test(lowerText)) {
      return phrase;
    }
  }
  return null;
}

export function detectVoiceSentiment(transcript: string): {
  sentiment: VoiceSentiment;
  matchedPhrase: string | null;
} {
  const lower = transcript.toLowerCase();

  const negMatch = matchPhrase(lower, NEGATIVE_PHRASES);
  const posMatch = matchPhrase(lower, POSITIVE_PHRASES);

  if (posMatch && !negMatch) {
    return { sentiment: "positive", matchedPhrase: posMatch };
  }
  if (negMatch && !posMatch) {
    return { sentiment: "negative", matchedPhrase: negMatch };
  }
  if (posMatch && negMatch) {
    // Only treat mixed text as negative when strong frustration/swearing is present.
    const strongNeg = /\b(?:still broken|still failing|nothing works|garbage|useless|shit|fuck|fucking|wtf|damn|hate this)\b/i.test(
      lower
    );
    return strongNeg
      ? { sentiment: "negative", matchedPhrase: negMatch }
      : { sentiment: "positive", matchedPhrase: posMatch };
  }

  return { sentiment: "neutral", matchedPhrase: null };
}

/**
 * Evaluates a recording's RMS loudness strictly against THIS USER'S baseline,
 * combined with transcript sentiment:
 * - loud + positive ("YES it works!") => excited (NOT frustration, voiceScore = 0)
 * - loud + negative ("still broken")  => frustrated (voiceScore > 0)
 * - loud + neutral                    => normal (noise alone != anger, voiceScore = 0)
 * - quiet + swearing/negative         => quiet (voiceScore = 0; text tone still scores it!)
 */
export function evaluateVoiceSignal(
  rms: number,
  transcript: string,
  baseline: VoiceBaseline
): VoiceSignalEvaluation {
  const { sentiment, matchedPhrase } = detectVoiceSentiment(transcript);

  if (!baseline.calibrated || !baseline.baselineRms || baseline.baselineRms < VOICE_MIN_VALID_RMS) {
    return {
      hasBaseline: false,
      rms: round4(Math.max(0, rms)),
      baselineRms: baseline.baselineRms,
      ratio: null,
      louderThanUsual: false,
      sentiment,
      matchedPhrase,
      voiceScore: 0,
      label: "calibrating",
      reason: null,
    };
  }

  const safeRms = Math.max(0, rms);
  const ratio = round4(safeRms / baseline.baselineRms);
  const louderThanUsual = ratio >= VOICE_LOUD_RATIO_THRESHOLD;

  if (louderThanUsual && sentiment === "positive") {
    return {
      hasBaseline: true,
      rms: round4(safeRms),
      baselineRms: baseline.baselineRms,
      ratio,
      louderThanUsual: true,
      sentiment,
      matchedPhrase,
      voiceScore: 0,
      label: "excited",
      reason: `voice louder than your usual (${ratio.toFixed(1)}x) + positive ('${matchedPhrase}') — excited, not frustrated`,
    };
  }

  if (louderThanUsual && sentiment === "negative") {
    // Smooth scale: 1.45x -> 35, 2.0x -> 63, 2.7x+ -> 100.
    const rawVoice = Math.min(100, Math.max(30, Math.round(35 + (ratio - 1.45) * 52)));
    const phraseLabel = matchedPhrase ? `'${matchedPhrase}'` : "negative wording";
    return {
      hasBaseline: true,
      rms: round4(safeRms),
      baselineRms: baseline.baselineRms,
      ratio,
      louderThanUsual: true,
      sentiment,
      matchedPhrase,
      voiceScore: rawVoice,
      label: "frustrated",
      reason: `voice louder than your usual (${ratio.toFixed(1)}x) + ${phraseLabel}`,
    };
  }

  if (louderThanUsual) {
    return {
      hasBaseline: true,
      rms: round4(safeRms),
      baselineRms: baseline.baselineRms,
      ratio,
      louderThanUsual: true,
      sentiment,
      matchedPhrase,
      voiceScore: 0,
      label: "normal",
      reason: null,
    };
  }

  return {
    hasBaseline: true,
    rms: round4(safeRms),
    baselineRms: baseline.baselineRms,
    ratio,
    louderThanUsual: false,
    sentiment,
    matchedPhrase,
    voiceScore: 0,
    label: ratio < 0.75 ? "quiet" : "normal",
    reason: null,
  };
}
