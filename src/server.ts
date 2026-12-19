import { routeAgentRequest } from "agents";
import {
  CooldownAgent,
  WHISPER_MODEL,
  type CooldownEnv,
} from "./agent/cooldown-agent";
import { VOICE_MAX_UPLOAD_BYTES } from "./shared/voice-signal";
import { CooldownWorkflow } from "./workflows/cooldown-workflow";

export { CooldownAgent, CooldownWorkflow };

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

async function handleTranscribe(
  request: Request,
  env: CooldownEnv
): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return Response.json(
      { error: "Expected multipart/form-data with an 'audio' file." },
      { status: 400 }
    );
  }

  const audioField = form.get("audio");
  if (!audioField || !(audioField instanceof File)) {
    return Response.json({ error: "Missing 'audio' file." }, { status: 400 });
  }

  if (audioField.size === 0) {
    return Response.json({ error: "Audio clip is empty." }, { status: 400 });
  }

  if (audioField.size > VOICE_MAX_UPLOAD_BYTES) {
    return Response.json(
      { error: "Audio clip exceeds 3 MB (30-second cap)." },
      { status: 413 }
    );
  }

  const sessionId = String(form.get("sessionId") ?? "").trim();
  if (!/^[a-zA-Z0-9_-]{2,64}$/.test(sessionId)) {
    return Response.json({ error: "Invalid sessionId." }, { status: 400 });
  }

  // Count voice transcriptions against the session's existing per-session rate limit.
  const id = env.CooldownAgent.idFromName(sessionId);
  const stub = env.CooldownAgent.get(id);
  const rl = await stub.consumeVoiceRateLimit();
  if (!rl.allowed) {
    return Response.json(
      {
        error: `Session rate limit reached (${rl.limit}/hour including voice). Retry in ${rl.retryAfterSeconds}s.`,
        retryAfterSeconds: rl.retryAfterSeconds,
      },
      { status: 429 }
    );
  }

  const t0 = Date.now();
  try {
    const buffer = await audioField.arrayBuffer();
    const base64Audio = arrayBufferToBase64(buffer);

    const result = (await env.AI.run(WHISPER_MODEL, {
      audio: base64Audio,
    })) as { text?: string };

    // Audio bytes fall out of scope here — never persisted or logged.
    const transcript = typeof result?.text === "string" ? result.text.trim() : "";

    return Response.json({
      transcript,
      model: WHISPER_MODEL,
      latencyMs: Date.now() - t0,
    });
  } catch (err) {
    return Response.json(
      {
        error:
          err instanceof Error
            ? `Whisper transcription failed: ${err.message}`
            : "Whisper transcription failed.",
      },
      { status: 502 }
    );
  }
}

export default {
  async fetch(request: Request, env: CooldownEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/meta") {
      return Response.json({
        app: "cf_ai_cooldown",
        stage: 5,
        codingModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        toneModel: "@cf/meta/llama-3.2-3b-instruct",
        whisperModel: WHISPER_MODEL,
        disclaimer: "Measures conversation signals, not emotions.",
      });
    }

    if (url.pathname === "/api/transcribe") {
      return handleTranscribe(request, env);
    }

    const agentResponse = await routeAgentRequest(request, env);
    if (agentResponse) {
      return agentResponse;
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<CooldownEnv>;
