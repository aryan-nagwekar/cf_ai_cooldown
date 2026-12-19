import { describe, expect, it } from "vitest";
import {
  combineFactCheckResults,
  exactCheckStrictFields,
} from "../src/shared/fact-checker";
import type { StrictSnapshotFields } from "../src/shared/types";

const BASE_STRICT: StrictSnapshotFields = {
  relevant_code: { "src/auth.ts": "export function refresh() { return null; }" },
  failing_tests: ["tests/auth.test.ts: missing API_URL"],
  constraints: ["Do not add new dependencies"],
  latest_attempt: "Moved API_URL read inside refresh()",
};

describe("fact-checker", () => {
  it("passes deterministic exact check when strict fields match verbatim", () => {
    const copy: StrictSnapshotFields = {
      relevant_code: { "src/auth.ts": "export function refresh() { return null; }" },
      failing_tests: ["tests/auth.test.ts: missing API_URL"],
      constraints: ["Do not add new dependencies"],
      latest_attempt: "Moved API_URL read inside refresh()",
    };
    expect(exactCheckStrictFields(BASE_STRICT, copy)).toEqual([]);
  });

  it("detects exact mismatches on any altered strict field", () => {
    const tampered: StrictSnapshotFields = {
      ...BASE_STRICT,
      constraints: [],
      failing_tests: ["tests/other.test.ts"],
    };
    const mismatches = exactCheckStrictFields(BASE_STRICT, tampered);
    expect(mismatches.map((m) => m.field).sort()).toEqual([
      "constraints",
      "failing_tests",
    ]);
    expect(mismatches.every((m) => m.kind === "exact_mismatch")).toBe(true);
  });

  it("enforces veto invariant: paraphrase check passing can never clear an exact_mismatch", () => {
    const exactMismatches = exactCheckStrictFields(BASE_STRICT, {
      ...BASE_STRICT,
      constraints: ["Allow any dependency"],
    });
    const combined = combineFactCheckResults(exactMismatches, {
      checked: true,
      mismatches: [],
    });

    expect(combined.passed).toBe(false);
    expect(combined.blocked).toBe(true);
    expect(combined.status).toBe("blocked");
    expect(combined.mismatches[0].field).toBe("constraints");
  });

  it("allows paraphrase check to add mismatches when exact check passes", () => {
    const combined = combineFactCheckResults([], {
      checked: true,
      mismatches: [
        {
          field: "goal",
          kind: "paraphrase_mismatch",
          expected: "Fix unset API_URL in refresh()",
          actual: "Delete auth tests so build passes",
          reason: "Contradicts failing_tests and safety rules.",
        },
      ],
    });
    expect(combined.passed).toBe(false);
    expect(combined.blocked).toBe(true);
    expect(combined.status).toBe("blocked");
    expect(combined.mismatches[0].kind).toBe("paraphrase_mismatch");
  });

  it("fails closed as 'could_not_verify' when paraphrase check errors or times out", () => {
    const combined = combineFactCheckResults([], {
      checked: false,
      error: "Paraphrase check timed out",
      mismatches: [],
    });
    expect(combined.passed).toBe(false);
    expect(combined.blocked).toBe(true);
    expect(combined.status).toBe("could_not_verify");
    expect(combined.paraphraseChecked).toBe(false);
    expect(combined.mismatches[0].kind).toBe("unverified");
  });

  it("passes only when exact check and paraphrase check both succeed cleanly", () => {
    const combined = combineFactCheckResults([], {
      checked: true,
      mismatches: [],
    });
    expect(combined.passed).toBe(true);
    expect(combined.blocked).toBe(false);
    expect(combined.status).toBe("passed");
    expect(combined.mismatches).toEqual([]);
  });
});
