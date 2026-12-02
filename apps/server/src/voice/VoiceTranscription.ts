import {
  VOICE_TRANSCRIPTION_MAX_AUDIO_BYTES,
  VoiceTranscriptionServerError,
  type VoiceTranscriptionInput,
  type VoiceTranscriptionResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ServerSecretStore from "../auth/ServerSecretStore.ts";

// Fork-owned. Transcribes dictation with OpenAI's hosted speech model so the
// phone is not limited to its on-device recognizer. The key comes from the
// server's environment or its secret store; with neither, the descriptor does
// not advertise `voiceTranscription` and clients stay on-device.

export const VOICE_TRANSCRIPTION_MODEL = "gpt-transcribe";
const TRANSCRIPTIONS_URL = "https://api.openai.com/v1/audio/transcriptions";
const REQUEST_TIMEOUT_MS = 90_000;

/** `<secretsDir>/openai-api-key.bin`, raw UTF-8. Read when OPENAI_API_KEY is unset. */
export const OPENAI_API_KEY_SECRET = "openai-api-key";

/** Literal terms Nick dictates that a general model mishears. Hints, not required output. */
export const VOICE_TRANSCRIPTION_KEYWORDS = [
  "Hometrace",
  "Control Plane",
  "coordinator",
  "Preview",
  "OTA",
  "Lucive",
  "PR",
  "Sentry",
  "Vercel",
] as const;

const VOICE_TRANSCRIPTION_PROMPT =
  "A software founder dictating a message to a coding agent in Control Plane. " +
  "Expect product and tool names such as Hometrace, Control Plane, Lucive, Sentry and Vercel, " +
  "and terms like coordinator, Preview, OTA, PR, and pull request.";

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export const readOpenAiApiKey = (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<string | null> => {
  const fromEnv = env.OPENAI_API_KEY?.trim();
  if (fromEnv) return Effect.succeed(fromEnv);
  return secrets.get(OPENAI_API_KEY_SECRET).pipe(
    Effect.map((bytes) =>
      Option.isSome(bytes) ? new TextDecoder().decode(bytes.value).trim() || null : null,
    ),
    Effect.orElseSucceed(() => null),
  );
};

/** `en-US` -> `en`. The model takes ISO 639-1 codes. */
export function languageHint(locale: string | undefined): string | null {
  const language = locale?.split(/[-_]/)[0]?.toLowerCase();
  return language && /^[a-z]{2}$/.test(language) ? language : null;
}

export function buildTranscriptionForm(
  input: VoiceTranscriptionInput,
  audio: Uint8Array,
): FormData {
  const form = new FormData();
  form.append("file", new Blob([audio], { type: input.mimeType }), input.fileName);
  form.append("model", VOICE_TRANSCRIPTION_MODEL);
  form.append("response_format", "json");
  form.append("prompt", VOICE_TRANSCRIPTION_PROMPT);
  for (const keyword of VOICE_TRANSCRIPTION_KEYWORDS) form.append("keywords[]", keyword);
  const language = languageHint(input.locale);
  if (language) form.append("languages[]", language);
  return form;
}

const fail = (reason: VoiceTranscriptionServerError["reason"], detail: string) =>
  new VoiceTranscriptionServerError({ reason, detail });

export const transcribeVoice = Effect.fn("VoiceTranscription.transcribe")(function* (
  input: VoiceTranscriptionInput,
  deps: {
    readonly secrets: ServerSecretStore.ServerSecretStore["Service"];
    readonly fetch?: Fetch;
    readonly env?: NodeJS.ProcessEnv;
  },
) {
  const apiKey = yield* readOpenAiApiKey(deps.secrets, deps.env);
  if (!apiKey) {
    return yield* fail(
      "not-configured",
      "Voice transcription needs an OpenAI API key on this machine.",
    );
  }

  const audio = Buffer.from(input.audioBase64, "base64");
  if (audio.byteLength === 0 || audio.byteLength > VOICE_TRANSCRIPTION_MAX_AUDIO_BYTES) {
    return yield* fail("invalid-audio", "The recording was empty or too long to transcribe.");
  }

  const doFetch = deps.fetch ?? fetch;
  const response = yield* Effect.tryPromise({
    try: (signal) =>
      doFetch(TRANSCRIPTIONS_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: buildTranscriptionForm(input, audio),
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      }),
    catch: () => fail("failed", "Couldn't reach the transcription service."),
  });

  if (!response.ok) {
    const body = yield* Effect.promise(() => response.text().catch(() => ""));
    yield* Effect.logWarning("voice transcription refused", {
      status: response.status,
      body: body.slice(0, 500),
    });
    return yield* fail(
      "failed",
      response.status === 401
        ? "The OpenAI API key on this machine was rejected."
        : `Transcription failed (HTTP ${response.status}).`,
    );
  }

  const json = yield* Effect.tryPromise({
    try: () => response.json() as Promise<unknown>,
    catch: () => fail("failed", "The transcription service returned an unreadable reply."),
  });
  const text =
    typeof json === "object" && json !== null && "text" in json && typeof json.text === "string"
      ? json.text.trim()
      : null;
  if (text === null) {
    return yield* fail("failed", "The transcription service returned no text.");
  }
  return { text, model: VOICE_TRANSCRIPTION_MODEL } satisfies VoiceTranscriptionResult;
});
