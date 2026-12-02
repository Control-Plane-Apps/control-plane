import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  OPENAI_API_KEY_SECRET,
  VOICE_TRANSCRIPTION_MODEL,
  languageHint,
  readOpenAiApiKey,
  transcribeVoice,
} from "./VoiceTranscription.ts";

const secretsWith = (values: Record<string, string>) =>
  ServerSecretStore.ServerSecretStore.of({
    get: (name) =>
      Effect.succeed(
        name in values ? Option.some(new TextEncoder().encode(values[name])) : Option.none(),
      ),
    set: () => Effect.die("unused"),
    create: () => Effect.die("unused"),
    getOrCreateRandom: () => Effect.die("unused"),
    remove: () => Effect.die("unused"),
  });

const input = {
  audioBase64: Buffer.from("fake-audio").toString("base64"),
  fileName: "voice.m4a",
  mimeType: "audio/mp4",
  locale: "en-US",
};

it.effect("prefers OPENAI_API_KEY and falls back to the secret store", () =>
  Effect.gen(function* () {
    const secrets = secretsWith({ [OPENAI_API_KEY_SECRET]: " sk-secret\n" });
    assert.strictEqual(yield* readOpenAiApiKey(secrets, { OPENAI_API_KEY: "sk-env" }), "sk-env");
    assert.strictEqual(yield* readOpenAiApiKey(secrets, {}), "sk-secret");
    assert.strictEqual(yield* readOpenAiApiKey(secretsWith({}), {}), null);
  }),
);

it("reduces a locale to the model's language code", () => {
  assert.strictEqual(languageHint("en-US"), "en");
  assert.strictEqual(languageHint("sv_SE"), "sv");
  assert.strictEqual(languageHint(undefined), null);
  assert.strictEqual(languageHint("yue-Hant-HK"), null);
});

it.effect("sends the model, vocabulary and language, and returns trimmed text", () =>
  Effect.gen(function* () {
    let sent: FormData | null = null;
    let auth: string | null = null;
    const result = yield* transcribeVoice(input, {
      secrets: secretsWith({}),
      env: { OPENAI_API_KEY: "sk-test" },
      fetch: async (_url, init) => {
        sent = init.body as FormData;
        auth = new Headers(init.headers).get("authorization");
        return Response.json({ text: "  Ship the Hometrace OTA.  " });
      },
    });
    assert.deepEqual(result, { text: "Ship the Hometrace OTA.", model: VOICE_TRANSCRIPTION_MODEL });
    assert.strictEqual(auth, "Bearer sk-test");
    const form = sent as unknown as FormData;
    assert.strictEqual(form.get("model"), "gpt-transcribe");
    assert.include(form.getAll("keywords[]"), "Hometrace");
    assert.include(form.getAll("keywords[]"), "Control Plane");
    assert.deepEqual(form.getAll("languages[]"), ["en"]);
    assert.strictEqual((form.get("file") as File).name, "voice.m4a");
  }),
);

it.effect("refuses without a key and reports a rejected key", () =>
  Effect.gen(function* () {
    const missing = yield* transcribeVoice(input, { secrets: secretsWith({}), env: {} }).pipe(
      Effect.flip,
    );
    assert.strictEqual(missing.reason, "not-configured");

    const rejected = yield* transcribeVoice(input, {
      secrets: secretsWith({}),
      env: { OPENAI_API_KEY: "sk-bad" },
      fetch: async () => new Response("{}", { status: 401 }),
    }).pipe(Effect.flip);
    assert.strictEqual(rejected.reason, "failed");
    assert.include(rejected.detail, "rejected");
  }),
);
