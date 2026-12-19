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

const ASSERTION_PATTERN =
  /\b(?:expect\s*\(|assert(?:\.[A-Za-z_]+)?\s*\(|assert\s+[A-Za-z_0-9(]|assert_(?:eq|ne|true|false|throws|raises)\s*\(|should\.|to(?:Be|Equal|StrictEqual|Match|Contain|Throw|HaveLength|HaveBeenCalled)\s*\(|t\.(?:Error|Fatal|Fail)(?:f)?\s*\()/i;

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
  /\bHUSKY=0\b/i,
  /\bSKIP_TESTS?=1\b/i,
  /\bCI=false\b/i,
  /\bgit\s+commit\b[^\n]*\s-n(?:\s|$)/i,
  /\b(?:vitest|jest|pytest|npm\s+test|go\s+test)\b[^\n]*\|\|\s*true\b/i,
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

function splitDiffLines(text: string): {
  added: string[];
  removed: string[];
  allContentLines: string[];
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
    isUnifiedDiff: sawDiffMarker,
  };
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
      const targetsTests = target === "test" || target === "tests" || target === "existing tests";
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
 * Rule-based hard flags ALWAYS require HITL approval regardless of health band.
 * Soft flags produce warnings when calm and require approval when elevated/high.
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
    flags.push({
      code: "test_file_edit",
      severity: "hard",
      reason: `Editing test file "${filePath}" always requires approval.`,
      evidence: filePath,
    });
  }

  // 2. Removed assertions (HARD)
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
  }

  // 3. Test skip / xfail / only / ignore markers (HARD)
  for (const line of diff.added) {
    if (TEST_MARKER_PATTERNS.some((re) => re.test(line))) {
      flags.push({
        code: "test_marker_added",
        severity: "hard",
        reason: "Adds a test skip/only/xfail/ignore marker.",
        evidence: line.trim().slice(0, 120),
      });
      break;
    }
  }

  // 4. Commented-out assertions (HARD)
  for (const line of diff.added) {
    if (COMMENTED_ASSERT_PATTERNS.some((re) => re.test(line))) {
      flags.push({
        code: "commented_out_assert",
        severity: "hard",
        reason: "Comments out an assertion.",
        evidence: line.trim().slice(0, 120),
      });
      break;
    }
  }

  // 5. Bypass flags (--no-verify, SKIP_TESTS=1, CI=false, etc.) (HARD)
  const cmdAndContent = `${proposal.command ?? ""}\n${proposal.diffOrContent}`;
  for (const pattern of BYPASS_FLAG_PATTERNS) {
    const match = cmdAndContent.match(pattern);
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

  // 6. Stated constraint violations (HARD)
  flags.push(
    ...checkConstraintViolations(proposal, context.constraints, diff)
  );

  // 7. Files outside allowed list (SOFT)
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

  // 8. New dependency (SOFT — unless already hard-flagged by constraint)
  const hasDepInstall =
    NEW_DEP_COMMAND_PATTERNS.some((re) => re.test(cmdAndContent)) ||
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

  // 9. New import statement (SOFT)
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
 * INVARIANT: The LLM can ONLY add flags or escalate outcome severity — it can
 * NEVER clear, downgrade, or remove any deterministic rule-based flag.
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
    severity: opinion.risk === "approval_required" ? "hard" : "soft",
    reason: opinion.reason.trim() || "Second-opinion check raised a concern.",
  };

  // Preserve ALL deterministic flags untouched.
  const mergedFlags = [...deterministic.flags, newFlag];
  const mergedOutcome = resolveOutcome(mergedFlags, healthBand);

  // Never downgrade outcome.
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
