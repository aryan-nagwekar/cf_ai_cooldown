import type {
  FactCheckMismatch,
  FactCheckResult,
  StrictSnapshotFields,
} from "./types";

export interface ParaphraseCheckOutcome {
  checked: boolean;
  error?: string;
  mismatches: FactCheckMismatch[];
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return JSON.stringify(value);
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(
      ([a], [b]) => a.localeCompare(b)
    );
    return JSON.stringify(Object.fromEntries(entries));
  }
  return JSON.stringify(value);
}

/**
 * Deterministic exact equality check on strict verbatim fields copied from
 * the snapshot into the Cooldown handoff.
 */
export function exactCheckStrictFields(
  expected: StrictSnapshotFields,
  actual: StrictSnapshotFields
): FactCheckMismatch[] {
  const mismatches: FactCheckMismatch[] = [];

  if (expected.latest_attempt !== actual.latest_attempt) {
    mismatches.push({
      field: "latest_attempt",
      kind: "exact_mismatch",
      expected: expected.latest_attempt,
      actual: actual.latest_attempt,
      reason: "latest_attempt does not match snapshot verbatim.",
    });
  }

  if (stableJson(expected.failing_tests) !== stableJson(actual.failing_tests)) {
    mismatches.push({
      field: "failing_tests",
      kind: "exact_mismatch",
      expected: JSON.stringify(expected.failing_tests),
      actual: JSON.stringify(actual.failing_tests),
      reason: "failing_tests does not match snapshot verbatim.",
    });
  }

  if (stableJson(expected.constraints) !== stableJson(actual.constraints)) {
    mismatches.push({
      field: "constraints",
      kind: "exact_mismatch",
      expected: JSON.stringify(expected.constraints),
      actual: JSON.stringify(actual.constraints),
      reason: "constraints does not match snapshot verbatim.",
    });
  }

  if (stableJson(expected.relevant_code) !== stableJson(actual.relevant_code)) {
    mismatches.push({
      field: "relevant_code",
      kind: "exact_mismatch",
      expected: stableJson(expected.relevant_code),
      actual: stableJson(actual.relevant_code),
      reason: "relevant_code does not match snapshot verbatim.",
    });
  }

  return mismatches;
}

/**
 * Combines deterministic exact-check mismatches with the LLM paraphrase check.
 * INVARIANTS:
 * 1. Veto invariant: the paraphrase check can ONLY ADD mismatches; it can
 *    NEVER clear or override a deterministic exact_mismatch.
 * 2. Fail-closed: if the paraphrase check errors, times out, or returns
 *    unparseable output (`checked === false`), status is "could_not_verify"
 *    and the handoff is blocked pending fix/retry or audited manual override.
 */
export function combineFactCheckResults(
  exactMismatches: FactCheckMismatch[],
  paraphrase: ParaphraseCheckOutcome
): FactCheckResult {
  const mismatches: FactCheckMismatch[] = [...exactMismatches];

  if (!paraphrase.checked) {
    mismatches.push({
      field: "paraphrase_check",
      kind: "unverified",
      expected: "Verified faithful summary of snapshot",
      actual: paraphrase.error || "Check did not complete",
      reason: "Could not verify LLM-written handoff fields (fail-closed).",
    });

    return {
      passed: false,
      blocked: true,
      status: exactMismatches.length > 0 ? "blocked" : "could_not_verify",
      mismatches,
      paraphraseChecked: false,
    };
  }

  for (const m of paraphrase.mismatches) {
    mismatches.push({
      ...m,
      kind: m.kind === "unverified" ? "unverified" : "paraphrase_mismatch",
    });
  }

  if (exactMismatches.length > 0 || paraphrase.mismatches.length > 0) {
    const hasOnlyUnverified =
      exactMismatches.length === 0 &&
      paraphrase.mismatches.every((m) => m.kind === "unverified");
    return {
      passed: false,
      blocked: true,
      status: hasOnlyUnverified ? "could_not_verify" : "blocked",
      mismatches,
      paraphraseChecked: true,
    };
  }

  return {
    passed: true,
    blocked: false,
    status: "passed",
    mismatches: [],
    paraphraseChecked: true,
  };
}
