import { describe, expect, it } from "vitest";
import {
  VOICE_SIGNAL_WEIGHT,
  VOICE_MODE_TONE_WEIGHT,
  VOICE_MODE_BEHAVIOR_WEIGHT,
  computeHealthForTurn,
} from "../src/shared/health-scoring";
import { createEmptyBehaviorSignals } from "../src/shared/types";
import {
  createEmptyVoiceBaseline,
  detectVoiceSentiment,
  evaluateVoiceSignal,
  updateVoiceBaseline,
} from "../src/shared/voice-signal";

describe("voice-signal baseline & sentiment logic", () => {
  it("calibrates strictly against the user's own baseline (never a fixed threshold)", () => {
    // Quiet speaker: normal RMS = 0.02 -> 0.045 is louder than their usual (2.25x)
    const quietBaseline = updateVoiceBaseline(createEmptyVoiceBaseline(), 0.02, true);
    expect(quietBaseline.calibrated).toBe(true);
    const quietResult = evaluateVoiceSignal(
      0.045,
      "This is still broken again",
      quietBaseline
    );
    expect(quietResult.louderThanUsual).toBe(true);
    expect(quietResult.label).toBe("frustrated");
    expect(quietResult.voiceScore).toBeGreaterThan(0);

    // Loud speaker: normal RMS = 0.20 -> the exact same 0.045 is quiet (0.225x)
    const loudBaseline = updateVoiceBaseline(createEmptyVoiceBaseline(), 0.2, true);
    const loudSpeakerResult = evaluateVoiceSignal(
      0.045,
      "This is still broken again",
      loudBaseline
    );
    expect(loudSpeakerResult.louderThanUsual).toBe(false);
    expect(loudSpeakerResult.label).toBe("quiet");
    expect(loudSpeakerResult.voiceScore).toBe(0);
  });

  it("requires 2 passive samples before activating (or 1 explicit calibration)", () => {
    let baseline = createEmptyVoiceBaseline();
    baseline = updateVoiceBaseline(baseline, 0.05, false);
    expect(baseline.calibrated).toBe(false);

    const pending = evaluateVoiceSignal(0.15, "still broken", baseline);
    expect(pending.label).toBe("calibrating");
    expect(pending.voiceScore).toBe(0);

    baseline = updateVoiceBaseline(baseline, 0.06, false);
    expect(baseline.calibrated).toBe(true);
    expect(baseline.baselineRms).toBe(0.055);

    const active = evaluateVoiceSignal(0.12, "still broken", baseline);
    expect(active.louderThanUsual).toBe(true);
    expect(active.label).toBe("frustrated");
  });

  it("treats loud and happy ('YES it works!') as excited, not frustrated", () => {
    const baseline = updateVoiceBaseline(createEmptyVoiceBaseline(), 0.05, true);
    const evalResult = evaluateVoiceSignal(0.11, "YES it works!", baseline);

    expect(evalResult.louderThanUsual).toBe(true);
    expect(evalResult.sentiment).toBe("positive");
    expect(evalResult.label).toBe("excited");
    expect(evalResult.voiceScore).toBe(0);
    expect(evalResult.reason).toContain("excited, not frustrated");

    const { snapshot } = computeHealthForTurn({
      generation: 1,
      turnIndex: 1,
      message: "YES it works!",
      toneLabel: "neutral",
      usedFallback: false,
      behaviorSignals: createEmptyBehaviorSignals(),
      previousSmoothedScore: 0,
      voiceScore: evalResult.voiceScore,
      voiceLabel: evalResult.label,
      voiceRatio: evalResult.ratio,
      voiceReason: evalResult.reason,
    });
    const textOnly = computeHealthForTurn({
      generation: 1,
      turnIndex: 1,
      message: "YES it works!",
      toneLabel: "neutral",
      usedFallback: false,
      behaviorSignals: createEmptyBehaviorSignals(),
      previousSmoothedScore: 0,
    });
    expect(snapshot.voice_score).toBe(0);
    // Voice loudness does not add any penalty when paired with positive words.
    expect(snapshot.raw_score).toBe(textOnly.snapshot.raw_score);
    expect(snapshot.band).toBe("calm");
  });

  it("flags loud + negative words as frustrated with a clear reason line", () => {
    const baseline = updateVoiceBaseline(createEmptyVoiceBaseline(), 0.05, true);
    const evalResult = evaluateVoiceSignal(
      0.1,
      "This test is still broken after three tries",
      baseline
    );

    expect(evalResult.label).toBe("frustrated");
    expect(evalResult.ratio).toBe(2);
    expect(evalResult.voiceScore).toBeGreaterThan(50);
    expect(evalResult.reason).toContain("voice louder than your usual");
    expect(evalResult.reason).toContain("'still broken'");

    const { snapshot } = computeHealthForTurn({
      generation: 1,
      turnIndex: 2,
      message: "This test is still broken after three tries",
      toneLabel: "frustrated",
      usedFallback: false,
      behaviorSignals: createEmptyBehaviorSignals(),
      previousSmoothedScore: 0,
      voiceScore: evalResult.voiceScore,
      voiceLabel: evalResult.label,
      voiceRatio: evalResult.ratio,
      voiceReason: evalResult.reason,
    });
    expect(snapshot.reason).toContain("voice louder than your usual");
    expect(snapshot.voice_score).toBe(evalResult.voiceScore);
  });

  it("does not treat loud neutral speech or 'hello' as frustration", () => {
    const baseline = updateVoiceBaseline(createEmptyVoiceBaseline(), 0.05, true);
    expect(detectVoiceSentiment("Hello, can we inspect auth.ts?").sentiment).toBe(
      "neutral"
    );
    const evalResult = evaluateVoiceSignal(
      0.12,
      "Hello, can we inspect auth.ts?",
      baseline
    );
    expect(evalResult.louderThanUsual).toBe(true);
    expect(evalResult.label).toBe("normal");
    expect(evalResult.voiceScore).toBe(0);
  });

  it("quiet but swearing still raises the health meter through text tone", () => {
    const baseline = updateVoiceBaseline(createEmptyVoiceBaseline(), 0.08, true);
    const voice = evaluateVoiceSignal(
      0.04,
      "this fucking garbage test still broken",
      baseline
    );
    expect(voice.label).toBe("quiet");
    expect(voice.voiceScore).toBe(0);

    const { snapshot } = computeHealthForTurn({
      generation: 1,
      turnIndex: 3,
      message: "this fucking garbage test still broken",
      toneLabel: "hostile",
      usedFallback: false,
      behaviorSignals: createEmptyBehaviorSignals(),
      previousSmoothedScore: 0,
      voiceScore: voice.voiceScore,
      voiceLabel: voice.label,
      voiceRatio: voice.ratio,
      voiceReason: voice.reason,
    });
    // Even though voiceScore is 0, hostile tone raises the meter substantially.
    expect(snapshot.raw_score).toBeGreaterThanOrEqual(35);
    expect(snapshot.voice_score).toBe(0);
  });

  it("applies documented 12% voice weight only when voiceScore > 0", () => {
    expect(VOICE_MODE_TONE_WEIGHT + VOICE_MODE_BEHAVIOR_WEIGHT + VOICE_SIGNAL_WEIGHT).toBeCloseTo(1, 5);

    const withVoice = computeHealthForTurn({
      generation: 1,
      turnIndex: 1,
      message: "still broken",
      toneLabel: "frustrated",
      usedFallback: false,
      behaviorSignals: createEmptyBehaviorSignals(),
      previousSmoothedScore: 0,
      voiceScore: 80,
      voiceLabel: "frustrated",
      voiceRatio: 2.3,
      voiceReason: "voice louder than your usual (2.3x) + 'still broken'",
    });

    const withoutVoice = computeHealthForTurn({
      generation: 1,
      turnIndex: 1,
      message: "still broken",
      toneLabel: "frustrated",
      usedFallback: false,
      behaviorSignals: createEmptyBehaviorSignals(),
      previousSmoothedScore: 0,
      voiceScore: 0,
      voiceLabel: "normal",
      voiceRatio: 1,
      voiceReason: null,
    });

    expect(withVoice.snapshot.raw_score).toBeGreaterThan(
      withoutVoice.snapshot.raw_score
    );
  });
});
