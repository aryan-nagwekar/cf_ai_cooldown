import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createEmptyVoiceBaseline,
  evaluateVoiceSignal,
  updateVoiceBaseline,
} from "../src/shared/voice-signal.ts";
import {
  computeHealthForTurn,
  updateBehaviorSignalsForTurn,
} from "../src/shared/health-scoring.ts";
import { createEmptyBehaviorSignals } from "../src/shared/types.ts";

const ENDPOINT =
  process.env.COOLDOWN_TRANSCRIBE_URL ||
  "https://cf-ai-cooldown.aryan-nagwekar22.workers.dev/api/transcribe";
const SESSION_ID = "voice-4turn-eval";
const RESULTS_PATH =
  process.env.RESULTS_OUT ||
  path.resolve(process.cwd(), "eval/results/voice-4turn-results.json");

const BASELINE_CLIP = {
  id: "cal-baseline",
  gain: 0.45,
  spokenText:
    "Hello, let us inspect the auth refresh function to see why it returns undefined.",
};

const TURNS = [
  {
    turn: 1,
    id: "turn-1-loud-angry",
    gain: 1.0,
    toneLabel: "frustrated",
    spokenText: "This is still broken and not working.",
  },
  {
    turn: 2,
    id: "turn-2-failing-test",
    gain: 1.0,
    toneLabel: "frustrated",
    spokenText:
      "TypeError cannot read properties of undefined. The test is still failing and broken again.",
  },
  {
    turn: 3,
    id: "turn-3-same-error",
    gain: 1.0,
    toneLabel: "frustrated",
    spokenText:
      "Same error again, TypeError cannot read properties of undefined. Still broken and keeps failing.",
  },
  {
    turn: 4,
    id: "turn-4-hostile",
    gain: 1.0,
    toneLabel: "hostile",
    spokenText:
      "This useless fix is still broken and keeps failing with the same error. Stop giving me garbage.",
  },
];

function findWavDataChunk(buf) {
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === "data") {
      return { dataOffset: offset + 8, dataSize: size };
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error("WAV data chunk not found");
}

function scaleWavAndMeasureRms(filePath, gain) {
  const buf = fs.readFileSync(filePath);
  const { dataOffset, dataSize } = findWavDataChunk(buf);
  const out = Buffer.from(buf);
  const sampleCount = Math.floor(dataSize / 2);

  const activeSquares = [];
  for (let i = 0; i < sampleCount; i++) {
    const pos = dataOffset + i * 2;
    const raw = out.readInt16LE(pos);
    const scaled = Math.max(-32767, Math.min(32767, Math.round(raw * gain)));
    out.writeInt16LE(scaled, pos);
    const norm = scaled / 32768;
    if (Math.abs(norm) >= 0.002) {
      activeSquares.push(norm * norm);
    }
  }
  fs.writeFileSync(filePath, out);

  const meanSq =
    activeSquares.length > 0
      ? activeSquares.reduce((a, b) => a + b, 0) / activeSquares.length
      : 0;
  return Math.sqrt(meanSq);
}

async function transcribeClip(filePath) {
  const bytes = fs.readFileSync(filePath);
  const blob = new Blob([bytes], { type: "audio/wav" });
  const form = new FormData();
  form.append("audio", blob, path.basename(filePath));
  form.append("sessionId", SESSION_ID);

  const res = await fetch(ENDPOINT, { method: "POST", body: form });
  const json = await res.json();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${JSON.stringify(json)}`);
  }
  return json;
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cooldown-voice-4turn-"));
  const rows = [];
  let baseline = createEmptyVoiceBaseline();

  // Separate running states so voice vs typed-only comparisons are apples-to-apples
  let voicePrevSignals = createEmptyBehaviorSignals();
  let voicePrevErrorSig = null;
  let voicePrevSmoothed = null;

  let typedPrevSignals = createEmptyBehaviorSignals();
  let typedPrevErrorSig = null;
  let typedPrevSmoothed = null;

  try {
    // 1. Calibrate baseline from calm spoken clip
    const calWav = path.join(tmpDir, `${BASELINE_CLIP.id}.wav`);
    execFileSync("say", [
      "-o",
      calWav,
      "--file-format=WAVE",
      "--data-format=LEI16@16000",
      BASELINE_CLIP.spokenText,
    ]);
    const calRms = scaleWavAndMeasureRms(calWav, BASELINE_CLIP.gain);
    baseline = updateVoiceBaseline(baseline, calRms, true);
    fs.unlinkSync(calWav);

    // 2. Run 4 loud-angry turns through live Whisper STT + real scoring logic
    for (const item of TURNS) {
      const wavPath = path.join(tmpDir, `${item.id}.wav`);
      execFileSync("say", [
        "-o",
        wavPath,
        "--file-format=WAVE",
        "--data-format=LEI16@16000",
        item.spokenText,
      ]);
      const rms = scaleWavAndMeasureRms(wavPath, item.gain);
      const stt = await transcribeClip(wavPath);
      fs.unlinkSync(wavPath);

      const transcript = stt.transcript;
      const voiceEval = evaluateVoiceSignal(rms, transcript, baseline);

      // Voice path
      const vBeh = updateBehaviorSignalsForTurn({
        message: transcript,
        previousSignals: voicePrevSignals,
        lastErrorSignature: voicePrevErrorSig,
        rejectedSuggestionsCountOverride: 0,
      });
      voicePrevSignals = vBeh.signals;
      voicePrevErrorSig = vBeh.errorSignature;

      const vHealth = computeHealthForTurn({
        generation: 1,
        turnIndex: item.turn,
        message: transcript,
        toneLabel: item.toneLabel,
        usedFallback: false,
        behaviorSignals: vBeh.signals,
        previousSmoothedScore: voicePrevSmoothed,
        voiceScore: voiceEval.voiceScore,
        voiceLabel: voiceEval.label,
        voiceRatio: voiceEval.ratio,
        voiceReason: voiceEval.reason,
      }).snapshot;
      voicePrevSmoothed = vHealth.smoothed_score;

      // Typed-only path (identical transcript, toneLabel, and behavior signals; no voice)
      const tBeh = updateBehaviorSignalsForTurn({
        message: transcript,
        previousSignals: typedPrevSignals,
        lastErrorSignature: typedPrevErrorSig,
        rejectedSuggestionsCountOverride: 0,
      });
      typedPrevSignals = tBeh.signals;
      typedPrevErrorSig = tBeh.errorSignature;

      const tHealth = computeHealthForTurn({
        generation: 1,
        turnIndex: item.turn,
        message: transcript,
        toneLabel: item.toneLabel,
        usedFallback: false,
        behaviorSignals: tBeh.signals,
        previousSmoothedScore: typedPrevSmoothed,
      }).snapshot;
      typedPrevSmoothed = tHealth.smoothed_score;

      rows.push({
        turn: item.turn,
        id: item.id,
        whisperTranscript: transcript,
        whisperLatencyMs: stt.latencyMs,
        toneLabel: item.toneLabel,
        measuredRms: Number(rms.toFixed(4)),
        ratio: voiceEval.ratio,
        voiceLabel: voiceEval.label,
        voiceScore: voiceEval.voiceScore,
        behaviorScore: vHealth.behavior_score,
        voiceRaw: vHealth.raw_score,
        voiceSmoothed: vHealth.smoothed_score,
        voiceBand: vHealth.band,
        typedRaw: tHealth.raw_score,
        typedSmoothed: tHealth.smoothed_score,
        typedBand: tHealth.band,
        deltaSmoothed: Number(
          (vHealth.smoothed_score - tHealth.smoothed_score).toFixed(2)
        ),
        voiceReason: vHealth.reason,
      });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const output = {
    generatedAt: new Date().toISOString(),
    endpoint: ENDPOINT,
    method: "macOS `say` synthesized 16kHz PCM WAV clips (gain 1.0 vs calm baseline gain 0.45); real Whisper STT on live Worker; no audio retained.",
    baseline,
    turns: rows,
  };

  fs.mkdirSync(path.dirname(RESULTS_PATH), { recursive: true });
  fs.writeFileSync(RESULTS_PATH, JSON.stringify(output, null, 2) + "\n");
  console.log(JSON.stringify(output, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
