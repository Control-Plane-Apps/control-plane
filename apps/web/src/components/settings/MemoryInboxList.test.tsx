import type { MemoryProposalView } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { MemoryInboxPointer } from "../assistant/AssistantOverview";
import { MemoryInboxList, memoryScopeLabel } from "./MemoryInboxList";

const proposal = (overrides: Partial<MemoryProposalView> = {}): MemoryProposalView => ({
  id: "g-preferen-261211-603055",
  type: "preference",
  scope: "global",
  title: "No em dashes anywhere",
  body: "Never use em dashes.",
  proposedOn: "2026-12-11",
  proposedBy: "Assistant (claude-opus-5-5)",
  ...overrides,
});

describe("MemoryInboxList", () => {
  it("lists each proposal with Keep and Drop", () => {
    const html = renderToStaticMarkup(
      <MemoryInboxList
        proposals={[
          proposal(),
          proposal({ id: "b", title: "Plain rows", scope: "projects/control-plane/design" }),
        ]}
        busyId={null}
        onKeep={vi.fn()}
        onDrop={vi.fn()}
      />,
    );
    expect(html.match(/data-testid="memory-inbox-row"/g)).toHaveLength(2);
    expect(html).toContain("No em dashes anywhere");
    expect(html).toContain(
      "Everywhere · preference · proposed by Assistant (claude-opus-5-5) · 2026-12-11",
    );
    expect(html).toContain("control-plane, design");
    expect(html).toContain('aria-label="Keep Plain rows"');
    expect(html).toContain('aria-label="Drop Plain rows"');
    expect(html).not.toContain('disabled=""');
  });

  it("marks a duplicate of a current memory and does not offer Keep for it", () => {
    const html = renderToStaticMarkup(
      <MemoryInboxList
        proposals={[proposal({ duplicateOf: "g-preferen-261211-2701a7" })]}
        busyId={null}
        onKeep={vi.fn()}
        onDrop={vi.fn()}
      />,
    );
    expect(html).toContain("Already saved");
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    const keep = buttons.find((b) => b.includes('aria-label="Keep No em dashes anywhere"'));
    const drop = buttons.find((b) => b.includes('aria-label="Drop No em dashes anywhere"'));
    expect(keep).toContain('disabled=""');
    expect(drop).not.toContain('disabled=""');
  });

  it("disables every button while a decision is saving", () => {
    const html = renderToStaticMarkup(
      <MemoryInboxList
        proposals={[proposal(), proposal({ id: "b", title: "Other" })]}
        busyId="b"
        onKeep={vi.fn()}
        onDrop={vi.fn()}
      />,
    );
    expect(html.match(/disabled=""/g)).toHaveLength(4);
    expect(html).toContain("Saving…");
  });

  it("says when nothing is waiting", () => {
    const html = renderToStaticMarkup(
      <MemoryInboxList proposals={[]} busyId={null} onKeep={vi.fn()} onDrop={vi.fn()} />,
    );
    expect(html).toContain("Nothing waiting");
  });

  it("labels scopes in plain words", () => {
    expect(memoryScopeLabel("global")).toBe("Everywhere");
    expect(memoryScopeLabel("global/email")).toBe("Everywhere, email");
    expect(memoryScopeLabel("projects/hometrace")).toBe("hometrace");
  });
});

describe("MemoryInboxPointer", () => {
  it("shows the count and hides at zero", () => {
    expect(renderToStaticMarkup(<MemoryInboxPointer count={0} onOpen={vi.fn()} />)).toBe("");
    const one = renderToStaticMarkup(<MemoryInboxPointer count={1} onOpen={vi.fn()} />);
    expect(one).toContain("memory waiting");
    const many = renderToStaticMarkup(<MemoryInboxPointer count={39} onOpen={vi.fn()} />);
    expect(many).toContain(">39</span>memories waiting");
  });
});
