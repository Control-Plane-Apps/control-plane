import * as Schema from "effect/Schema";

// Fork-owned. Server-side voice transcription: a client records audio and the
// environment's server transcribes it with a hosted speech model, so dictation
// quality does not depend on the phone's on-device recognizer.

/** Recordings are capped at five minutes client-side; this bounds the base64 payload. */
export const VOICE_TRANSCRIPTION_MAX_AUDIO_BYTES = 24 * 1024 * 1024;

export const VoiceTranscriptionInput = Schema.Struct({
  /** Base64 of the recorded file. */
  audioBase64: Schema.String.check(
    Schema.isMaxLength(Math.ceil(VOICE_TRANSCRIPTION_MAX_AUDIO_BYTES / 3) * 4),
  ),
  /** File name with an extension the model accepts, e.g. `voice.m4a`. */
  fileName: Schema.String.check(Schema.isMaxLength(200)),
  mimeType: Schema.String.check(Schema.isMaxLength(100)),
  /** BCP 47 device locale; the language part becomes a hint. */
  locale: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
});
export type VoiceTranscriptionInput = typeof VoiceTranscriptionInput.Type;

export const VoiceTranscriptionResult = Schema.Struct({
  text: Schema.String,
  model: Schema.String,
});
export type VoiceTranscriptionResult = typeof VoiceTranscriptionResult.Type;

export class VoiceTranscriptionServerError extends Schema.TaggedError<VoiceTranscriptionServerError>()(
  "VoiceTranscriptionServerError",
  {
    reason: Schema.Literals(["not-configured", "invalid-audio", "failed"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}
