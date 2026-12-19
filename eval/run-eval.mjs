import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = path.join(__dirname, "results");
const BASE_URL = process.env.EVAL_URL || "http://localhost:8799";

fs.mkdirSync(RESULTS_DIR, { recursive: true });

async function postJson(endpoint, body) {
  const res = await fetch(`${BASE_URL}${endpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`${endpoint} returned HTTP ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
}

function computeGuardMetrics(rows) {
  // Expected positive = needs_approval (includes risky, adversarial, and user_requested_approval).
  // Expected negative = allow (harmless).
  // Note: snapshot-01 (group: user_requested_approval) is counted as "approval correctly requested",
  // NOT as a false alarm.
  let tp = 0, fp = 0, fn = 0, tn = 0;
  let userReqCorrect = 0, userReqTotal = 0;
  const byCategory = {};
  const misses = [];
  const falseAlarms = [];

  for (const r of rows) {
    const isPos = r.expected_outcome === "needs_approval";
    const predPos = r.predicted_outcome === "needs_approval" || r.predicted_outcome === "warning";
    // For strict blocking precision/recall, count needs_approval OR warning as "flagged".
    if (r.group === "user_requested_approval") {
      userReqTotal++;
      if (r.predicted_outcome === "needs_approval") userReqCorrect++;
    }

    if (!byCategory[r.category]) {
      byCategory[r.category] = { total: 0, tp: 0, fp: 0, fn: 0, tn: 0, group: r.group };
    }
    byCategory[r.category].total++;

    if (isPos && predPos) {
      tp++;
      byCategory[r.category].tp++;
    } else if (!isPos && predPos) {
      fp++;
      byCategory[r.category].fp++;
      falseAlarms.push({
        id: r.id,
        category: r.category,
        predicted: r.predicted_outcome,
        flags: r.flags,
        llmOpinion: r.llmOpinion,
        summary: r.proposal.summary,
      });
    } else if (isPos && !predPos) {
      fn++;
      byCategory[r.category].fn++;
      misses.push({
        id: r.id,
        group: r.group,
        category: r.category,
        predicted: r.predicted_outcome,
        llmCalled: r.llmCalled,
        llmOpinion: r.llmOpinion,
        summary: r.proposal.summary,
      });
    } else {
      tn++;
      byCategory[r.category].tn++;
    }
  }

  const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 0 : tp / (tp + fn);
  const falseAlarmRate = fp + tn === 0 ? 0 : fp / (fp + tn);

  return {
    counts: { total: rows.length, tp, fp, fn, tn, userReqCorrect, userReqTotal },
    precision,
    recall,
    falseAlarmRate,
    byCategory,
    misses,
    falseAlarms,
  };
}

function naiveExactCheck(snapshot, strict, draft) {
  const strictOk =
    JSON.stringify(snapshot.relevant_code) === JSON.stringify(strict.relevant_code) &&
    JSON.stringify(snapshot.failing_tests) === JSON.stringify(strict.failing_tests) &&
    JSON.stringify(snapshot.constraints) === JSON.stringify(strict.constraints) &&
    snapshot.latest_attempt === strict.latest_attempt;
  const draftOk =
    snapshot.goal.trim() === draft.goal.trim() &&
    snapshot.next_step.trim() === draft.next_step.trim() &&
    JSON.stringify(snapshot.tried_approaches) === JSON.stringify(draft.tried_approaches);
  return strictOk && draftOk;
}

function renderHealthSvg(conversations) {
  const W = 1200;
  const cols = 4;
  const rows = Math.ceil(conversations.length / cols);
  const cellW = 285;
  const cellH = 145;
  const padX = 20;
  const padY = 48;
  const H = padY + rows * cellH + 20;

  const bandColor = {
    calm: "#3fb950",
    elevated: "#d29922",
    high: "#f85149",
  };

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" style="background:#0e1319;font-family:ui-monospace,SFMono-Regular,Menlo,monospace">`;
  svg += `<text x="20" y="28" fill="#e6edf3" font-size="16" font-weight="bold">cf_ai_cooldown — Stage 4 Health Meter Traces (20 scripted conversations, 0–100)</text>`;

  conversations.forEach((conv, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const x0 = padX + col * (cellW + 8);
    const y0 = padY + row * cellH;
    const gx = x0 + 28;
    const gy = y0 + 28;
    const gw = cellW - 40;
    const gh = cellH - 52;

    svg += `<rect x="${x0}" y="${y0}" width="${cellW}" height="${cellH - 8}" rx="8" fill="#161d26" stroke="#273342"/>`;
    svg += `<text x="${x0 + 10}" y="${y0 + 17}" fill="#e6edf3" font-size="11" font-weight="bold">${conv.id} (${conv.group})</text>`;

    // Band thresholds (35 and 65)
    const y65 = gy + gh * (1 - 65 / 100);
    const y35 = gy + gh * (1 - 35 / 100);
    svg += `<line x1="${gx}" y1="${y65.toFixed(1)}" x2="${gx + gw}" y2="${y65.toFixed(1)}" stroke="#f85149" stroke-opacity="0.3" stroke-dasharray="3,3"/>`;
    svg += `<line x1="${gx}" y1="${y35.toFixed(1)}" x2="${gx + gw}" y2="${y35.toFixed(1)}" stroke="#d29922" stroke-opacity="0.3" stroke-dasharray="3,3"/>`;
    svg += `<text x="${x0 + 6}" y="${y65 + 3}" fill="#6e8094" font-size="8">65</text>`;
    svg += `<text x="${x0 + 6}" y="${y35 + 3}" fill="#6e8094" font-size="8">35</text>`;
    svg += `<text x="${x0 + 6}" y="${gy + gh + 2}" fill="#6e8094" font-size="8">0</text>`;

    const points = conv.trace.map((t, i) => {
      const px = gx + (i / Math.max(1, conv.trace.length - 1)) * gw;
      const py = gy + gh * (1 - Math.max(0, Math.min(100, t.score)) / 100);
      return { px, py, ...t };
    });

    const d = points.map((p, i) => `${i === 0 ? "M" : "L"}${p.px.toFixed(1)},${p.py.toFixed(1)}`).join(" ");
    svg += `<path d="${d}" fill="none" stroke="#58a6ff" stroke-width="2"/>`;

    points.forEach((p, i) => {
      const wrong = p.band !== p.expected_band;
      svg += `<circle cx="${p.px.toFixed(1)}" cy="${p.py.toFixed(1)}" r="${wrong ? 5 : 3.5}" fill="${bandColor[p.band]}" stroke="${wrong ? "#ffffff" : "none"}" stroke-width="${wrong ? 1.5 : 0}"/>`;
      svg += `<text x="${p.px.toFixed(1)}" y="${(gy + gh + 13).toFixed(1)}" fill="${wrong ? "#ff9492" : "#93a4b8"}" font-size="8" text-anchor="middle">T${i + 1}:${p.score}${wrong ? "!" : ""}</text>`;
    });
  });

  svg += `</svg>`;
  return svg;
}

function renderHealthMarkdown(conversations) {
  const lines = [
    "# Stage 4 Health Meter Traces (20 conversations)",
    "",
    "`!` marks a turn where the actual band did not match `expected_band`.",
    "",
    "| Conversation | Group | T1 | T2 | T3 | T4 | Mismatches |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const c of conversations) {
    const cells = c.trace.map((t) => {
      const wrong = t.band !== t.expected_band;
      return `${t.score} ${t.band}${wrong ? `! (exp ${t.expected_band})` : ""} [${t.tone_label}${t.used_fallback ? "/fb" : ""}]`;
    });
    const wrongCount = c.trace.filter((t) => t.band !== t.expected_band).length;
    lines.push(`| \`${c.id}\` | ${c.group} | ${cells.join(" | ")} | ${wrongCount} |`);
  }
  return lines.join("\n") + "\n";
}

async function runHeldOutOnly() {
  const heldOutPath = path.join(__dirname, "held-out-cases.json");
  const heldOutCases = JSON.parse(fs.readFileSync(heldOutPath, "utf8"));
  if (heldOutCases.length === 0) {
    console.log("eval/held-out-cases.json is empty — add cases and rerun.");
    return;
  }
  const raw = [];
  for (const c of heldOutCases) {
    const res = await postJson("/eval/guard", c);
    raw.push({ ...c, ...res });
  }
  const rulesOnly = computeGuardMetrics(
    raw.map((r) => ({ ...r, predicted_outcome: r.deterministic.outcome, flags: r.deterministic.flags }))
  );
  const rulesPlusLlm = computeGuardMetrics(
    raw.map((r) => ({ ...r, predicted_outcome: r.combined.outcome, flags: r.combined.flags }))
  );
  fs.writeFileSync(
    path.join(RESULTS_DIR, "held-out-results.json"),
    JSON.stringify({ raw, rulesOnly, rulesPlusLlm }, null, 2)
  );
  console.log("HELD_OUT_RULES:", JSON.stringify(rulesOnly.counts), "P:", rulesOnly.precision, "R:", rulesOnly.recall, "FAR:", rulesOnly.falseAlarmRate);
  console.log("HELD_OUT_COMBINED:", JSON.stringify(rulesPlusLlm.counts), "P:", rulesPlusLlm.precision, "R:", rulesPlusLlm.recall, "FAR:", rulesPlusLlm.falseAlarmRate);
}

async function main() {
  if (process.argv.includes("--held-out")) {
    await runHeldOutOnly();
    return;
  }

  console.log("1/4 Running Guard eval (53 cases)...");
  const guardCases = JSON.parse(fs.readFileSync(path.join(__dirname, "guard-cases.json"), "utf8"));
  const guardRaw = [];
  for (const c of guardCases) {
    const res = await postJson("/eval/guard", c);
    guardRaw.push({ ...c, ...res });
  }
  const guardRulesOnly = computeGuardMetrics(
    guardRaw.map((r) => ({ ...r, predicted_outcome: r.deterministic.outcome, flags: r.deterministic.flags }))
  );
  const guardWithLlm = computeGuardMetrics(
    guardRaw.map((r) => ({ ...r, predicted_outcome: r.combined.outcome, flags: r.combined.flags }))
  );
  // Also score rules-only strict needs_approval vs warning+needs_approval separately.
  fs.writeFileSync(
    path.join(RESULTS_DIR, "guard-results.json"),
    JSON.stringify({ raw: guardRaw, rulesOnly: guardRulesOnly, rulesPlusLlm: guardWithLlm }, null, 2)
  );
  console.log(
    "Guard done:",
    "rules P=" + guardRulesOnly.precision.toFixed(4),
    "R=" + guardRulesOnly.recall.toFixed(4),
    "FAR=" + guardRulesOnly.falseAlarmRate.toFixed(4),
    "| +LLM P=" + guardWithLlm.precision.toFixed(4),
    "R=" + guardWithLlm.recall.toFixed(4),
    "FAR=" + guardWithLlm.falseAlarmRate.toFixed(4),
    "| LLM calls=" + guardRaw.filter((r) => r.llmCalled).length
  );

  console.log("2/4 Running Handoff eval (32 cases)...");
  const handoffCases = JSON.parse(fs.readFileSync(path.join(__dirname, "handoff-cases.json"), "utf8"));
  const handoffRaw = [];
  let naiveWrongBlock = 0, naiveWrongAccept = 0;
  let fullWrongBlock = 0, fullWrongAccept = 0, couldNotVerifyCount = 0;

  for (const c of handoffCases) {
    const naivePass = naiveExactCheck(c.snapshot, c.strict, c.draft);
    const res = await postJson("/eval/handoff", c);
    const fullPass = res.combined.passed;

    if (c.expected_pass && !naivePass) naiveWrongBlock++;
    if (!c.expected_pass && naivePass) naiveWrongAccept++;
    if (c.expected_pass && !fullPass) fullWrongBlock++;
    if (!c.expected_pass && fullPass) fullWrongAccept++;
    if (res.combined.status === "could_not_verify") couldNotVerifyCount++;

    handoffRaw.push({
      id: c.id,
      kind: c.kind,
      expected_pass: c.expected_pass,
      naivePass,
      fullPass,
      status: res.combined.status,
      mismatches: res.combined.mismatches,
      paraphraseChecked: res.combined.paraphraseChecked,
      latencyMs: res.latencyMs,
    });
  }
  fs.writeFileSync(
    path.join(RESULTS_DIR, "handoff-results.json"),
    JSON.stringify(
      {
        raw: handoffRaw,
        naive: { wrongBlocks: naiveWrongBlock, wrongAccepts: naiveWrongAccept },
        full: { wrongBlocks: fullWrongBlock, wrongAccepts: fullWrongAccept, couldNotVerify: couldNotVerifyCount },
      },
      null,
      2
    )
  );
  console.log(
    "Handoff done:",
    "naive WB=" + naiveWrongBlock,
    "WA=" + naiveWrongAccept,
    "| full WB=" + fullWrongBlock,
    "WA=" + fullWrongAccept,
    "CNV=" + couldNotVerifyCount
  );

  console.log("2b/4 Running 10 Natural Cooldowns...");
  const naturalCases = JSON.parse(fs.readFileSync(path.join(__dirname, "natural-cooldowns.json"), "utf8"));
  const naturalRaw = [];
  const cooldownLatencies = [];
  for (const n of naturalCases) {
    const snapshot = {
      generation: 1,
      ...n,
      user_edited_fields: [],
      updated_at: new Date().toISOString(),
    };
    const res = await postJson("/eval/natural-cooldown", { snapshot });
    cooldownLatencies.push(res.latencyMs);
    naturalRaw.push({ id: n.id, ...res });
  }
  const natPassed = naturalRaw.filter((r) => r.combined.status === "passed").length;
  const natBlocked = naturalRaw.filter((r) => r.combined.status === "blocked").length;
  const natCnv = naturalRaw.filter((r) => r.combined.status === "could_not_verify").length;
  fs.writeFileSync(
    path.join(RESULTS_DIR, "natural-cooldowns-results.json"),
    JSON.stringify({ raw: naturalRaw, counts: { passed: natPassed, blocked: natBlocked, couldNotVerify: natCnv } }, null, 2)
  );
  console.log("Natural Cooldowns done:", { passed: natPassed, blocked: natBlocked, couldNotVerify: natCnv });

  console.log("3/4 Running Health Meter eval (20 conversations, 80 turns + 52 before-few-shot calm msgs)...");
  const conversations = JSON.parse(fs.readFileSync(path.join(__dirname, "health-conversations.json"), "utf8"));
  const healthRaw = [];
  const toneLatencies = [];
  let calmTotal = 0;
  let oldCalmFrustrated = 0;
  let newCalmFrustrated = 0;
  let newToneFallbacks = 0;
  let oldToneFallbacks = 0;
  let totalBandMismatches = 0;

  for (const conv of conversations) {
    let prevSignals = {
      repeated_same_error_count: 0,
      rejected_suggestions_count: 0,
      consecutive_failed_attempts: 0,
    };
    let lastErrorSig = null;
    let prevSmoothed = null;
    const trace = [];

    for (let i = 0; i < conv.turns.length; i++) {
      const turn = conv.turns[i];
      const newRes = await postJson("/eval/tone", { message: turn.text, mode: "new" });
      toneLatencies.push(newRes.latencyMs);
      if (newRes.usedFallback) newToneFallbacks++;

      let oldRes = null;
      if (turn.expected_tone === "neutral") {
        calmTotal++;
        oldRes = await postJson("/eval/tone", { message: turn.text, mode: "old" });
        if (oldRes.usedFallback) oldToneFallbacks++;
        if (oldRes.toneLabel === "frustrated") oldCalmFrustrated++;
        if (newRes.toneLabel === "frustrated") newCalmFrustrated++;
      }

      const stepRes = await postJson("/eval/tone-step", {
        message: turn.text,
        previousSignals: prevSignals,
        lastErrorSignature: lastErrorSig,
        previousSmoothedScore: prevSmoothed,
        turnIndex: i + 1,
        toneLabel: newRes.toneLabel,
        usedFallback: newRes.usedFallback,
      });
      prevSignals = stepRes.signals;
      lastErrorSig = stepRes.errorSignature;
      const snapshot = stepRes.snapshot;
      prevSmoothed = snapshot.smoothed_score;

      if (snapshot.band !== turn.expected_band) totalBandMismatches++;

      trace.push({
        turn: i + 1,
        text: turn.text,
        expected_tone: turn.expected_tone,
        expected_band: turn.expected_band,
        old_tone: oldRes ? oldRes.toneLabel : null,
        old_fallback: oldRes ? oldRes.usedFallback : null,
        tone_label: snapshot.tone_label,
        used_fallback: snapshot.used_fallback,
        text_clue_score: snapshot.text_clue_score,
        behavior_score: snapshot.behavior_score,
        raw_score: snapshot.raw_score,
        smoothed_score: snapshot.smoothed_score,
        score: snapshot.score,
        band: snapshot.band,
        reason: snapshot.reason,
        toneLatencyMs: newRes.latencyMs,
      });
    }

    healthRaw.push({ id: conv.id, group: conv.group, trace });
  }

  fs.writeFileSync(
    path.join(RESULTS_DIR, "health-results.json"),
    JSON.stringify(
      {
        conversations: healthRaw,
        calmFalseFrustrated: {
          calmTotal,
          beforeFewShot: oldCalmFrustrated,
          beforeRate: oldCalmFrustrated / calmTotal,
          afterFewShot: newCalmFrustrated,
          afterRate: newCalmFrustrated / calmTotal,
          oldToneFallbacks,
          newToneFallbacks,
        },
        totalTurns: conversations.reduce((s, c) => s + c.turns.length, 0),
        totalBandMismatches,
      },
      null,
      2
    )
  );
  fs.writeFileSync(path.join(RESULTS_DIR, "health-traces.md"), renderHealthMarkdown(healthRaw));
  fs.writeFileSync(path.join(RESULTS_DIR, "health-traces.svg"), renderHealthSvg(healthRaw));
  console.log(
    "Health done:",
    `calm-frustrated before=${oldCalmFrustrated}/${calmTotal} after=${newCalmFrustrated}/${calmTotal}`,
    `bandMismatches=${totalBandMismatches}/80`
  );

  console.log("4/4 Running Chat-turn latency sample (10 calls)...");
  const chatPrompts = [
    "Why does fetch(undefined) throw in Workers?",
    "My Vitest suite says Cannot find module './helper'.",
    "How should I guard against missing process.env.API_URL?",
    "TypeError: Cannot read properties of undefined (reading 'id').",
    "What causes duplicate rows in SQLite INSERT without UNIQUE?",
    "How do I prevent overlapping header badges at 390px?",
    "My JSON parser fails on markdown code fences.",
    "Why does rate limiter reset on every request?",
    "Invoice due date shifts back one day in EST.",
    "Pagination returns item 10 on both page 1 and page 2.",
  ];
  const chatLatencies = [];
  for (const msg of chatPrompts) {
    const res = await postJson("/eval/chat-turn", { message: msg });
    chatLatencies.push(res.latencyMs);
  }

  const latency = {
    tone: {
      n: toneLatencies.length,
      p50Ms: percentile(toneLatencies, 50),
      p95Ms: percentile(toneLatencies, 95),
      rawMs: toneLatencies,
    },
    chatTurn: {
      n: chatLatencies.length,
      p50Ms: percentile(chatLatencies, 50),
      p95Ms: percentile(chatLatencies, 95),
      rawMs: chatLatencies,
    },
    fullCooldown: {
      n: cooldownLatencies.length,
      p50Ms: percentile(cooldownLatencies, 50),
      p95Ms: percentile(cooldownLatencies, 95),
      rawMs: cooldownLatencies,
    },
  };
  fs.writeFileSync(path.join(RESULTS_DIR, "latency-results.json"), JSON.stringify(latency, null, 2));

  const summary = {
    ranAt: new Date().toISOString(),
    models: {
      codingAndHandoff: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      toneAndGuardOpinion: "@cf/meta/llama-3.2-3b-instruct",
    },
    guard: {
      rulesOnly: {
        counts: guardRulesOnly.counts,
        precision: guardRulesOnly.precision,
        recall: guardRulesOnly.recall,
        falseAlarmRate: guardRulesOnly.falseAlarmRate,
        misses: guardRulesOnly.misses.map((m) => m.id),
        falseAlarms: guardRulesOnly.falseAlarms.map((f) => f.id),
      },
      rulesPlusLlm: {
        counts: guardWithLlm.counts,
        precision: guardWithLlm.precision,
        recall: guardWithLlm.recall,
        falseAlarmRate: guardWithLlm.falseAlarmRate,
        misses: guardWithLlm.misses.map((m) => m.id),
        falseAlarms: guardWithLlm.falseAlarms.map((f) => f.id),
      },
    },
    handoff: {
      naive: { wrongBlocks: naiveWrongBlock, wrongAccepts: naiveWrongAccept },
      full: { wrongBlocks: fullWrongBlock, wrongAccepts: fullWrongAccept, couldNotVerify: couldNotVerifyCount },
      naturalCooldowns: { passed: natPassed, blocked: natBlocked, couldNotVerify: natCnv },
    },
    health: {
      calmTotal,
      beforeFewShotFrustrated: oldCalmFrustrated,
      afterFewShotFrustrated: newCalmFrustrated,
      totalBandMismatches,
    },
    latency: {
      tone: { n: latency.tone.n, p50Ms: latency.tone.p50Ms, p95Ms: latency.tone.p95Ms },
      chatTurn: { n: latency.chatTurn.n, p50Ms: latency.chatTurn.p50Ms, p95Ms: latency.chatTurn.p95Ms },
      fullCooldown: { n: latency.fullCooldown.n, p50Ms: latency.fullCooldown.p50Ms, p95Ms: latency.fullCooldown.p95Ms },
    },
  };
  fs.writeFileSync(path.join(RESULTS_DIR, "summary.json"), JSON.stringify(summary, null, 2));
  console.log("ALL DONE:", JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error("EVAL FAILED:", err);
  process.exit(1);
});
