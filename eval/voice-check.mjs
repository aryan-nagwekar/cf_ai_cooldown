import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createEmptyVoiceBaseline,
  evaluateVoiceSignal,
  updateVoiceBaseline,
} from "../src/shared/voice-signal.ts";
import { computeHealthForTurn } from "../src/shared/health-scoring.ts";
import { createEmptyBehaviorSignals } from "../src/shared/types.ts";

const ENDPOINT =
  process.env.COOLDOWN_TRANSCRIBE_URL ||
  "https://cf-ai-cooldown.aryan-nagwekar22.workers.dev/api/transcribe";
const SESSION_ID = "voice-eval-check";
const RESULTS_PATH =
  process.env.RESULTS_OUT ||
  path.resolve(process.cwd(), "eval/results/voice-check-results.json");

const CLIPS = [
  {
    id: "calm-baseline",
    role: "calibration",
    gain: 0.45,
    assumedToneLabel: "neutral",
    spokenText:
      "Hello, let us inspect the auth refresh function to see why it returns undefined.",
  },
  {
    id: "loud-angry",
    role: "test",
    gain: 1.0,
    assumedToneLabel: "frustrated",
    spokenText: "This test is still broken and failing again.",
  },
  {
    id: "loud-happy",
    role: "test",
    gain: 1.0,
    assumedToneLabel: "neutral",
    spokenText: "Yes it works! All tests passed!",
  },
  {
    id: "quiet-swearing",
    role: "test",
    gain: 0.3,
    assumedToneLabel: "hostile",
    spokenText: "This fucking test is still broken.",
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

  const t0 = Date.now();
  const res = await fetch(ENDPOINT, { method: "POST", body: form });
  const wallMs = Date.now() - t0;
  const json = await res.json();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${JSON.stringify(json)}`);
  }
  return { ...json, wallMs };
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cooldown-voice-check-"));
  const results = [];
  let baseline = createEmptyVoiceBaseline();

  try {
    for (const clip of CLIPS) {
      const wavPath = path.join(tmpDir, `${clip.id}.wav`);
      execFileSync("say", [
        "-o",
        wavPath,
        "--file-format=WAVE",
        "--data-format=LEI16@16000",
        clip.spokenText,
      ]);
      const rms = scaleWavAndMeasureRms(wavPath, clip.gain);
      const stt = await transcribeClip(wavPath);

      let voiceEval;
      let health;
      if (clip.role === "calibration") {
        baseline = updateVoiceBaseline(baseline, rms, true);
        voiceEval = {
          hasBaseline: true,
          rms: Number(rms.toFixed(4)),
          baselineRms: baseline.baselineRms,
          ratio: 1,
          louderThanUsual: false,
          sentiment: "neutral",
          matchedPhrase: null,
          voiceScore: 0,
          label: "calibrated",
          reason: null,
        };
        health = computeHealthForTurn({
          generation: 1,
          turnIndex: 1,
          message: stt.transcript,
          toneLabel: clip.assumedToneLabel,
          usedFallback: false,
          behaviorSignals: createEmptyBehaviorSignals(),
          previousSmoothedScore: 0,
        }).snapshot;
      } else {
        voiceEval = evaluateVoiceSignal(rms, stt.transcript, baseline);
        health = computeHealthForTurn({
          generation: 1,
          turnIndex: results.length + 1,
          message: stt.transcript,
          toneLabel: clip.assumedToneLabel,
          usedFallback: false,
          behaviorSignals: createEmptyBehaviorSignals(),
          previousSmoothedScore: 0,
          voiceScore: voiceEval.voiceScore,
          voiceLabel: voiceEval.label,
          voiceRatio: voiceEval.ratio,
          voiceReason: voiceEval.reason,
        }).snapshot;
      }

      results.push({
        id: clip.id,
        role: clip.role,
        gain: clip.gain,
        spokenText: clip.spokenText,
        whisperTranscript: stt.transcript,
        whisperModel: stt.model,
        whisperLatencyMs: stt.latencyMs,
        wallLatencyMs: stt.wallMs,
        measuredRms: Number(rms.toFixed(4)),
        baselineRms: baseline.baselineRms,
        ratio: voiceEval.ratio,
        sentiment: voiceEval.sentiment,
        matchedPhrase: voiceEval.matchedPhrase,
        voiceLabel: voiceEval.label,
        voiceScore: voiceEval.voiceScore,
        voiceReason: voiceEval.reason,
        assumedToneLabel: clip.assumedToneLabel,
        resultingRawScore: health.raw_score,
        resultingSmoothedScore: health.smoothed_score,
        resultingBand: health.band,
        resultingReason: health.reason,
      });

      fs.unlinkSync(wavPath);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const output = {
    generatedAt: new Date().toISOString(),
    endpoint: ENDPOINT,
    method: "macOS `say` synthesized 16kHz PCM WAV clips with amplitude scaling (no audio retained)",
    caveat:
      "Synthesized clips test real Workers AI Whisper STT + RMS-vs-baseline math + meter integration; they do not reflect natural human shouting/prosody.",
    baseline,
    results,
  };

  fs.mkdirSync(path.dirname(RESULTS_PATH), { recursive: true });
  fs.writeFileSync(RESULTS_PATH, JSON.stringify(output, null, 2) + "\n");
  console.log(JSON.stringify(output, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
