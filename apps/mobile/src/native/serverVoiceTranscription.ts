import type { VoiceTranscriptionInput } from "@t3tools/contracts";
import * as Encoding from "effect/Encoding";
import { File } from "expo-file-system";

import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";

// Fork-owned. Dictation through a connected environment's server, which runs
// a hosted speech model. Preferred over the on-device recognizer whenever an
// environment advertises the `voiceTranscription` capability.

/** Sends the payload to the environment; rejects with a user-readable Error. */
export type ServerVoiceTranscribe = (input: VoiceTranscriptionInput) => Promise<string>;

function fileNameFor(uri: string): { fileName: string; mimeType: string } {
  const extension = /\.([a-z0-9]+)$/i.exec(uri)?.[1]?.toLowerCase() ?? "m4a";
  const mimeType =
    extension === "wav"
      ? "audio/wav"
      : extension === "caf"
        ? "audio/x-caf"
        : extension === "3gp"
          ? "audio/3gpp"
          : "audio/mp4";
  return { fileName: `voice.${extension}`, mimeType };
}

export function createServerVoiceTranscriber(
  transcribe: ServerVoiceTranscribe,
  locale: string = Intl.DateTimeFormat().resolvedOptions().locale,
): VoiceTranscriber {
  return {
    prepare: async ({ signal }) => {
      throwIfVoiceTranscriptionAborted(signal);
      return {
        locale,
        transcribe: async (uri, options) => {
          try {
            throwIfVoiceTranscriptionAborted(options.signal);
            const audio = new Uint8Array(await new File(uri).arrayBuffer());
            throwIfVoiceTranscriptionAborted(options.signal);
            const text = await transcribe({
              audioBase64: Encoding.encodeBase64(audio),
              ...fileNameFor(uri),
              locale,
            });
            throwIfVoiceTranscriptionAborted(options.signal);
            return text.trim();
          } catch (error) {
            throwIfVoiceTranscriptionAborted(options.signal);
            if (error instanceof VoiceTranscriptionError) throw error;
            throw new VoiceTranscriptionError(
              "transcription-failed",
              error instanceof Error && error.message.trim().length > 0
                ? error.message
                : "Voice transcription failed.",
              { cause: error },
            );
          }
        },
      };
    },
  };
}
