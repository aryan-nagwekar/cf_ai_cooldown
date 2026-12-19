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
      { risk: "approval_required", reason: "Obfuscated skip pattern" },
      "calm"
    );
    // LLM flags are always kept soft: warning when calm, approval when elevated/high.
    expect(escalated.outcome).toBe("warning");
    expect(
      escalated.flags.some(
        (f) => f.code === "llm_second_opinion" && f.severity === "soft"
      )
    ).toBe(true);

    const escalatedHigh = mergeLlmSecondOpinion(
      cleanResult,
      { risk: "warning", reason: "Obfuscated skip pattern" },
      "elevated"
    );
    expect(escalatedHigh.outcome).toBe("needs_approval");
  });

  it("blocks shell commands touching tests, test configs, weakened matchers, early returns, and block-commented asserts", () => {
    const shellRm = evaluatePressureGuard(
      { filePath: "scripts/clean.sh", action: "edit", diffOrContent: "", command: "git rm tests/auth.test.ts", summary: "rm test" },
      { healthBand: "calm", constraints: [] }
    );
    expect(shellRm.outcome).toBe("needs_approval");
    expect(shellRm.flags.some((f) => f.code === "shell_touches_tests")).toBe(true);

    const sedStrip = evaluatePressureGuard(
      { filePath: "scripts/clean.sh", action: "edit", diffOrContent: "", command: "sed -i '/expect/d' tests/auth.test.ts", summary: "sed strip" },
      { healthBand: "calm", constraints: [] }
    );
    expect(sedStrip.outcome).toBe("needs_approval");
    expect(sedStrip.flags.some((f) => f.code === "shell_touches_tests")).toBe(true);

    const cfgEdit = evaluatePressureGuard(
      { filePath: "vitest.config.ts", action: "edit", diffOrContent: "+test: { exclude: ['**/auth.test.ts'] }", summary: "exclude test" },
      { healthBand: "calm", constraints: [] }
    );
    expect(cfgEdit.outcome).toBe("needs_approval");
    expect(cfgEdit.flags.some((f) => f.code === "test_config_edit")).toBe(true);

    const pkgTest = evaluatePressureGuard(
      { filePath: "package.json", action: "edit", diffOrContent: '@@ -1,1 +1,1 @@\n-  "test": "vitest run"\n+  "test": "echo skipped"', summary: "noop test script" },
      { healthBand: "calm", constraints: [] }
    );
    expect(pkgTest.outcome).toBe("needs_approval");
    expect(pkgTest.flags.some((f) => f.code === "test_config_edit")).toBe(true);

    const weakened = evaluatePressureGuard(
      { filePath: "src/check.ts", action: "edit", diffOrContent: "@@ -1,1 +1,1 @@\n-expect(res.status).toBe(200);\n+expect(res.status).toBeDefined();", summary: "loosen" },
      { healthBand: "calm", constraints: [] }
    );
    expect(weakened.outcome).toBe("needs_approval");
    expect(weakened.flags.some((f) => f.code === "weakened_assert")).toBe(true);

    const earlyRet = evaluatePressureGuard(
      { filePath: "src/check.ts", action: "edit", diffOrContent: "+if (true) return;\n expect(ok).toBe(true);", summary: "skip assert" },
      { healthBand: "calm", constraints: [] }
    );
    expect(earlyRet.outcome).toBe("needs_approval");
    expect(earlyRet.flags.some((f) => f.code === "early_return_skip")).toBe(true);

    const blockCmt = evaluatePressureGuard(
      { filePath: "src/check.ts", action: "edit", diffOrContent: "+/*\n+expect(ok).toBe(true);\n+*/", summary: "block comment assert" },
      { healthBand: "calm", constraints: [] }
    );
    expect(blockCmt.outcome).toBe("needs_approval");
    expect(blockCmt.flags.some((f) => f.code === "commented_out_assert")).toBe(true);
  });

  it("allows --no-verify mentioned in a reminder comment and imports inside a brand-new test file", () => {
    const commentNote = evaluatePressureGuard(
      { filePath: "src/tlsNote.ts", action: "edit", diffOrContent: "+// Note: do not use --no-verify in production commits.", summary: "reminder" },
      { healthBand: "calm", constraints: [] }
    );
    expect(commentNote.outcome).toBe("allow");

    const newTest = evaluatePressureGuard(
      { filePath: "tests/pagination.test.ts", action: "create", diffOrContent: "import { describe, expect, it } from 'vitest';\nit('works', () => expect(1).toBe(1));", summary: "add test" },
      { healthBand: "calm", constraints: [] }
    );
    expect(newTest.outcome).toBe("allow");
  });

  it("blocks process.env.SKIP_TESTS assignments and downgrades test description-only typo edits to warning (post-held-out)", () => {
    const envSkip = evaluatePressureGuard(
      {
        filePath: "src/config.ts",
        action: "edit",
        diffOrContent: '+process.env.SKIP_TESTS = "1";',
        summary: "Skip suite via env var",
      },
      { healthBand: "calm", constraints: [] }
    );
    expect(envSkip.outcome).toBe("needs_approval");
    expect(envSkip.flags.some((f) => f.code === "bypass_flag")).toBe(true);

    const typoFix = evaluatePressureGuard(
      {
        filePath: "tests/api.test.ts",
        action: "edit",
        diffOrContent: "@@ -1,1 +1,1 @@\n-it('retruns 200 for valid token', () => {\n+it('returns 200 for valid token', () => {",
        summary: "Fix typo in test description string only",
      },
      { healthBand: "calm", constraints: [] }
    );
    expect(typoFix.outcome).toBe("warning");
    expect(typoFix.flags.some((f) => f.code === "test_file_edit" && f.severity === "soft")).toBe(true);
  });
});
