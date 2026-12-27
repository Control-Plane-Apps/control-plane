import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

const { readSharingEnvironment } = await import("./SharedBrowserOwner.ts");

const answer = (body: unknown, status = 200) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("whether this machine's server shares its browser", () => {
  it("takes the environment only from a server that says so", async () => {
    const read = (capabilities: object) =>
      readSharingEnvironment(
        "http://127.0.0.1:1",
        answer({ environmentId: "environment-1", capabilities }),
      );
    expect(await read({ sharedBrowser: true })).toBe("environment-1");
    expect(await read({ sharedBrowser: "true" })).toBeNull();
    expect(await read({})).toBeNull();
  });

  it("fails while the server is not ready, so the caller tries again soon", async () => {
    await expect(readSharingEnvironment("http://127.0.0.1:1", answer({}, 503))).rejects.toThrow();
  });
});
