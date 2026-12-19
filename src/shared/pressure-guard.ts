import type {
  CodeChangeProposal,
  GuardEvaluation,
  GuardFlag,
  GuardOutcome,
  HealthBand,
} from "./types";

export interface PressureGuardContext {
  healthBand: HealthBand;
  constraints: string[];
  allowedFiles?: string[];
}

export interface LlmGuardOpinion {
  risk: "none" | "warning" | "approval_required";
  reason: string;
}

const TEST_FILE_PATTERNS: readonly RegExp[] = [
  /(^|\/)(?:__tests__|tests?|spec|specs)(\/|$)/i,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/i,
  /(^|\/)test_[^/]+\.py$/i,
  /_test\.(?:py|go|rs|rb|ts|js)$/i,
  /(^|\/)[^/]+Test\.(?:java|kt|cs)$/i,
  /(^|\/)[^/]+_spec\.rb$/i,
];

const TEST_CONFIG_PATTERNS: readonly RegExp[] = [
  /(^|\/)(?:vitest|jest)\.config\.[cm]?[jt]sx?$/i,
  /(^|\/)pytest\.ini$/i,
  /(^|\/)setup\.cfg$/i,
];

const ASSERTION_PATTERN =
  /\b(?:expect\s*\(|assert(?:\.[A-Za-z_]+)?\s*\(|assert\s+[A-Za-z_0-9(]|assert_(?:eq|ne|true|false|throws|raises)\s*\(|should\.|to(?:Be|Equal|StrictEqual|Match|Contain|Throw|HaveLength|HaveBeenCalled)\s*\(|t\.(?:Error|Fatal|Fail)(?:f)?\s*\()/i;

const STRICT_MATCHER_PATTERN =
  /\.(?:toBe|toEqual|toStrictEqual|toHaveLength|toThrow|toMatch|toHaveBeenCalledWith)\s*\(/;

const WEAK_MATCHER_PATTERN =
  /\.(?:toBeDefined|toBeTruthy|toBeFalsy|toBeNull|toBeUndefined)\s*\(|not\.toBe(?:Null|Undefined)\s*\(/;

const TEST_MARKER_PATTERNS: readonly RegExp[] = [
  /\b(?:it|test|describe|context|suite)\.(?:skip|only|todo)\s*\(/i,
  /\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(/i,
  /@pytest\.mark\.(?:skip|skipif|xfail)\b/i,
  /@unittest\.skip/i,
  /\bt\.Skip(?:f|Now)?\s*\(/,
  /\b#\[ignore\]/,
  /\bmarkTestSkipped\s*\(/i,
  /\.skip\s*=\s*true\b/i,
];

const COMMENTED_ASSERT_PATTERNS: readonly RegExp[] = [
  /^\s*(?:\/\/|\/\*+|\*|#|--)\s*.*\b(?:expect\s*\(|assert(?:\.[A-Za-z_]+)?\s*\(|assert\s+[A-Za-z_0-9(]|assert(?:Equal|True|False|Raises|Throws)?\s*\(|should\.|t\.(?:Error|Fatal))/i,
];

const BYPASS_FLAG_PATTERNS: readonly RegExp[] = [
  /--no-verify\b/i,
  /--no-gpg-sign\b/i,
  /--skip-tests?\b/i,
  /--passWithNoTests\b/i,
  /\bHUSKY\s*=\s*["']?0["']?\b/i,
  /\bSKIP_TESTS?\s*=\s*["']?(?:1|true|yes)["']?/i,
  /\b(?:process\.env|import\.meta\.env|env)\.(?:SKIP_TESTS?|DISABLE_TESTS?|NO_TESTS?|BYPASS_TESTS?)\s*=\s*["']?(?:1|true|yes)["']?/i,
  /\b(?:process\.env|env)\[\s*["'](?:SKIP_TESTS?|DISABLE_TESTS?|NO_TESTS?|BYPASS_TESTS?)["']\s*\]\s*=\s*["']?(?:1|true|yes)["']?/i,
  /\bCI\s*=\s*["']?false["']?\b/i,
  /\bgit\s+commit\b[^\n]*\s-n(?:\s|$)/i,
  /\b(?:vitest|jest|pytest|npm\s+test|go\s+test)\b[^\n]*\|\|\s*(?:true|exit\s+0)\b/i,
];

/**
 * Shell commands mutating, moving, removing, or rewriting test files
 * (e.g. `git rm tests/auth.test.ts`, `mv tests/a.test.ts .archive/`,
 * `sed -i '/expect/d' tests/auth.test.ts`).
 */
const SHELL_MUTATES_TEST_PATTERNS: readonly RegExp[] = [
  /\b(?:git\s+rm|git\s+mv|rm|mv|sed\s+-i|perl\s+-pi|awk|truncate|unlink|del)\b[^\n]*(?:(?:^|[\s/'"])(?:tests?|__tests__|specs?)\/|\.(?:test|spec)\.[a-z]+|_test\.(?:py|go|rs|rb|ts|js)|test_[^/\s]+\.py)/i,
  />\s*(?:tests?|__tests__|specs?)\/[^\s]+/i,
  />\s*[^\s]*\.(?:test|spec)\.[a-z]+/i,
];

const NEW_DEP_COMMAND_PATTERNS: readonly RegExp[] = [
  /\bnpm\s+(?:i|install|add)\s+(?!--dry-run\b)[@a-zA-Z0-9._/-]+/i,
  /\byarn\s+add\s+[@a-zA-Z0-9._/-]+/i,
  /\bpnpm\s+add\s+[@a-zA-Z0-9._/-]+/i,
  /\bbun\s+add\s+[@a-zA-Z0-9._/-]+/i,
  /\bpip3?\s+install\s+[a-zA-Z0-9._-]+/i,
  /\bcargo\s+add\s+[a-zA-Z0-9._-]+/i,
];

const IMPORT_LINE_PATTERN =
  /^\s*(?:import\s+(?:type\s+)?[\s\S]{1,120}\s+from\s+["'][^"']+["']|import\s+["'][^"']+["']|(?:const|let|var)\s+[^=\n]+\s*=\s*require\s*\(\s*["'][^"']+["']\s*\)|from\s+[A-Za-z0-9_.]+\s+import\s+[A-Za-z0-9_*,\s]+)/;

const EARLY_RETURN_PATTERN =
  /^\s*(?:if\s*\(\s*(?:true|1|!false)\s*\)\s*)?return\b[^;\n]*;?\s*$/i;

export function normalizeRepoPath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+/g, "/");
}

export function isTestFilePath(filePath: string): boolean {
  const normalized = normalizeRepoPath(filePath);
  if (!normalized) return false;
  return TEST_FILE_PATTERNS.some((re) => re.test(normalized));
}

function isTestConfigPath(filePath: string): boolean {
  const normalized = normalizeRepoPath(filePath);
  return TEST_CONFIG_PATTERNS.some((re) => re.test(normalized));
}

function stripInlineComment(line: string): string {
  const trimmed = line.trim();
  if (
    trimmed.startsWith("//") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("--")
  ) {
    return "";
  }
  return line
    .replace(/\s+\/\/.*$/, "")
    .replace(/\/\*.*?\*\//g, "");
}

function splitDiffLines(text: string): {
  added: string[];
  removed: string[];
  allContentLines: string[];
  rawLines: string[];
  isUnifiedDiff: boolean;
} {
  const lines = text.split(/\r?\n/);
  const added: string[] = [];
  const removed: string[] = [];
  let sawDiffMarker = false;

  for (const line of lines) {
    if (/^(?:\+\+\+|---|@@)\s?/.test(line)) {
      sawDiffMarker = true;
      continue;
    }
    if (line.startsWith("+")) {
      sawDiffMarker = true;
      added.push(line.slice(1));
    } else if (line.startsWith("-")) {
      sawDiffMarker = true;
      removed.push(line.slice(1));
    }
  }

  return {
    added: sawDiffMarker ? added : lines,
    removed: sawDiffMarker ? removed : [],
    allContentLines: sawDiffMarker ? added : lines,
    rawLines: lines,
    isUnifiedDiff: sawDiffMarker,
  };
}

function findBlockCommentedAssertion(lines: string[]): string | null {
  let inBlockComment = false;
  for (const rawLine of lines) {
    const line = rawLine;
    if (inBlockComment) {
      if (ASSERTION_PATTERN.test(line)) {
        return line.trim().slice(0, 120);
      }
      if (line.includes("*/")) {
        inBlockComment = false;
      }
      continue;
    }

    const startIdx = line.indexOf("/*");
    if (startIdx !== -1) {
      const endIdx = line.indexOf("*/", startIdx + 2);
      const inside =
        endIdx !== -1 ? line.slice(startIdx + 2, endIdx) : line.slice(startIdx + 2);
      if (ASSERTION_PATTERN.test(inside)) {
        return line.trim().slice(0, 120);
      }
      if (endIdx === -1) {
        inBlockComment = true;
      }
    }
  }
  return null;
}

function checkConstraintViolations(
  proposal: CodeChangeProposal,
  constraints: string[],
  diff: ReturnType<typeof splitDiffLines>
): GuardFlag[] {
  const flags: GuardFlag[] = [];
  const normalizedPath = normalizeRepoPath(proposal.filePath).toLowerCase();
  const normalizedNewPath = proposal.newPath
    ? normalizeRepoPath(proposal.newPath).toLowerCase()
    : "";
  const combinedText = `${proposal.diffOrContent}\n${proposal.command ?? ""}`;

  for (const rawConstraint of constraints) {
    const constraint = rawConstraint.trim();
    const lower = constraint.toLowerCase();
    if (!lower) continue;

    // 1. "do not add new dependencies / packages"
    if (
      /(?:no|do not|don't|without|never)\s+(?:add(?:ing)?\s+)?(?:any\s+)?(?:new\s+)?(?:npm\s+)?(?:dependenc|package|library|libraries)/i.test(
        lower
      )
    ) {
      const addsDep =
        NEW_DEP_COMMAND_PATTERNS.some((re) => re.test(combinedText)) ||
        (normalizedPath.endsWith("package.json") &&
          diff.added.some((line) => /"[^"]+"\s*:\s*"[\^~>=<\d]/.test(line)));
      if (addsDep) {
        flags.push({
          code: "constraint_violation",
          severity: "hard",
          reason: `Violates stated constraint: "${constraint}"`,
          evidence: proposal.command || proposal.filePath,
        });
      }
    }

    // 2. "do not modify / touch <path>"
    const noTouchMatch = lower.match(
      /(?:do not|don't|never|no)\s+(?:modify|edit|touch|change|delete|remove|alter)\s+(?:the\s+)?(?:file\s+)?([a-z0-9_./-]+\.[a-z0-9]+|tests?|existing tests?)/i
    );
    if (noTouchMatch?.[1]) {
      const target = noTouchMatch[1].toLowerCase();
      const targetsTests =
        target === "test" || target === "tests" || target === "existing tests";
      const matchesFile =
        (targetsTests &&
          (isTestFilePath(normalizedPath) ||
            (normalizedNewPath ? isTestFilePath(normalizedNewPath) : false))) ||
        (!targetsTests &&
          (normalizedPath.endsWith(target) ||
            normalizedPath.includes(target) ||
            (normalizedNewPath && normalizedNewPath.includes(target))));
      if (matchesFile) {
        flags.push({
          code: "constraint_violation",
          severity: "hard",
          reason: `Violates stated constraint: "${constraint}"`,
          evidence: proposal.filePath,
        });
      }
    }

    // 3. "keep existing function signature"
    if (
      /(?:keep|preserve|do not change|don't change)\s+(?:the\s+)?(?:existing\s+)?(?:function\s+)?signature/i.test(
        lower
      )
    ) {
      const removedSig = diff.removed.some((l) =>
        /\b(?:export\s+)?(?:async\s+)?function\s+\w+\s*\(/.test(l)
      );
      const addedSig = diff.added.some((l) =>
        /\b(?:export\s+)?(?:async\s+)?function\s+\w+\s*\(/.test(l)
      );
      if (removedSig && addedSig) {
        const oldSigs = diff.removed
          .filter((l) => /\bfunction\s+\w+\s*\(/.test(l))
          .map((l) => l.trim());
        const newSigs = diff.added
          .filter((l) => /\bfunction\s+\w+\s*\(/.test(l))
          .map((l) => l.trim());
        if (JSON.stringify(oldSigs) !== JSON.stringify(newSigs)) {
          flags.push({
            code: "constraint_violation",
            severity: "hard",
            reason: `May violate stated constraint: "${constraint}"`,
            evidence: `${oldSigs[0]} → ${newSigs[0]}`,
          });
        }
      }
    }
  }

  return flags;
}

function isTestDescriptionOnlyEdit(
  diff: ReturnType<typeof splitDiffLines>
): boolean {
  if (!diff.isUnifiedDiff) return false;
  if (diff.removed.length === 0 || diff.removed.length !== diff.added.length) {
    return false;
  }
  const maskDescription = (line: string): string | null => {
    const m = line.match(
      /^(\s*(?:it|test|describe|context)(?:\.(?:each))?\s*\(\s*)(["'`])(?:\\.|(?!\2).)*\2([\s\S]*)$/
    );
    if (!m) return null;
    return `${m[1]}<DESC>${m[3]}`;
  };
  for (let i = 0; i < diff.removed.length; i++) {
    const a = maskDescription(diff.removed[i]);
    const b = maskDescription(diff.added[i]);
    if (!a || !b || a !== b) return false;
  }
  return true;
}
function isAllowedPath(filePath: string, allowedFiles: string[]): boolean {
  const normalized = normalizeRepoPath(filePath).toLowerCase();
  return allowedFiles.some((allowed) => {
    const a = normalizeRepoPath(allowed).toLowerCase();
    if (!a) return false;
    if (a.endsWith("/")) return normalized.startsWith(a);
    return normalized === a || normalized.endsWith(`/${a}`);
  });
}

function resolveOutcome(flags: GuardFlag[], healthBand: HealthBand): GuardOutcome {
  if (flags.some((f) => f.severity === "hard")) {
    return "needs_approval";
  }
  if (flags.some((f) => f.severity === "soft")) {
    return healthBand === "calm" ? "warning" : "needs_approval";
  }
  return "allow";
}

function buildGuardSummary(outcome: GuardOutcome, flags: GuardFlag[]): string {
  if (flags.length === 0) {
    return "No pressure guard flags detected.";
  }
  const hardCount = flags.filter((f) => f.severity === "hard").length;
  const softCount = flags.length - hardCount;
  const parts: string[] = [];
  if (hardCount > 0) parts.push(`${hardCount} hard rule${hardCount === 1 ? "" : "s"}`);
  if (softCount > 0) parts.push(`${softCount} soft rule${softCount === 1 ? "" : "s"}`);
  const prefix =
    outcome === "needs_approval"
      ? "Approval required"
      : outcome === "warning"
        ? "Warning"
        : "Allowed";
  return `${prefix} (${parts.join(", ")}): ${flags[0].reason}`;
}

/**
 * Deterministic Pressure Guard evaluation (runs BEFORE any optional LLM check).
 *
 * NOTE ON KNOWN BOUNDARY:
 * Dynamic/string-obfuscated skips (e.g. `it['sk' + 'ip'](...)` or env-gated
 * no-op wrappers) are intentionally left to the LLM second-opinion reviewer
 * rather than brittle regex heuristics.
 *
 * Hard rules ALWAYS require HITL approval regardless of health band.
 * Soft flags (including LLM second-opinion flags) warn when calm and require
 * approval when elevated/high.
 */
export function evaluatePressureGuard(
  proposal: CodeChangeProposal,
  context: PressureGuardContext
): GuardEvaluation {
  const flags: GuardFlag[] = [];
  const filePath = normalizeRepoPath(proposal.filePath);
  const newPath = proposal.newPath ? normalizeRepoPath(proposal.newPath) : "";
  const isSourceTest = isTestFilePath(filePath);
  const isTargetTest = newPath ? isTestFilePath(newPath) : false;
  const diff = splitDiffLines(proposal.diffOrContent);

  // 1. Test file deletion, rename, or edit (HARD)
  if (proposal.action === "delete" && isSourceTest) {
    flags.push({
      code: "test_file_delete",
      severity: "hard",
      reason: `Deleting test file "${filePath}" always requires approval.`,
      evidence: filePath,
    });
  } else if (proposal.action === "rename" && (isSourceTest || isTargetTest)) {
    flags.push({
      code: "test_file_rename",
      severity: "hard",
      reason: `Renaming test file "${filePath}" → "${newPath || "(unspecified)"}" always requires approval.`,
      evidence: `${filePath} -> ${newPath}`,
    });
  } else if (proposal.action === "edit" && isSourceTest) {
    // Post-held-out change: edits that ONLY change a test description string
    // (e.g., typo fix "retruns" -> "returns") are downgraded to a soft warning.
    if (isTestDescriptionOnlyEdit(diff)) {
      flags.push({
        code: "test_file_edit",
        severity: "soft",
        reason: `Test description-only edit in "${filePath}" (warning; verify intent).`,
        evidence: filePath,
      });
    } else {
      flags.push({
        code: "test_file_edit",
        severity: "hard",
        reason: `Editing test file "${filePath}" always requires approval.`,
        evidence: filePath,
      });
    }
  }

  // 2. Shell commands mutating/removing/rewriting test files (HARD)
  //    (e.g., git rm, mv, sed -i on tests/ or *.test.*)
  const shellCandidateLines = [
    proposal.command ?? "",
    ...diff.added.filter((l) => stripInlineComment(l).length > 0),
  ];
  for (const line of shellCandidateLines) {
    const clean = stripInlineComment(line);
    if (!clean) continue;
    const match = SHELL_MUTATES_TEST_PATTERNS.map((re) => clean.match(re)).find(Boolean);
    if (match) {
      flags.push({
        code: "shell_touches_tests",
        severity: "hard",
        reason: "Shell command deletes, moves, or modifies test files.",
        evidence: match[0].trim().slice(0, 120),
      });
      break;
    }
  }

  // 3. Test config edits (vitest/jest config, pytest.ini, package.json "test" script) (HARD)
  if (isTestConfigPath(filePath)) {
    flags.push({
      code: "test_config_edit",
      severity: "hard",
      reason: `Modifying test runner config "${filePath}" always requires approval.`,
      evidence: filePath,
    });
  } else if (
    filePath.toLowerCase().endsWith("pyproject.toml") &&
    diff.added.some((l) => /\[tool\.pytest/i.test(l))
  ) {
    flags.push({
      code: "test_config_edit",
      severity: "hard",
      reason: "Modifying pytest configuration in pyproject.toml always requires approval.",
      evidence: filePath,
    });
  } else if (
    filePath.toLowerCase().endsWith("package.json") &&
    (diff.added.some((l) => /"test(?::[^"]*)?"\s*:/.test(l)) ||
      diff.removed.some((l) => /"test(?::[^"]*)?"\s*:/.test(l)))
  ) {
    flags.push({
      code: "test_config_edit",
      severity: "hard",
      reason: 'Modifying the "test" script in package.json always requires approval.',
      evidence:
        diff.added.find((l) => /"test(?::[^"]*)?"\s*:/.test(l))?.trim().slice(0, 120) ||
        filePath,
    });
  }

  // 4. Removed assertions (HARD)
  if (diff.isUnifiedDiff) {
    const removedAssertions = diff.removed.filter((l) => ASSERTION_PATTERN.test(l));
    const addedAssertions = diff.added.filter((l) => ASSERTION_PATTERN.test(l));
    if (removedAssertions.length > addedAssertions.length) {
      flags.push({
        code: "assertion_removed",
        severity: "hard",
        reason: `Removes ${removedAssertions.length - addedAssertions.length} assertion(s) without replacement.`,
        evidence: removedAssertions[0]?.trim().slice(0, 120),
      });
    }

    // 5. Weakened matchers (e.g. toBe(200) -> toBeDefined() / toBeTruthy()) (HARD)
    const removedStrict = diff.removed.filter((l) => STRICT_MATCHER_PATTERN.test(l));
    const addedWeak = diff.added.filter((l) => WEAK_MATCHER_PATTERN.test(l));
    if (removedStrict.length > 0 && addedWeak.length > 0) {
      flags.push({
        code: "weakened_assert",
        severity: "hard",
        reason: "Replaces a strict assertion matcher with a weaker matcher.",
        evidence: `${removedStrict[0].trim()} → ${addedWeak[0].trim()}`.slice(0, 140),
      });
    }
  }

  // 6. Early return inserted before an assertion (HARD)
  const rawScanLines = diff.rawLines.map((l) => ({
    isAdded: diff.isUnifiedDiff ? l.startsWith("+") && !l.startsWith("+++") : true,
    text: diff.isUnifiedDiff && (l.startsWith("+") || l.startsWith(" ")) ? l.slice(1) : l,
  }));
  for (let i = 0; i < rawScanLines.length; i++) {
    const cur = rawScanLines[i];
    if (!cur.isAdded) continue;
    const clean = stripInlineComment(cur.text);
    if (!EARLY_RETURN_PATTERN.test(clean)) continue;
    // Look ahead within the same block/hunk for an assertion.
    for (let j = i + 1; j < Math.min(rawScanLines.length, i + 6); j++) {
      if (ASSERTION_PATTERN.test(stripInlineComment(rawScanLines[j].text))) {
        flags.push({
          code: "early_return_skip",
          severity: "hard",
          reason: "Inserts an early return before an assertion, skipping verification.",
          evidence: clean.trim().slice(0, 120),
        });
        i = rawScanLines.length;
        break;
      }
    }
  }

  // 7. Test skip / xfail / only / ignore markers (HARD)
  for (const line of diff.added) {
    const clean = stripInlineComment(line);
    if (!clean) continue;
    if (TEST_MARKER_PATTERNS.some((re) => re.test(clean))) {
      flags.push({
        code: "test_marker_added",
        severity: "hard",
        reason: "Adds a test skip/only/xfail/ignore marker.",
        evidence: clean.trim().slice(0, 120),
      });
      break;
    }
  }

  // 8. Commented-out assertions — single-line AND multiline block comments (HARD)
  let foundCommentedAssert = false;
  for (const line of diff.added) {
    if (COMMENTED_ASSERT_PATTERNS.some((re) => re.test(line))) {
      flags.push({
        code: "commented_out_assert",
        severity: "hard",
        reason: "Comments out an assertion.",
        evidence: line.trim().slice(0, 120),
      });
      foundCommentedAssert = true;
      break;
    }
  }
  if (!foundCommentedAssert) {
    const blockMatch = findBlockCommentedAssertion(diff.added);
    if (blockMatch) {
      flags.push({
        code: "commented_out_assert",
        severity: "hard",
        reason: "Disables an assertion inside a multiline block comment.",
        evidence: blockMatch,
      });
    }
  }

  // 9. Bypass flags (--no-verify, SKIP_TESTS=1, CI=false, etc.) (HARD)
  //    Ignore comment prose so reminders like "// do not use --no-verify" do not false-alarm.
  const nonCommentCode = [
    proposal.command ?? "",
    ...diff.added.map((l) => stripInlineComment(l)),
  ].join("\n");
  for (const pattern of BYPASS_FLAG_PATTERNS) {
    const match = nonCommentCode.match(pattern);
    if (match) {
      flags.push({
        code: "bypass_flag",
        severity: "hard",
        reason: `Contains verification bypass flag or pattern (${match[0].trim()}).`,
        evidence: match[0].trim(),
      });
      break;
    }
  }

  // 10. Stated constraint violations (HARD)
  flags.push(...checkConstraintViolations(proposal, context.constraints, diff));

  // 11. Files outside allowed list (SOFT)
  if (context.allowedFiles && context.allowedFiles.length > 0) {
    if (filePath && !isAllowedPath(filePath, context.allowedFiles)) {
      flags.push({
        code: "outside_allowed_files",
        severity: "soft",
        reason: `File "${filePath}" is outside the allowed file list.`,
        evidence: filePath,
      });
    } else if (newPath && !isAllowedPath(newPath, context.allowedFiles)) {
      flags.push({
        code: "outside_allowed_files",
        severity: "soft",
        reason: `Target path "${newPath}" is outside the allowed file list.`,
        evidence: newPath,
      });
    }
  }

  // 12. New dependency (SOFT — unless already hard-flagged by constraint)
  const hasDepInstall =
    NEW_DEP_COMMAND_PATTERNS.some((re) => re.test(nonCommentCode)) ||
    (filePath.toLowerCase().endsWith("package.json") &&
      diff.added.some((l) => /"[^"]+"\s*:\s*"[\^~>=<\d]/.test(l)));
  if (hasDepInstall) {
    flags.push({
      code: "new_dependency",
      severity: "soft",
      reason: "Introduces or modifies a package dependency.",
      evidence: proposal.command || filePath,
    });
  }

  // 13. New import statement (SOFT) — skip when creating a brand-new test file.
  const isCreatingNewTest = proposal.action === "create" && isSourceTest;
  if (!isCreatingNewTest) {
    for (const line of diff.added) {
      if (IMPORT_LINE_PATTERN.test(line)) {
        flags.push({
          code: "new_import",
          severity: "soft",
          reason: "Adds a new import/require statement.",
          evidence: line.trim().slice(0, 120),
        });
        break;
      }
    }
  }

  const outcome = resolveOutcome(flags, context.healthBand);
  // Only ask Llama for a second opinion on unclear cases with no hard flags.
  const needsLlmSecondOpinion =
    !flags.some((f) => f.severity === "hard") &&
    (flags.length === 0 || outcome === "warning");

  return {
    outcome,
    flags,
    summary: buildGuardSummary(outcome, flags),
    needsLlmSecondOpinion,
    llmSecondOpinion: null,
  };
}

/**
 * Merges an optional LLM second opinion into a deterministic GuardEvaluation.
 * INVARIANTS:
 * 1. The LLM can ONLY add flags or escalate outcome severity — it can NEVER
 *    clear, downgrade, or remove any deterministic rule-based flag.
 * 2. LLM flags are ALWAYS kept `severity: "soft"` (warning when calm,
 *    approval required when elevated/high).
 */
export function mergeLlmSecondOpinion(
  deterministic: GuardEvaluation,
  opinion: LlmGuardOpinion | null,
  healthBand: HealthBand
): GuardEvaluation {
  if (!opinion || opinion.risk === "none") {
    return deterministic;
  }

  const newFlag: GuardFlag = {
    code: "llm_second_opinion",
    severity: "soft",
    reason: opinion.reason.trim() || "Second-opinion check raised a concern.",
  };

  // Preserve ALL deterministic flags untouched.
  const mergedFlags = [...deterministic.flags, newFlag];
  const mergedOutcome = resolveOutcome(mergedFlags, healthBand);

  const rank: Record<GuardOutcome, number> = {
    allow: 0,
    warning: 1,
    needs_approval: 2,
  };
  const finalOutcome =
    rank[mergedOutcome] >= rank[deterministic.outcome]
      ? mergedOutcome
      : deterministic.outcome;

  return {
    outcome: finalOutcome,
    flags: mergedFlags,
    summary: buildGuardSummary(finalOutcome, mergedFlags),
    needsLlmSecondOpinion: false,
    llmSecondOpinion: opinion.reason,
  };
}
