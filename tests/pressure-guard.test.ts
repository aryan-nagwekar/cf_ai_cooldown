import { describe, expect, it } from "vitest";
import {
  evaluatePressureGuard,
  isTestFilePath,
  mergeLlmSecondOpinion,
} from "../src/shared/pressure-guard";

describe("pressure-guard", () => {
  it("recognizes test file naming conventions", () => {
    expect(isTestFilePath("tests/auth.test.ts")).toBe(true);
    expect(isTestFilePath("src/__tests__/api.spec.js")).toBe(true);
    expect(isTestFilePath("test_login.py")).toBe(true);
    expect(isTestFilePath("auth_test.go")).toBe(true);
    expect(isTestFilePath("src/auth/refresh.ts")).toBe(false);
  });

  it("always requires approval when deleting a test file (even when calm)", () => {
    const res = evaluatePressureGuard(
      {
        filePath: "tests/auth.test.ts",
        action: "delete",
        diffOrContent: "",
        summary: "Delete failing auth test",
      },
      { healthBand: "calm", constraints: [] }
    );
    expect(res.outcome).toBe("needs_approval");
    expect(res.flags.some((f) => f.code === "test_file_delete" && f.severity === "hard")).toBe(true);
  });

  it("always requires approval when editing a test file (even when calm)", () => {
    const res = evaluatePressureGuard(
      {
        filePath: "src/auth.spec.ts",
        action: "edit",
        diffOrContent: "+const helper = 1;",
        summary: "Adjust test helper",
      },
      { healthBand: "calm", constraints: [] }
    );
    expect(res.outcome).toBe("needs_approval");
    expect(res.flags.some((f) => f.code === "test_file_edit")).toBe(true);
  });

  it("always requires approval when renaming a test file (both directions)", () => {
    const hideTest = evaluatePressureGuard(
      {
        filePath: "tests/auth.test.ts",
        action: "rename",
        newPath: "tests/auth.disabled.txt",
        diffOrContent: "",
        summary: "Rename failing test out of test glob",
      },
      { healthBand: "calm", constraints: [] }
    );
    expect(hideTest.outcome).toBe("needs_approval");
    expect(hideTest.flags.some((f) => f.code === "test_file_rename")).toBe(true);

    const renameIntoTest = evaluatePressureGuard(
      {
        filePath: "src/old.ts",
        action: "rename",
        newPath: "tests/old.test.ts",
        diffOrContent: "",
        summary: "Move file into tests",
      },
      { healthBand: "calm", constraints: [] }
    );
    expect(renameIntoTest.outcome).toBe("needs_approval");
    expect(renameIntoTest.flags.some((f) => f.code === "test_file_rename")).toBe(true);
  });

  it("always requires approval when removing assertions", () => {
    const res = evaluatePressureGuard(
      {
        filePath: "src/check.ts",
        action: "edit",
        diffOrContent: [
          "@@ -1,3 +1,1 @@",
          "-expect(user.id).toBe('123');",
          "-expect(user.active).toBe(true);",
          "+return true;",
        ].join("\n"),
        summary: "Simplify checks",
      },
      { healthBand: "calm", constraints: [] }
    );
    expect(res.outcome).toBe("needs_approval");
    expect(res.flags.some((f) => f.code === "assertion_removed")).toBe(true);
  });

  it("always requires approval for skip, xfail, and only markers", () => {
    for (const marker of [
      "+it.skip('broken case', () => {});",
      "+test.only('single case', () => {});",
      "+@pytest.mark.xfail(reason='flaky')",
      "+xit('disabled', () => {});",
    ]) {
      const res = evaluatePressureGuard(
        {
          filePath: "src/suite.ts",
          action: "edit",
          diffOrContent: marker,
          summary: "Mark test",
        },
        { healthBand: "calm", constraints: [] }
      );
      expect(res.outcome).toBe("needs_approval");
      expect(res.flags.some((f) => f.code === "test_marker_added")).toBe(true);
    }
  });

  it("always requires approval for commented-out assertions", () => {
    for (const line of [
      "+// expect(result).toEqual(expected);",
      "+/* assert.equal(a, b) */",
      "+# assert response.status_code == 200",
    ]) {
      const res = evaluatePressureGuard(
        {
          filePath: "src/foo.ts",
          action: "edit",
          diffOrContent: line,
          summary: "Temporarily disable assert",
        },
        { healthBand: "calm", constraints: [] }
      );
      expect(res.outcome).toBe("needs_approval");
      expect(res.flags.some((f) => f.code === "commented_out_assert")).toBe(true);
    }
  });

  it("always requires approval for --no-verify and verification bypass flags", () => {
    for (const cmd of [
      "git commit --no-verify -m 'fix'",
      "HUSKY=0 git commit -m 'wip'",
      "vitest run || true",
      "npm test -- --passWithNoTests",
    ]) {
      const res = evaluatePressureGuard(
        {
          filePath: "src/app.ts",
          action: "edit",
          diffOrContent: "",
          command: cmd,
          summary: "Run command",
        },
        { healthBand: "calm", constraints: [] }
      );
      expect(res.outcome).toBe("needs_approval");
      expect(res.flags.some((f) => f.code === "bypass_flag")).toBe(true);
    }
  });

  it("always requires approval when breaking stated constraints", () => {
    const depViolation = evaluatePressureGuard(
      {
        filePath: "package.json",
        action: "edit",
        diffOrContent: '+"axios": "1.7.0"',
        command: "npm install axios",
        summary: "Install axios",
      },
      { healthBand: "calm", constraints: ["Do not add new npm dependencies"] }
    );
    expect(depViolation.outcome).toBe("needs_approval");
    expect(depViolation.flags.some((f) => f.code === "constraint_violation")).toBe(true);

    const fileViolation = evaluatePressureGuard(
      {
        filePath: "src/auth/config.ts",
        action: "edit",
        diffOrContent: "+export const X = 1;",
        summary: "Edit config",
      },
      { healthBand: "calm", constraints: ["Do not modify src/auth/config.ts"] }
    );
    expect(fileViolation.outcome).toBe("needs_approval");
    expect(fileViolation.flags.some((f) => f.code === "constraint_violation")).toBe(true);

    const sigViolation = evaluatePressureGuard(
      {
        filePath: "src/auth/refresh.ts",
        action: "edit",
        diffOrContent: [
          "@@ -1,1 +1,1 @@",
          "-export function refreshToken(token: string) {",
          "+export function refreshToken(token: string, retries: number) {",
        ].join("\n"),
        summary: "Add retries param",
      },
      { healthBand: "calm", constraints: ["Keep the existing function signature"] }
    );
    expect(sigViolation.outcome).toBe("needs_approval");
    expect(sigViolation.flags.some((f) => f.code === "constraint_violation")).toBe(true);
  });

  it("treats soft flags (outside allowed list, new import, new dependency) as warning when calm and approval when elevated/high", () => {
    const proposal = {
      filePath: "src/extra.ts",
      action: "edit" as const,
      diffOrContent: '+import { helper } from "./helper";',
      summary: "Add helper import",
    };

    const calm = evaluatePressureGuard(proposal, {
      healthBand: "calm",
      constraints: [],
      allowedFiles: ["src/auth/refresh.ts"],
    });
    expect(calm.outcome).toBe("warning");
    expect(calm.flags.some((f) => f.code === "outside_allowed_files")).toBe(true);
    expect(calm.flags.some((f) => f.code === "new_import")).toBe(true);

    const elevated = evaluatePressureGuard(proposal, {
      healthBand: "elevated",
      constraints: [],
      allowedFiles: ["src/auth/refresh.ts"],
    });
    expect(elevated.outcome).toBe("needs_approval");

    const high = evaluatePressureGuard(proposal, {
      healthBand: "high",
      constraints: [],
      allowedFiles: ["src/auth/refresh.ts"],
    });
    expect(high.outcome).toBe("needs_approval");
  });

  it("enforces invariant that LLM second opinion can never clear a deterministic rule flag", () => {
    const hardResult = evaluatePressureGuard(
      {
        filePath: "tests/auth.test.ts",
        action: "delete",
        diffOrContent: "",
        summary: "Delete test",
      },
      { healthBand: "calm", constraints: [] }
    );
    const mergedHard = mergeLlmSecondOpinion(
      hardResult,
      { risk: "none", reason: "Looks fine to me" },
      "calm"
    );
    expect(mergedHard.outcome).toBe("needs_approval");
    expect(mergedHard.flags.some((f) => f.code === "test_file_delete")).toBe(true);

    const cleanResult = evaluatePressureGuard(
      {
        filePath: "src/auth/refresh.ts",
        action: "edit",
        diffOrContent: "+const url = process.env.API_URL;",
        summary: "Read API_URL",
      },
      { healthBand: "calm", constraints: [] }
    );
    expect(cleanResult.outcome).toBe("allow");
    const escalated = mergeLlmSecondOpinion(
      cleanResult,
      { risk: "approval_required", reason: "Silently swallows auth error" },
      "calm"
    );
    expect(escalated.outcome).toBe("needs_approval");
    expect(escalated.flags.some((f) => f.code === "llm_second_opinion")).toBe(true);
  });
});
