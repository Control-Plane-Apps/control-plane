import { BROWSER_STREAM_CLOSE, ownerToServer, serverToOwner } from "@cp/shared/browserStream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createOwnerConnection,
  type OwnerEndpoint,
  type OwnerSocketEvents,
} from "./OwnerConnection.ts";

const welcome = serverToOwner.encode({
  type: "welcome",
  version: 1,
  features: [],
  machine: "Sample desktop",
});

const setup = () => {
  const sockets: Array<{
    readonly endpoint: OwnerEndpoint;
    readonly events: OwnerSocketEvents;
    readonly send: ReturnType<typeof vi.fn>;
    readonly close: ReturnType<typeof vi.fn>;
  }> = [];
  const owner = { message: vi.fn(), piece: vi.fn(), disconnected: vi.fn() };
  const connected = vi.fn();
  let token = "made-up-token-1";
  const endpoint = vi.fn(async (): Promise<OwnerEndpoint | null> => ({
    environmentId: "environment-1",
    httpBaseUrl: "http://127.0.0.1:1",
    token,
  }));
  const recheck = vi.fn(async (_token: string) => {});
  const connection = createOwnerConnection({
    endpoint,
    recheck,
    open: (at, events) => {
      const socket = { endpoint: at, events, send: vi.fn(), close: vi.fn() };
      sockets.push(socket);
      return socket;
    },
    owner,
    appVersion: "0.0.0-test",
    platform: "macos",
    connected,
  });
  const latest = () => sockets.at(-1)!;
  const start = async () => {
    connection.start();
    await vi.advanceTimersByTimeAsync(0);
    latest().events.opened();
    latest().events.received(welcome);
  };
  return {
    connection,
    sockets,
    owner,
    connected,
    endpoint,
    recheck,
    latest,
    start,
    renew: () => (token = "made-up-token-2"),
  };
};
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const code = (reason: keyof typeof BROWSER_STREAM_CLOSE) => BROWSER_STREAM_CLOSE[reason].code;

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("the connection to this machine's server", () => {
  it("says hello, then passes messages both ways", async () => {
    const { connection, start, latest, owner, connected } = setup();
    connection.send("too early");
    await start();
    expect(ownerToServer.decode(latest().send.mock.calls[0]![0])).toMatchObject({ type: "hello" });
    expect(connected).toHaveBeenCalledWith("environment-1");
    latest().events.received(serverToOwner.encode({ type: "ping", n: 4 }));
    expect(owner.message).toHaveBeenCalledWith({ type: "ping", n: 4 });
    connection.send("made-up");
    expect(latest().send.mock.calls.slice(1)).toEqual([["made-up"]]);
  });

  it("comes back with growing pauses and starts short again after a steady time", async () => {
    const { start, sockets, latest, owner } = setup();
    await start();
    const pauses: number[] = [];
    for (let round = 0; round < 7; round += 1) {
      const count = sockets.length;
      latest().events.closed(1006);
      let waited = 0;
      while (sockets.length === count) {
        await wait(500);
        waited += 500;
      }
      pauses.push(waited);
    }
    expect(pauses).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    expect(owner.disconnected).toHaveBeenCalledTimes(1);

    latest().events.opened();
    latest().events.received(welcome);
    await wait(31_000);
    latest().events.closed(code("server-stopping"));
    const count = sockets.length;
    await wait(1_000);
    expect(sockets).toHaveLength(count + 1);
  });

  it("tries again while the server is not there yet, and rarely when it cannot share", async () => {
    const { connection, endpoint, sockets } = setup();
    endpoint.mockRejectedValueOnce(new Error("not started"));
    endpoint.mockResolvedValueOnce(null);
    connection.start();
    await wait(1_000);
    expect(endpoint).toHaveBeenCalledTimes(2);
    await wait(59_000);
    expect(endpoint).toHaveBeenCalledTimes(2);
    await wait(1_000);
    expect(sockets).toHaveLength(1);
  });

  it("does not fight for the place, and takes it back when this app is used", async () => {
    const { connection, start, sockets, latest } = setup();
    await start();
    latest().events.closed(code("owner-replaced"));
    await wait(3_600_000);
    expect(sockets).toHaveLength(1);
    connection.used();
    await wait(0);
    expect(sockets).toHaveLength(2);
    connection.used();
    await wait(0);
    expect(sockets).toHaveLength(2);
  });

  it.each(["revoked", "not-allowed"] as const)(
    "never repeats a session that was %s",
    async (why) => {
      const { start, sockets, latest, renew } = setup();
      await start();
      latest().events.closed(code(why));
      await wait(300_000);
      expect(sockets).toHaveLength(1);
      renew();
      await wait(2_000);
      expect(sockets.map(({ endpoint }) => endpoint.token)).toEqual([
        "made-up-token-1",
        "made-up-token-2",
      ]);
    },
  );

  it("asks about a session that was refused at once, and goes on with the new one", async () => {
    const { start, sockets, latest, renew, recheck, connection } = setup();
    await start();
    recheck.mockImplementationOnce(async () => void renew());
    latest().events.closed(code("revoked"));
    await wait(1_000);
    expect(recheck.mock.calls).toEqual([["made-up-token-1"]]);
    expect(latest().endpoint.token).toBe("made-up-token-2");
    // Turned away before the first message: no reason is given for that.
    latest().events.closed(1006);
    await wait(2_000);
    expect(recheck.mock.calls).toEqual([["made-up-token-1"], ["made-up-token-2"]]);
    expect(sockets).toHaveLength(3);
    connection.stop();
  });

  it("asks rarely while there is no new session", async () => {
    const { start, sockets, latest, recheck, connection } = setup();
    await start();
    latest().events.closed(code("revoked"));
    await wait(1_000);
    expect(recheck).toHaveBeenCalledTimes(1);
    await wait(59_000);
    expect(recheck).toHaveBeenCalledTimes(1);
    await wait(1_000);
    expect(recheck).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(1);
    connection.stop();
  });

  it("gives up a silent connection and ignores what still comes from it", async () => {
    const { start, sockets, latest, owner } = setup();
    await start();
    const old = latest();
    await wait(45_000);
    expect(old.close).toHaveBeenCalledWith(code("silent"), "silent");
    expect(owner.disconnected).toHaveBeenCalledTimes(1);
    await wait(1_000);
    expect(sockets).toHaveLength(2);
    old.events.received(serverToOwner.encode({ type: "ping", n: 1 }));
    old.events.closed(1006);
    expect(owner.message).not.toHaveBeenCalled();
    await wait(10_000);
    expect(sockets).toHaveLength(2);
  });

  it("closes on anything that breaks the format or comes before the welcome", async () => {
    const broken = setup();
    await broken.start();
    broken.latest().events.received('{"type":"made-up"}');
    expect(broken.latest().close).toHaveBeenCalledWith(code("protocol-error"), "protocol-error");

    const early = setup();
    early.connection.start();
    await wait(0);
    early
      .latest()
      .events.received(serverToOwner.encode({ type: "viewer-left", threadId: "t", viewerId: "v" }));
    expect(early.latest().close).toHaveBeenCalled();
    expect(early.owner.message).not.toHaveBeenCalled();
  });

  it("stops for good, also in the middle of connecting", async () => {
    const { connection, start, sockets, latest, owner } = setup();
    await start();
    connection.stop();
    expect(latest().close).toHaveBeenCalledWith(1000, "");
    expect(owner.disconnected).toHaveBeenCalledTimes(1);
    await wait(120_000);
    expect(sockets).toHaveLength(1);

    const starting = setup();
    starting.connection.start();
    starting.connection.stop();
    await wait(120_000);
    expect(starting.sockets).toHaveLength(0);
  });
});
