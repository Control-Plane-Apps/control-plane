import { describe, expect, it, vi } from "vite-plus/test";

import { VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";

vi.mock("expo-file-system", () => ({
  File: class {
    arrayBuffer = async () => new TextEncoder().encode("audio").buffer;
  },
}));

import { createServerVoiceTranscriber } from "./serverVoiceTranscription";

const signal = new AbortController().signal;

describe("createServerVoiceTranscriber", () => {
  it("sends the recording as base64 with its type and returns trimmed text", async () => {
    const transcribe = vi.fn(async () => "  Open a PR for Lucive. ");
    const prepared = await createServerVoiceTranscriber(transcribe, "en-GB").prepare({ signal });

    await expect(prepared.transcribe("file:///tmp/rec.m4a", { signal })).resolves.toBe(
      "Open a PR for Lucive.",
    );
    expect(transcribe).toHaveBeenCalledWith({
      audioBase64: Buffer.from("audio").toString("base64"),
      fileName: "voice.m4a",
      mimeType: "audio/mp4",
      locale: "en-GB",
    });
  });

  it("turns a server failure into a transcription error", async () => {
    const prepared = await createServerVoiceTranscriber(async () => {
      throw new Error("The OpenAI API key on this machine was rejected.");
    }, "en-US").prepare({ signal });

    const error = await prepared.transcribe("file:///tmp/rec.m4a", { signal }).catch((e) => e);
    expect(error).toBeInstanceOf(VoiceTranscriptionError);
    expect(error.code).toBe("transcription-failed");
  });

  it("reports cancellation instead of a late result", async () => {
    const controller = new AbortController();
    const prepared = await createServerVoiceTranscriber(async () => {
      controller.abort();
      return "late";
    }, "en-US").prepare({ signal });

    const error = await prepared
      .transcribe("file:///tmp/rec.m4a", { signal: controller.signal })
      .catch((e) => e);
    expect(error.code).toBe("cancelled");
  });
});
