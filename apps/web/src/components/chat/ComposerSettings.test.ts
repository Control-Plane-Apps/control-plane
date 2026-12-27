import { describe, expect, it } from "vite-plus/test";

import { toSentenceCaseLabel } from "./ComposerSettings";

describe("toSentenceCaseLabel", () => {
  it("lowercases title cased words after the first", () => {
    expect(toSentenceCaseLabel("Context Window")).toBe("Context window");
    expect(toSentenceCaseLabel("Fast Mode")).toBe("Fast mode");
  });

  it("keeps acronyms and single words", () => {
    expect(toSentenceCaseLabel("API Key")).toBe("API key");
    expect(toSentenceCaseLabel("Service GPU")).toBe("Service GPU");
    expect(toSentenceCaseLabel("Effort")).toBe("Effort");
  });
});
