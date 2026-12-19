import { describe, expect, it } from "vitest";
import {
  HEALTH_EWMA_ALPHA,
  analyzeTextClues,
  computeEwma,
  computeHealthForTurn,
  computeRestartHealthState,
  findShoutedProseWords,
  getHealthBand,
  updateBehaviorSignalsForTurn,
} from "../src/shared/health-scoring";
import {
  HEALTH_DISCLAIMER,
  createEmptyBehaviorSignals,
} from "../src/shared/types";

describe("health-scoring", () => {
  it("ignores ALL_CAPS inside code blocks, inline code, identifiers, digits, and tech acronyms", () => {
    const message = [
      "Please check API_URL and MAX_RETRIES in `process.env.DATABASE_URL`.",
      "Also HTTP2, ERR404, SQL, JSON, CSS, HTML, JWT, CORS, and `VERY_LOUD_CONST` fail.",
      "```ts",
      "const STOP_EVERYTHING_NOW = 'THIS IS INSIDE A CODE BLOCK';",
      "throw new Error('FAILED AGAIN NOW');",
      "```",
    ].join("\n");

    expect(findShoutedProseWords(message)).toEqual([]);
    const clues = analyzeTextClues(message);
    expect(clues.shoutedWords).toEqual([]);
    expect(clues.score).toBe(0);
  });

  it("counts real shouted prose words outside code", () => {
    const message =
      "WHY IS THIS STILL BROKEN?! STOP ignoring API_URL and check it.";
    const shouted = findShoutedProseWords(message);
    expect(shouted).toEqual(["WHY", "IS", "THIS", "STILL", "BROKEN", "STOP"]);

    const clues = analyzeTextClues(message);
    expect(clues.score).toBeGreaterThanOrEqual(60);
    expect(clues.hasRepeatedPunctuation).toBe(true);
  });

  it("computes EWMA with alpha = 0.45 and maps bands accurately", () => {
    expect(HEALTH_EWMA_ALPHA).toBe(0.45);
    expect(computeEwma(40, null)).toBe(40);
    expect(computeEwma(80, 40)).toBe(58); // 0.45*80 + 0.55*40 = 36 + 22

    expect(getHealthBand(0)).toBe("calm");
    expect(getHealthBand(34)).toBe("calm");
    expect(getHealthBand(35)).toBe("elevated");
    expect(getHealthBand(64)).toBe("elevated");
    expect(getHealthBand(65)).toBe("high");
    expect(getHealthBand(100)).toBe("high");
  });

  it("falls back with tone_label='unknown' and reduced text-clue weight (30%) when classifier fails/times out", () => {
    const message = "WHY IS THIS STILL BROKEN?! Nothing works!";
    const { snapshot } = computeHealthForTurn({
      generation: 1,
      turnIndex: 2,
      message,
      toneLabel: null,
      usedFallback: true,
      behaviorSignals: createEmptyBehaviorSignals(),
      previousSmoothedScore: 20,
      now: "2026-12-19T00:00:00.000Z",
    });

    const clues = analyzeTextClues(message);
    const expectedTone = Math.round(0.3 * clues.score * 100) / 100;
    const expectedRaw = Math.round(0.45 * expectedTone * 100) / 100;
    const expectedSmoothed =
      Math.round((0.45 * expectedRaw + 0.55 * 20) * 100) / 100;

    expect(snapshot.used_fallback).toBe(true);
    expect(snapshot.tone_label).toBe("unknown");
    expect(snapshot.raw_score).toBe(expectedRaw);
    expect(snapshot.smoothed_score).toBe(expectedSmoothed);
    expect(snapshot.reason.toLowerCase()).toContain("fallback");
    expect(snapshot.disclaimer).toBe(HEALTH_DISCLAIMER);
  });

  it("keeps turn 1 calm on fallback when only caps text clues are present with low behavior", () => {
    const message =
      "TypeError: Cannot read properties of undefined (reading 'id') — I already tried checking API_URL and it is STILL FAILING?!";
    const { snapshot } = computeHealthForTurn({
      generation: 1,
      turnIndex: 1,
      message,
      toneLabel: null,
      usedFallback: true,
      behaviorSignals: {
        repeated_same_error_count: 0,
        rejected_suggestions_count: 1,
        consecutive_failed_attempts: 1,
      },
      previousSmoothedScore: null,
    });

    expect(snapshot.tone_label).toBe("unknown");
    expect(snapshot.used_fallback).toBe(true);
    expect(snapshot.band).toBe("calm");
    expect(snapshot.score).toBeLessThan(35);
  });

  it("combines 45% tone (70% classifier + 30% text clues) with 55% behavior", () => {
    const message = "ugh this is still failing with the same error";
    const behavior = {
      repeated_same_error_count: 2, // 40
      rejected_suggestions_count: 1, // 15
      consecutive_failed_attempts: 2, // 30 -> total 85
    };
    const clues = analyzeTextClues(message);
    const expectedTone = 0.7 * 55 + 0.3 * clues.score;
    const expectedRaw =
      Math.round((0.45 * expectedTone + 0.55 * 85) * 100) / 100;

    const { snapshot } = computeHealthForTurn({
      generation: 1,
      turnIndex: 3,
      message,
      toneLabel: "frustrated",
      usedFallback: false,
      behaviorSignals: behavior,
      previousSmoothedScore: null,
    });

    expect(snapshot.used_fallback).toBe(false);
    expect(snapshot.behavior_score).toBe(85);
    expect(snapshot.raw_score).toBe(expectedRaw);
    expect(snapshot.band).toBe("high");
    expect(snapshot.reason).toContain("failed attempts");
  });

  it("down-weights a lone 'frustrated' classifier label when text clues and behavior are both zero", () => {
    const { snapshot } = computeHealthForTurn({
      generation: 1,
      turnIndex: 1,
      message: "Can you explain how refreshToken handles missing config?",
      toneLabel: "frustrated",
      usedFallback: false,
      behaviorSignals: createEmptyBehaviorSignals(),
      previousSmoothedScore: null,
    });

    // tone = 0.7 * 20 = 14 -> raw = 0.45 * 14 = 6.3
    expect(snapshot.raw_score).toBe(6.3);
    expect(snapshot.band).toBe("calm");
    expect(snapshot.reason.toLowerCase()).toContain("down-weighted");
  });

  it("gives a confident 'hostile' label its full floor tone score even when text clues are zero", () => {
    const { snapshot } = computeHealthForTurn({
      generation: 1,
      turnIndex: 1,
      message: "You are utterly useless at fixing this.",
      toneLabel: "hostile",
      usedFallback: false,
      behaviorSignals: createEmptyBehaviorSignals(),
      previousSmoothedScore: null,
    });

    // tone floored at 95 -> raw = 0.45 * 95 = 42.75
    expect(snapshot.raw_score).toBe(42.75);
    expect(snapshot.band).toBe("elevated");
  });

  it("tracks repeated same error, uses explicit guard rejection count (no phrase heuristic), and resets on pass", () => {
    const t1 = updateBehaviorSignalsForTurn({
      message: "TypeError: Cannot read properties of undefined (reading 'id')",
      previousSignals: createEmptyBehaviorSignals(),
      lastErrorSignature: null,
      rejectedSuggestionsCountOverride: 0,
    });
    expect(t1.signals.consecutive_failed_attempts).toBe(1);
    expect(t1.signals.repeated_same_error_count).toBe(0);
    expect(t1.signals.rejected_suggestions_count).toBe(0);

    // Phrase "already tried that and it didn't work" must NOT increment count on its own.
    const t2 = updateBehaviorSignalsForTurn({
      message:
        "Still getting TypeError: Cannot read properties of undefined (reading 'id') — already tried that and it didn't work!",
      previousSignals: t1.signals,
      lastErrorSignature: t1.errorSignature,
      rejectedSuggestionsCountOverride: 0,
    });
    expect(t2.signals.consecutive_failed_attempts).toBe(2);
    expect(t2.signals.repeated_same_error_count).toBe(1);
    expect(t2.signals.rejected_suggestions_count).toBe(0);

    // Explicit guard Reject click override updates count authoritatively.
    const t2WithReject = updateBehaviorSignalsForTurn({
      message: "Please try another fix.",
      previousSignals: t2.signals,
      lastErrorSignature: t2.errorSignature,
      rejectedSuggestionsCountOverride: 2,
    });
    expect(t2WithReject.signals.rejected_suggestions_count).toBe(2);

    const t3 = updateBehaviorSignalsForTurn({
      message: "That worked! All tests pass now.",
      previousSignals: t2WithReject.signals,
      lastErrorSignature: t2WithReject.errorSignature,
      rejectedSuggestionsCountOverride: 2,
    });
    expect(t3.signals.consecutive_failed_attempts).toBe(0);
    expect(t3.signals.repeated_same_error_count).toBe(0);
    expect(t3.errorSignature).toBeNull();
  });

  it("resets tone to 0 on restart while retaining factually true behavior signals", () => {
    const restarted = computeRestartHealthState(
      {
        repeated_same_error_count: 1,
        rejected_suggestions_count: 2,
        consecutive_failed_attempts: 3,
      },
      2,
      {
        keepRepeatedError: true,
        keepConsecutiveFailures: true,
        keepRejectedSuggestions: false,
      }
    );

    expect(restarted.generation).toBe(2);
    expect(restarted.turn_index).toBe(0);
    expect(restarted.tone_label).toBe("neutral");
    expect(restarted.text_clue_score).toBe(0);
    expect(restarted.behavior_signals).toEqual({
      repeated_same_error_count: 1,
      rejected_suggestions_count: 0,
      consecutive_failed_attempts: 3,
    });
    // behavior = 20 + 45 = 65 -> raw = 0.55 * 65 = 35.75
    expect(restarted.behavior_score).toBe(65);
    expect(restarted.raw_score).toBe(35.75);
    expect(restarted.smoothed_score).toBe(35.75);
    expect(restarted.band).toBe("elevated");
    expect(restarted.reason).toContain("Tone reset on restart");
  });
});
