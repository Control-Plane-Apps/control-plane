// @effect-diagnostics globalDate:off - the engine under test takes a plain clock.
import type { Task, TaskIntent, TaskSyncSubscription } from "@cp/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  TaskSyncCloudError,
  type ChangesPage,
  type PushBatch,
  type TaskSyncCloudClient,
  type WireMembershipFull,
  type WirePeriodFull,
  type WireTaskWithSeq,
} from "./cloudClient.ts";
import {
  emptyTaskSyncState,
  TaskSyncEngine,
  type TaskSyncApply,
  type TaskSyncPersistedState,
} from "./engine.ts";

const T0 = "2026-11-13T12:00:00.000Z";

/** An in-memory cloud with the real store's rules: LWW by updatedAt, a seq feed. */
class FakeCloud implements TaskSyncCloudClient {
  seq = 0;
  tasks = new Map<string, WireTaskWithSeq & { seq: number }>();
  periods = new Map<string, WirePeriodFull & { seq: number }>();
  memberships = new Map<string, WireMembershipFull & { seq: number }>();
  active = true;
  available = true;
  availabilityChecks = 0;
  changeCalls = 0;
  pushes: PushBatch[] = [];
  /** What `/changes` reports as the account's week start; undefined sends none. */
  weekStartsOn: number | undefined = 1;
  /** Runs while a push is in flight, before the cloud answers. */
  duringPush: (() => Promise<void>) | null = null;

  availability = async () => {
    this.availabilityChecks += 1;
    return this.available;
  };

  seedPeriod(
    id: string,
    horizon: "week" | "month" | "year",
    startsOn: string,
    endsOn: string,
    extra = {},
  ) {
    this.seq += 1;
    this.periods.set(id, {
      id,
      horizon,
      anchorDate: startsOn,
      startsOn,
      endsOn,
      title: null,
      focus: null,
      state: "open",
      revision: 1,
      createdAt: T0,
      updatedAt: T0,
      deletedAt: null,
      ...extra,
      seq: this.seq,
    });
  }

  seedCommitment(id: string, periodId: string, taskId: string, sortOrder = 0) {
    this.seq += 1;
    this.memberships.set(id, {
      id,
      periodId,
      taskId,
      role: "commitment",
      sortOrder,
      revision: 1,
      createdAt: T0,
      updatedAt: T0,
      deletedAt: null,
      seq: this.seq,
    });
  }

  seedTask(task: Partial<WireTaskWithSeq> & { id: string }) {
    this.seq += 1;
    this.tasks.set(task.id, {
      title: task.id,
      notes: null,
      status: "todo",
      scheduledDate: null,
      reminderTime: null,
      backlogHorizon: null,
      completedAt: null,
      sortOrder: 0,
      isTemplate: false,
      templateId: null,
      recurrence: null,
      createdAt: T0,
      updatedAt: T0,
      deletedAt: null,
      ...task,
      seq: this.seq,
    });
  }

  requestCode = async () => undefined;
  verify = async ({ email }: { email: string }) => ({ token: "device-token", email });
  revoke = async () => undefined;
  subscription = async (): Promise<TaskSyncSubscription> => ({
    status: this.active ? "active" : "inactive",
  });
  checkout = async () => "https://checkout.example/session";
  portal = async () => "https://portal.example/session";

  changes = async (_token: string, since: number): Promise<ChangesPage> => {
    this.changeCalls += 1;
    if (!this.active) throw new TaskSyncCloudError("inactive", 402);
    const after = <T extends { seq: number }>(rows: Iterable<T>) =>
      [...rows].filter((row) => row.seq > since);
    return {
      tasks: after(this.tasks.values()),
      periods: after(this.periods.values()),
      memberships: after(this.memberships.values()),
      nextSince: this.seq,
      hasMore: false,
      ...(this.weekStartsOn === undefined ? {} : { settings: { weekStartsOn: this.weekStartsOn } }),
    };
  };

  push = async (_token: string, batch: PushBatch) => {
    if (batch.tasks.length + batch.periods.length + batch.memberships.length > 500) {
      throw new TaskSyncCloudError("server", 400);
    }
    if (!this.active) throw new TaskSyncCloudError("inactive", 402);
    if (this.duringPush !== null) await this.duringPush();
    this.pushes.push(batch);
    const remaps: Array<{ from: string; to: string }> = [];
    for (const raw of batch.periods) {
      const period = raw as unknown as WirePeriodFull;
      const twin = [...this.periods.values()].find(
        (p) => p.horizon === period.horizon && p.startsOn === period.startsOn && p.id !== period.id,
      );
      if (twin !== undefined) {
        remaps.push({ from: period.id, to: twin.id });
        continue;
      }
      this.seq += 1;
      this.periods.set(period.id, { ...period, seq: this.seq });
    }
    for (const raw of batch.tasks) {
      const task = raw as unknown as WireTaskWithSeq;
      const stored = this.tasks.get(task.id);
      if (stored !== undefined && stored.updatedAt >= task.updatedAt) continue;
      this.seq += 1;
      this.tasks.set(task.id, { ...task, seq: this.seq });
    }
    for (const raw of batch.memberships) {
      const membership = raw as unknown as WireMembershipFull;
      const periodId =
        remaps.find((r) => r.from === membership.periodId)?.to ?? membership.periodId;
      this.seq += 1;
      this.memberships.set(membership.id, { ...membership, periodId, seq: this.seq });
    }
    return { remaps: { periods: remaps } };
  };
}

function setup(
  cloud: FakeCloud | null,
  localTasks: Task[] = [],
  localIntents: TaskIntent[] = [],
  weekStarts: number[] = [],
) {
  let state = emptyTaskSyncState();
  let token: string | null = null;
  let clock = Date.parse(T0);
  let ids = 0;
  const applied: TaskSyncApply[] = [];
  const notified = { count: 0 };
  const local = { tasks: localTasks, intents: localIntents };
  const engine = new TaskSyncEngine({
    client: cloud,
    loadState: async () => state,
    saveState: async (next) => {
      state = next;
    },
    getToken: async () => token,
    setToken: async (next) => {
      token = next;
    },
    apply: async (changes) => {
      applied.push(changes);
      // Like task.sync.apply: pulled records replace theirs, local-only tasks stay.
      const pulled = new Set(changes.tasks.map((t) => t.id as string));
      const removed = new Set(changes.removedTaskIds);
      local.tasks = [
        ...changes.tasks,
        ...local.tasks.filter((t) => !pulled.has(t.id) && !removed.has(t.id)),
      ];
    },
    readLocal: async () => local,
    onApplied: () => {
      notified.count += 1;
    },
    onWeekStart: (day) => weekStarts.push(day),
    deviceName: "Test Mac",
    now: () => new Date((clock += 1000)),
    newId: () => `gen-${(ids += 1)}`,
  });
  return { engine, applied, local, notified, state: () => state };
}

const localTask = (id: string, extra: Partial<Task> = {}): Task =>
  ({
    id,
    title: id,
    status: "todo",
    home: { kind: "date", date: "2026-11-13" },
    createdAt: T0,
    updatedAt: T0,
    ...extra,
  }) as Task;

describe("TaskSyncEngine", () => {
  it("signs in, pulls the account's tasks, and uploads tasks that only existed here", async () => {
    const cloud = new FakeCloud();
    cloud.seedTask({
      id: "remote-1",
      title: "Renew Apple developer account",
      scheduledDate: "2026-11-12",
    });
    const { engine, applied } = setup(cloud, [localTask("local-1", { title: "Call county" })]);

    const status = await engine.verify("Nick@Example.com", "123 456");
    expect(status.state).toBe("synced");
    expect(status.account?.email).toBe("nick@example.com");
    expect(applied[0]!.tasks.map((t) => t.title)).toEqual(["Renew Apple developer account"]);
    expect(cloud.tasks.get("local-1")?.title).toBe("Call county");
    expect(cloud.tasks.get("local-1")?.scheduledDate).toBe("2026-11-13");
  });

  it("orders a newly persisted task after an older one before the UI publishes it", async () => {
    const cloud = new FakeCloud();
    cloud.seedTask({ id: "earlier", title: "Earlier task", sortOrder: 19 });
    const { engine } = setup(cloud);
    await engine.verify("fixture@example.invalid", "123456");
    const added = localTask("next", { createdAt: "2026-12-02T12:00:00.000Z" });
    expect(await engine.onLocalTask(added.id, added)).toBe(true);
    await engine.sync();
    expect(cloud.tasks.get("next")?.sortOrder).toBe(20);
  });

  it("queues local edits only after the first merge, and pushes them on the next sync", async () => {
    const cloud = new FakeCloud();
    cloud.seedTask({ id: "t1", title: "Draft list", scheduledDate: "2026-11-13" });
    const { engine, local } = setup(cloud);
    await engine.verify("n@example.com", "123456");

    const completed = { ...local.tasks[0]!, status: "completed" as const, completedAt: T0 };
    local.tasks = [completed];
    await engine.onLocalTask("t1", completed);
    expect((await engine.status()).pendingChanges).toBe(1);
    await engine.sync();
    expect(cloud.tasks.get("t1")?.status).toBe("completed");
    expect((await engine.status()).pendingChanges).toBe(0);
  });

  it.each([
    ["week", "2026-11-09", "2026-11-15"],
    ["month", "2026-11-01", "2026-11-30"],
    ["year", "2026-01-01", "2026-12-31"],
  ] as const)(
    "keeps its %s commitment live through completion and reopening",
    async (horizon, startsOn, endsOn) => {
      const cloud = new FakeCloud();
      cloud.seedPeriod("own-period", horizon, startsOn, endsOn);
      cloud.seedTask({ id: "t1", scheduledDate: "2026-11-12", reminderTime: "09:00" });
      cloud.seedCommitment("own-membership", "own-period", "t1");
      const originalMembership = cloud.memberships.get("own-membership");
      const { engine, local, state } = setup(cloud);
      await engine.verify("n@example.com", "123456");
      const originalHome = local.tasks[0]!.home;
      expect(originalHome).toEqual({ kind: "period", horizon, startsOn, endsOn });

      for (const status of ["completed", "todo"] as const) {
        const { completedAt: _completedAt, ...stored } = local.tasks[0]!;
        const task = { ...stored, status, ...(status === "completed" ? { completedAt: T0 } : {}) };
        local.tasks = [task];
        await engine.onLocalTask("t1", task);
        expect(state().outbox.memberships).toEqual({});
        await engine.sync();
        expect(cloud.memberships.get("own-membership")).toEqual(originalMembership);
        expect(cloud.tasks.get("t1")).toMatchObject({
          status,
          scheduledDate: "2026-11-12",
          reminderTime: "09:00",
          completedAt: status === "completed" ? T0 : null,
        });
        expect(local.tasks[0]!.home).toEqual(originalHome);
      }
    },
  );

  it("keeps a dated task on its day through completion and reopening", async () => {
    const cloud = new FakeCloud();
    cloud.seedTask({ id: "t1", scheduledDate: "2026-11-12", reminderTime: "09:00" });
    const { engine, local } = setup(cloud);
    await engine.verify("n@example.com", "123456");
    const originalHome = local.tasks[0]!.home;
    expect(originalHome).toMatchObject({ kind: "date", date: "2026-11-12" });

    for (const status of ["completed", "todo"] as const) {
      const { completedAt: _completedAt, ...stored } = local.tasks[0]!;
      const task = { ...stored, status, ...(status === "completed" ? { completedAt: T0 } : {}) };
      local.tasks = [task];
      await engine.onLocalTask("t1", task);
      await engine.sync();
      expect(cloud.tasks.get("t1")).toMatchObject({
        status,
        scheduledDate: "2026-11-12",
        reminderTime: "09:00",
      });
      expect(local.tasks[0]!.home).toEqual(originalHome);
    }
  });

  it("commits to a week through a period and a commitment, adopting another device's period", async () => {
    const cloud = new FakeCloud();
    cloud.seq += 1;
    cloud.periods.set("their-week", {
      id: "their-week",
      horizon: "week",
      anchorDate: "2026-11-09",
      startsOn: "2026-11-09",
      endsOn: "2026-11-15",
      title: null,
      focus: null,
      state: "open",
      revision: 1,
      createdAt: T0,
      updatedAt: T0,
      deletedAt: null,
      seq: cloud.seq,
    });
    cloud.seedTask({ id: "t1", backlogHorizon: "month" });
    const { engine, local } = setup(cloud);
    await engine.verify("n@example.com", "123456");

    const moved = {
      ...local.tasks[0]!,
      home: { kind: "period", horizon: "week", startsOn: "2026-11-09", endsOn: "2026-11-15" },
    } as Task;
    local.tasks = [moved];
    await engine.onLocalTask("t1", moved);
    await engine.sync();
    const membership = [...cloud.memberships.values()].find((m) => m.taskId === "t1");
    expect(membership?.periodId).toBe("their-week");
    expect(membership?.role).toBe("commitment");
    expect(cloud.tasks.get("t1")?.backlogHorizon).toBeNull();
  });

  it("sets a week's intent as that period's focus", async () => {
    const cloud = new FakeCloud();
    const { engine } = setup(cloud);
    await engine.verify("n@example.com", "123456");
    await engine.onLocalIntent("week", "2026-11-09", "Ship payments.");
    await engine.sync();
    const period = [...cloud.periods.values()].find((p) => p.startsOn === "2026-11-09");
    expect(period?.focus).toBe("Ship payments.");
  });

  it("keeps an intent set here when another device created the same week's period first", async () => {
    const cloud = new FakeCloud();
    const { engine, applied } = setup(cloud);
    await engine.verify("n@example.com", "123456");
    await engine.onLocalIntent("week", "2026-11-16", "Get ISN live.");
    // Another device opens the same week before this push goes out.
    cloud.seq += 1;
    cloud.periods.set("their-week", {
      id: "their-week",
      horizon: "week",
      anchorDate: "2026-11-16",
      startsOn: "2026-11-16",
      endsOn: "2026-11-22",
      title: null,
      focus: null,
      state: "open",
      revision: 5,
      createdAt: T0,
      updatedAt: T0,
      deletedAt: null,
      seq: cloud.seq,
    });
    await engine.sync();
    const removed = applied.flatMap((a) => a.removedIntents);
    expect(removed).not.toContainEqual({ horizon: "week", startsOn: "2026-11-16" });
    expect(cloud.periods.get("their-week")?.focus).toBe("Get ISN live.");
    await engine.sync();
    expect(applied.at(-1)!.intents).toContainEqual(
      expect.objectContaining({ horizon: "week", startsOn: "2026-11-16", text: "Get ISN live." }),
    );
  });

  it("lets the other device's focus win when it already has one", async () => {
    const cloud = new FakeCloud();
    const { engine, applied } = setup(cloud);
    await engine.verify("n@example.com", "123456");
    await engine.onLocalIntent("week", "2026-11-16", "Mine.");
    cloud.seq += 1;
    cloud.periods.set("their-week", {
      id: "their-week",
      horizon: "week",
      anchorDate: "2026-11-16",
      startsOn: "2026-11-16",
      endsOn: "2026-11-22",
      title: null,
      focus: "Theirs.",
      state: "open",
      revision: 5,
      createdAt: T0,
      updatedAt: T0,
      deletedAt: null,
      seq: cloud.seq,
    });
    await engine.sync();
    expect(cloud.periods.get("their-week")?.focus).toBe("Theirs.");
    expect(applied.at(-1)!.intents).toContainEqual(
      expect.objectContaining({ startsOn: "2026-11-16", text: "Theirs." }),
    );
  });

  it.each([0, 1])("reports the account's week start (%i) to the host", async (day) => {
    const cloud = new FakeCloud();
    cloud.weekStartsOn = day;
    const seen: number[] = [];
    const { engine } = setup(cloud, [], [], seen);
    await engine.verify("n@example.com", "123456");
    expect(seen.at(-1)).toBe(day);
    expect((await engine.status()).weekStartsOn).toBe(day);
  });

  it("goes back to Monday weeks when the account signs out", async () => {
    const cloud = new FakeCloud();
    cloud.weekStartsOn = 0;
    const seen: number[] = [];
    const { engine } = setup(cloud, [], [], seen);
    await engine.verify("n@example.com", "123456");
    expect(seen.at(-1)).toBe(0);
    await engine.signOut();
    expect(seen.at(-1)).toBe(1);
  });

  it("turns on repeat by creating the series template", async () => {
    const cloud = new FakeCloud();
    cloud.seedTask({ id: "t1", scheduledDate: "2026-11-16" });
    const { engine, local } = setup(cloud);
    await engine.verify("n@example.com", "123456");
    const repeating = {
      ...local.tasks[0]!,
      recurrence: { frequency: "weekly", interval: 1 },
    } as Task;
    local.tasks = [repeating];
    await engine.onLocalTask("t1", repeating);
    await engine.sync();
    const templateId = cloud.tasks.get("t1")?.templateId;
    expect(templateId).toBeTruthy();
    expect(cloud.tasks.get(templateId!)?.isTemplate).toBe(true);
    expect(cloud.tasks.get(templateId!)?.recurrence).toMatchObject({
      frequency: "weekly",
      interval: 1,
      anchor: "calendar",
    });
  });

  it("pushes an end rule to the series template, and updates it when it changes", async () => {
    const cloud = new FakeCloud();
    cloud.seedTask({ id: "t1", scheduledDate: "2026-11-16" });
    const { engine, local } = setup(cloud);
    await engine.verify("n@example.com", "123456");
    const repeating = {
      ...local.tasks[0]!,
      recurrence: { frequency: "weekly", interval: 1, endAfterCount: 3, occurrence: 1 },
    } as Task;
    local.tasks = [repeating];
    await engine.onLocalTask("t1", repeating);
    await engine.sync();
    const templateId = cloud.tasks.get("t1")!.templateId!;
    expect(cloud.tasks.get(templateId)?.recurrence).toEqual({
      frequency: "weekly",
      interval: 1,
      anchor: "calendar",
      endAfterCount: 3,
    });
    const dated = {
      ...repeating,
      seriesId: templateId,
      recurrence: { frequency: "weekly", interval: 1, endAfterDate: "2026-12-31" },
    } as Task;
    local.tasks = [dated];
    await engine.onLocalTask("t1", dated);
    await engine.sync();
    expect(cloud.tasks.get(templateId)?.recurrence).toEqual({
      frequency: "weekly",
      interval: 1,
      anchor: "calendar",
      endAfterDate: "2026-12-31",
    });
  });

  it("never pushes a proposal the user has not added", async () => {
    const cloud = new FakeCloud();
    const { engine } = setup(cloud);
    await engine.verify("n@example.com", "123456");
    await engine.onLocalTask(
      "p1",
      localTask("p1", {
        proposal: { projectId: "p", threadId: "c", proposedAt: T0 } as never,
      }),
    );
    expect((await engine.status()).pendingChanges).toBe(0);
  });

  it("reports inactive on a 402, keeps the edit queued, and resumes once active", async () => {
    const cloud = new FakeCloud();
    cloud.seedTask({ id: "t1" });
    const { engine, local } = setup(cloud);
    await engine.verify("n@example.com", "123456");
    cloud.active = false;
    const renamed = { ...local.tasks[0]!, title: "Renamed" };
    local.tasks = [renamed];
    await engine.onLocalTask("t1", renamed);
    await engine.sync();
    expect((await engine.status()).state).toBe("inactive");
    expect((await engine.status()).pendingChanges).toBe(1);
    cloud.active = true;
    await engine.sync();
    expect((await engine.status()).state).toBe("synced");
    expect(cloud.tasks.get("t1")?.title).toBe("Renamed");
  });

  it("shows coming soon, with no sign-in or sync, until the service switches Task Sync on", async () => {
    const cloud = new FakeCloud();
    cloud.available = false;
    const { engine } = setup(cloud);
    expect((await engine.status()).state).toBe("coming-soon");
    await engine.refreshAvailability(0);
    expect((await engine.status()).state).toBe("coming-soon");
    await expect(engine.requestCode("n@example.com")).rejects.toMatchObject({
      reason: "unavailable",
    });
    await expect(engine.verify("n@example.com", "123456")).rejects.toMatchObject({
      reason: "unavailable",
    });
    await engine.sync();
    expect(cloud.changeCalls).toBe(0);
    expect(cloud.pushes).toHaveLength(0);

    // Background checks reuse the answer for a few hours; an explicit recheck asks again.
    const checks = cloud.availabilityChecks;
    await engine.sync();
    expect(cloud.availabilityChecks).toBe(checks);
    cloud.available = true;
    await engine.refreshAvailability(0);
    expect((await engine.status()).state).toBe("signed-out");
    await engine.verify("n@example.com", "123456");
    expect((await engine.status()).state).toBe("synced");
  });

  it("offline is not an answer: a signed-in device stays signed in and syncs once back", async () => {
    const cloud = new FakeCloud();
    const { engine } = setup(cloud);
    await engine.refreshAvailability(0);
    await engine.verify("n@example.com", "123456");
    const offline = async () => {
      throw new TaskSyncCloudError("network");
    };
    const online = cloud.availability;
    cloud.availability = offline;
    // A fresh process (app relaunch) that has never reached the service.
    const relaunched = new TaskSyncEngine({
      ...(engine as unknown as { deps: ConstructorParameters<typeof TaskSyncEngine>[0] }).deps,
    });
    await relaunched.refreshAvailability(0);
    await relaunched.sync();
    expect(await relaunched.status()).toMatchObject({ state: "error" });
    // Back online: the very next sync asks again instead of trusting "off" for hours.
    cloud.availability = online;
    const pulls = cloud.changeCalls;
    await relaunched.sync();
    expect(cloud.changeCalls).toBeGreaterThan(pulls);
    expect((await relaunched.status()).state).toBe("synced");
  });

  it("reapply rebuilds the list from the saved mirror and outbox without the network", async () => {
    const cloud = new FakeCloud();
    const { engine, applied } = setup(cloud);
    await engine.refreshAvailability(0);
    await engine.verify("n@example.com", "123456");
    await engine.onLocalTask("t-1", localTask("t-1", { title: "Queued here" }));
    applied.length = 0;
    const pulls = cloud.changeCalls;
    expect(await engine.reapply()).toBe(true);
    expect(cloud.changeCalls).toBe(pulls);
    expect(cloud.pushes).toHaveLength(0);
    expect(applied.at(-1)?.tasks.map((task) => task.title)).toEqual(["Queued here"]);
  });

  it("a local preview lets this install sign in before launch, and turns off cleanly", async () => {
    const cloud = new FakeCloud();
    cloud.available = false;
    const { engine } = setup(cloud);
    engine.setPreview(true);
    await engine.refreshAvailability(0);
    expect(await engine.status()).toMatchObject({ state: "signed-out", preview: true });
    await engine.verify("n@example.com", "123456");
    expect((await engine.status()).state).toBe("synced");
    engine.setPreview(false);
    await engine.refreshAvailability(0);
    expect((await engine.status()).state).toBe("coming-soon");
    expect((await engine.status()).preview).toBeUndefined();
  });

  it("signs out to local-only, keeping tasks here", async () => {
    const cloud = new FakeCloud();
    const { engine } = setup(cloud);
    await engine.verify("n@example.com", "123456");
    const status = await engine.signOut();
    expect(status.state).toBe("signed-out");
  });

  it("keeps a Lucive dated commitment's day when Control Plane edits it in place", async () => {
    const cloud = new FakeCloud();
    cloud.seedPeriod("this-week", "week", "2026-11-09", "2026-11-15");
    cloud.seedTask({
      id: "t1",
      title: "Book flights",
      scheduledDate: "2026-11-12",
      reminderTime: "09:00",
    });
    cloud.seedCommitment("c1", "this-week", "t1");
    const { engine, local } = setup(cloud);
    await engine.verify("n@example.com", "123456");
    // Shown as its week, not its day.
    expect(local.tasks[0]!.home).toMatchObject({ kind: "period", startsOn: "2026-11-09" });

    const renamed = { ...local.tasks[0]!, title: "Book flights to Denver" };
    local.tasks = [renamed];
    await engine.onLocalTask("t1", renamed);
    await engine.sync();
    expect(cloud.tasks.get("t1")).toMatchObject({
      title: "Book flights to Denver",
      scheduledDate: "2026-11-12",
      reminderTime: "09:00",
    });

    // Moving it to another period is an explicit home change: the day clears.
    const moved = {
      ...renamed,
      home: { kind: "period", horizon: "month", startsOn: "2026-11-01", endsOn: "2026-11-30" },
    } as Task;
    local.tasks = [moved];
    await engine.onLocalTask("t1", moved);
    await engine.sync();
    expect(cloud.tasks.get("t1")).toMatchObject({ scheduledDate: null, reminderTime: null });
  });

  it("retains edits and tombstones for a merged account when a build lacks transport", async () => {
    const { engine, state } = setup(null);
    state().account = { email: "n@example.com" };
    state().initialMergeDone = true;
    const cloud = new FakeCloud();
    cloud.seedTask({ id: "gone" });
    state().mirror.tasks.gone = cloud.tasks.get("gone")!;
    await engine.onLocalTask("gone", null);
    await engine.onLocalTask("done", localTask("done", { status: "completed" }));
    expect(state().outbox.tasks.gone?.deletedAt).toBeTruthy();
    expect(state().outbox.tasks.done?.status).toBe("completed");
    expect((await engine.status()).state).toBe("unavailable");
    expect(await setup(null).engine.onLocalTask("private", localTask("private"))).toBe(false);
  });

  it("starts a fresh sync only after the sync already in flight finishes", async () => {
    const cloud = new FakeCloud();
    cloud.seedTask({ id: "t1" });
    const { engine, local } = setup(cloud);
    await engine.verify("n@example.com", "123456");
    await engine.onLocalTask("t1", { ...local.tasks[0]!, title: "Edited" });
    let releasePush = () => {};
    const pushGate = new Promise<void>((resolve) => {
      releasePush = resolve;
    });
    let markPushStarted = () => {};
    const pushStarted = new Promise<void>((resolve) => {
      markPushStarted = resolve;
    });
    cloud.duringPush = async () => {
      cloud.duringPush = null;
      markPushStarted();
      await pushGate;
    };
    const inFlight = engine.sync();
    await pushStarted;
    const pullsBeforeFresh = cloud.changeCalls;
    let freshFinished = false;
    const fresh = engine.syncFresh().then(() => {
      freshFinished = true;
    });
    await engine.status();
    expect(freshFinished).toBe(false);
    expect(cloud.changeCalls).toBe(pullsBeforeFresh);
    releasePush();
    await Promise.all([inFlight, fresh]);
    expect(freshFinished).toBe(true);
    // The in-flight sync pulls once, then the fresh sync pulls again on its own.
    expect(cloud.changeCalls).toBeGreaterThanOrEqual(pullsBeforeFresh + 2);
  });

  it("keeps a newer deletion of the same task through an in-flight push echo", async () => {
    const cloud = new FakeCloud();
    cloud.seedTask({ id: "t1" });
    const { engine, local, state, applied } = setup(cloud);
    await engine.verify("n@example.com", "123456");
    await engine.onLocalTask("t1", local.tasks[0]!);
    cloud.duringPush = async () => {
      cloud.duringPush = null;
      await engine.onLocalTask("t1", null);
    };
    await engine.sync();
    expect(local.tasks).toEqual([]);
    expect(applied.at(-1)?.removedTaskVersions.t1).toBe(state().outbox.tasks.t1?.updatedAt);
    await engine.sync();
    expect(cloud.tasks.get("t1")?.deletedAt).toBeTruthy();
  });

  it("keeps a move from a week to a date while the week membership is being pushed", async () => {
    const cloud = new FakeCloud();
    cloud.seedTask({ id: "t1" });
    const { engine, local, state } = setup(cloud);
    await engine.verify("n@example.com", "123456");
    const weekly = localTask("t1", {
      home: { kind: "period", horizon: "week", startsOn: "2026-11-09", endsOn: "2026-11-15" },
    });
    await engine.onLocalTask("t1", weekly);
    const dated = localTask("t1");
    cloud.duringPush = async () => {
      cloud.duringPush = null;
      local.tasks = [dated];
      await engine.onLocalTask("t1", dated);
    };
    await engine.sync();
    expect(local.tasks[0]?.home).toEqual(dated.home);
    expect(Object.values(state().mirror.memberships)[0]?.deletedAt).toBeTruthy();
    await engine.sync();
    expect(local.tasks[0]?.home).toEqual(dated.home);
    expect([...cloud.memberships.values()][0]?.deletedAt).toBeTruthy();
    expect((await engine.status()).pendingChanges).toBe(0);
  });

  it("keeps a record queued during a push for the next one", async () => {
    const cloud = new FakeCloud();
    cloud.seedTask({ id: "t1" });
    cloud.seedTask({ id: "t2" });
    const { engine, local } = setup(cloud);
    await engine.verify("n@example.com", "123456");
    const first = { ...local.tasks.find((t) => t.id === "t1")!, title: "First" };
    const second = { ...local.tasks.find((t) => t.id === "t2")!, title: "Second" };
    await engine.onLocalTask("t1", first);
    cloud.duringPush = async () => {
      cloud.duringPush = null;
      await engine.onLocalTask("t2", second);
    };
    await engine.sync();
    expect(cloud.tasks.get("t1")?.title).toBe("First");
    expect((await engine.status()).pendingChanges).toBe(1);
    await engine.sync();
    expect(cloud.tasks.get("t2")?.title).toBe("Second");
  });
});

describe("TaskSyncEngine commitment rollover", () => {
  // Monday 16 November 2026: last week (9-15 Nov) has ended.
  const TODAY = "2026-11-16";

  const seeded = () => {
    const cloud = new FakeCloud();
    cloud.seedPeriod("last-week", "week", "2026-11-09", "2026-11-15");
    cloud.seedPeriod("this-week", "week", "2026-11-16", "2026-11-22");
    cloud.seedTask({ id: "rolls", title: "Undated", sortOrder: 40 });
    cloud.seedTask({ id: "dated", scheduledDate: "2026-11-12", reminderTime: "09:00" });
    cloud.seedTask({ id: "already" });
    cloud.seedCommitment("c-rolls", "last-week", "rolls", 2);
    cloud.seedCommitment("c-dated", "last-week", "dated", 1);
    cloud.seedCommitment("c-already", "this-week", "already", 4);
    return cloud;
  };

  it("moves memberships only: the synced task record is untouched", async () => {
    const cloud = seeded();
    const { engine, applied, state } = setup(cloud);
    await engine.verify("n@example.com", "123456");
    const before = structuredClone(state().mirror.tasks);
    const cloudBefore = structuredClone(cloud.tasks.get("rolls"));
    const appliedBefore = applied.length;

    const result = await engine.rollExpiredCommitments(TODAY);
    expect(result).toMatchObject({ state: "done", created: 1, retired: 2 });
    if (result.state !== "done") return;
    expect(result.syncedTaskIds.has("rolls")).toBe(true);

    // No task record changed or queued: same revision-free row, same updatedAt.
    expect(state().mirror.tasks).toEqual(before);
    expect(state().outbox.tasks).toEqual({});
    // The old commitments are tombstoned, one new commitment on this week.
    const outbox = Object.values(state().outbox.memberships);
    const tombstoned = outbox.filter((m) => m.deletedAt !== null).map((m) => m.id);
    expect([...(tombstoned as string[])].sort()).toEqual(["c-dated", "c-rolls"]);
    expect(state().mirror.memberships["c-rolls"]).toMatchObject({ revision: 2 });
    const created = outbox.find((m) => m.deletedAt === null);
    expect(created).toMatchObject({
      taskId: "rolls",
      periodId: "this-week",
      role: "commitment",
      revision: 1,
      // After this week's live commitment (4), not the task's own sortOrder.
      sortOrder: 5,
    });
    expect(created?.id).not.toBe("c-rolls");

    // Control Plane's read model follows through the pull path.
    expect(applied.length).toBe(appliedBefore + 1);
    const homes = Object.fromEntries(applied.at(-1)!.tasks.map((t) => [t.id, t.home]));
    expect(homes.rolls).toEqual({
      kind: "period",
      horizon: "week",
      startsOn: "2026-11-16",
      endsOn: "2026-11-22",
    });
    // The dated commitment shows as its (overdue) day again, reminder kept.
    expect(homes.dated).toEqual({ kind: "date", date: "2026-11-12", reminderTime: "09:00" });

    // Only memberships go up; the cloud's task row is the same.
    await engine.sync();
    const pushed = cloud.pushes.at(-1)!;
    expect(pushed.tasks).toEqual([]);
    expect(pushed.periods).toEqual([]);
    expect(pushed.memberships).toHaveLength(3);
    expect(cloud.tasks.get("rolls")).toEqual(cloudBefore);

    // Nothing left to do.
    const again = await engine.rollExpiredCommitments(TODAY);
    expect(again).toMatchObject({ state: "done", created: 0, retired: 0 });
  });

  it("creates the current period by its natural key when no device has it yet", async () => {
    const cloud = new FakeCloud();
    cloud.seedPeriod("last-week", "week", "2026-11-09", "2026-11-15");
    cloud.seedTask({ id: "t1" });
    cloud.seedCommitment("c1", "last-week", "t1", 7);
    const { engine, state } = setup(cloud);
    await engine.verify("n@example.com", "123456");
    await engine.rollExpiredCommitments(TODAY);
    const periods = Object.values(state().outbox.periods);
    expect(periods).toHaveLength(1);
    expect(periods[0]).toMatchObject({
      horizon: "week",
      startsOn: "2026-11-16",
      endsOn: "2026-11-22",
      state: "open",
    });
    const created = Object.values(state().outbox.memberships).find((m) => m.deletedAt === null);
    expect(created).toMatchObject({ periodId: periods[0]!.id, sortOrder: 0 });
  });

  it("waits for the account's week start this session before moving anything", async () => {
    const cloud = seeded();
    cloud.weekStartsOn = undefined;
    const { engine, state, notified } = setup(cloud);
    await engine.verify("n@example.com", "123456");
    const notifiedBefore = notified.count;
    expect(await engine.rollExpiredCommitments(TODAY)).toEqual({ state: "waiting" });
    expect(state().outbox.memberships).toEqual({});

    // The next pull brings it: the caller is told, and rollover may run.
    cloud.weekStartsOn = 1;
    await engine.sync();
    expect(notified.count).toBe(notifiedBefore + 1);
    expect(await engine.rollExpiredCommitments(TODAY)).toMatchObject({ state: "done" });
  });

  it("tells the caller after a sync that applied pulled records, not after a quiet one", async () => {
    const cloud = seeded();
    const { engine, notified } = setup(cloud);
    await engine.verify("n@example.com", "123456");
    const afterSignIn = notified.count;
    expect(afterSignIn).toBeGreaterThan(0);
    await engine.sync();
    expect(notified.count).toBe(afterSignIn);
    cloud.seedTask({ id: "new" });
    await engine.sync();
    expect(notified.count).toBe(afterSignIn + 1);
    // A rollover's own apply does not ask for another rollover.
    await engine.rollExpiredCommitments(TODAY);
    expect(notified.count).toBe(afterSignIn + 1);
  });

  it("leaves everything to the caller when not signed in", async () => {
    const { engine } = setup(seeded());
    expect(await engine.rollExpiredCommitments(TODAY)).toEqual({ state: "local" });
  });
});

/** What survives a restart: the state file, the token and the task list. */
interface Disk {
  file: string | null;
  writes: number;
  token: string | null;
  tasks: Task[];
  intents?: TaskIntent[];
}

const emptyDisk = (tasks: Task[] = []): Disk => ({ file: null, writes: 0, token: null, tasks });
const saved = (disk: Disk) => JSON.parse(disk.file!) as TaskSyncPersistedState;

let deviceClock = Date.parse(T0);
let deviceIds = 0;

/** Launches an engine from `disk`, which keeps only what was written to it. */
function launch(
  cloud: FakeCloud,
  disk: Disk,
  apply: (changes: TaskSyncApply) => void | Promise<void> = () => undefined,
  loadState = async () => (disk.file === null ? emptyTaskSyncState() : saved(disk)),
) {
  return new TaskSyncEngine({
    client: cloud,
    loadState,
    saveState: async (state) => {
      disk.file = JSON.stringify(state);
      disk.writes += 1;
    },
    getToken: async () => disk.token,
    setToken: async (token) => {
      disk.token = token;
    },
    apply: async (changes) => {
      await apply(changes);
      const gone = new Set([...changes.removedTaskIds, ...changes.tasks.map((t) => t.id)]);
      disk.tasks = [...disk.tasks.filter((t) => !gone.has(t.id)), ...changes.tasks];
    },
    readLocal: async () => ({ tasks: disk.tasks, intents: disk.intents ?? [] }),
    deviceName: "Test Mac",
    now: () => new Date((deviceClock += 1000)),
    newId: () => `device-${(deviceIds += 1)}`,
  });
}

const edit = async (engine: TaskSyncEngine, disk: Disk, task: Task) => {
  disk.tasks = [...disk.tasks.filter((t) => t.id !== task.id), task];
  await engine.onLocalTask(task.id, task);
};

const inWeek = (id: string) =>
  localTask(id, {
    home: { kind: "period", horizon: "week", startsOn: "2026-11-09", endsOn: "2026-11-15" },
  } as Partial<Task>);

/** The cloud takes the next push (or a later one), but its answer never arrives. */
function loseNextPushAnswer(cloud: FakeCloud, after = 0) {
  const push = cloud.push;
  let answered = 0;
  cloud.push = async (token, batch) => {
    if (answered < after) {
      answered += 1;
      return push(token, batch);
    }
    cloud.push = push;
    await push(token, batch);
    throw new TaskSyncCloudError("network");
  };
}

describe("TaskSyncEngine on a bad connection", () => {
  it("sends a batch again after its answer was lost, without a second copy", async () => {
    const cloud = new FakeCloud();
    // Another device already opened this week, so the period id is remapped too.
    cloud.seedPeriod("their-week", "week", "2026-11-09", "2026-11-15");
    const disk = emptyDisk();
    let engine = launch(cloud, disk);
    const changes = cloud.changes;
    cloud.changes = async (token, since) => {
      const page = await changes(token, since);
      return { ...page, periods: [] };
    };
    await engine.verify("fixture@example.invalid", "123456");
    cloud.changes = changes;

    await edit(engine, disk, inWeek("t1"));
    loseNextPushAnswer(cloud);
    await engine.sync();
    expect((await engine.status()).state).toBe("error");
    expect(Object.keys(saved(disk).outbox.tasks)).toEqual(["t1"]);
    expect([...cloud.tasks.keys()]).toEqual(["t1"]);

    // The retry comes from the saved file, as after a restart.
    engine = launch(cloud, disk);
    await engine.sync();
    expect((await engine.status()).state).toBe("synced");
    expect((await engine.status()).pendingChanges).toBe(0);
    expect(cloud.pushes[1]).toEqual(cloud.pushes[0]);
    expect([...cloud.tasks.keys()]).toEqual(["t1"]);
    expect([...cloud.periods.keys()]).toEqual(["their-week"]);
    expect([...cloud.memberships.values()].map((m) => [m.taskId, m.periodId])).toEqual([
      ["t1", "their-week"],
    ]);
    expect(disk.tasks.map((t) => t.id)).toEqual(["t1"]);
  });

  it("keeps a deletion made after a push whose answer was lost", async () => {
    const cloud = new FakeCloud();
    const disk = emptyDisk();
    const engine = launch(cloud, disk);
    await engine.verify("fixture@example.invalid", "123456");
    await edit(engine, disk, localTask("t1"));
    loseNextPushAnswer(cloud);
    await engine.sync();
    disk.tasks = [];
    await engine.onLocalTask("t1", null);
    await engine.sync();
    expect(cloud.tasks.get("t1")?.deletedAt).not.toBeNull();
    expect(disk.tasks).toEqual([]);
  });

  it("keeps edits made during a push and during a pull", async () => {
    const cloud = new FakeCloud();
    cloud.seedTask({ id: "t1", scheduledDate: "2026-11-13" });
    cloud.seedTask({ id: "t2", scheduledDate: "2026-11-13" });
    const disk = emptyDisk();
    const engine = launch(cloud, disk);
    await engine.verify("fixture@example.invalid", "123456");

    await edit(engine, disk, localTask("t1", { title: "before the push" }));
    cloud.duringPush = async () => {
      cloud.duringPush = null;
      await edit(engine, disk, localTask("t1", { title: "during the push" }));
    };
    // The page being pulled carries another device's older edit of t2.
    cloud.seedTask({ id: "t2", title: "elsewhere", scheduledDate: "2026-11-13" });
    const changes = cloud.changes;
    cloud.changes = async (token, since) => {
      const page = await changes(token, since);
      cloud.changes = changes;
      await edit(engine, disk, localTask("t2", { title: "during the pull" }));
      return page;
    };
    await engine.sync();
    expect(Object.keys(saved(disk).outbox.tasks).sort()).toEqual(["t1", "t2"]);
    expect(disk.tasks.find((t) => t.id === "t2")?.title).toBe("during the pull");
    // Both survive a restart and reach the cloud.
    await launch(cloud, disk).sync();
    expect(cloud.tasks.get("t1")?.title).toBe("during the push");
    expect(cloud.tasks.get("t2")?.title).toBe("during the pull");
    expect(disk.tasks.map((t) => t.title).sort()).toEqual(["during the pull", "during the push"]);
  });

  it("commits a task to the other device's week when it is added while that week is adopted", async () => {
    const cloud = new FakeCloud();
    const disk = emptyDisk();
    const engine = launch(cloud, disk);
    await engine.verify("fixture@example.invalid", "123456");
    cloud.seedPeriod("their-week", "week", "2026-11-09", "2026-11-15");
    await edit(engine, disk, inWeek("t1"));
    cloud.duringPush = async () => {
      cloud.duringPush = null;
      await edit(engine, disk, inWeek("t2"));
    };
    await engine.sync();
    await engine.sync();
    expect([...cloud.memberships.values()].map((m) => [m.taskId, m.periodId])).toEqual([
      ["t1", "their-week"],
      ["t2", "their-week"],
    ]);
  });

  it("applies the first page of a pull that broke off, even across a restart", async () => {
    const cloud = new FakeCloud();
    const disk = emptyDisk();
    const engine = launch(cloud, disk);
    await engine.verify("fixture@example.invalid", "123456");
    await edit(engine, disk, localTask("mine"));
    await engine.sync();
    cloud.seedTask({ id: "pulled", scheduledDate: "2026-11-13" });
    const changes = cloud.changes;
    let pages = 0;
    cloud.changes = async (token, since) => {
      pages += 1;
      if (pages > 1) throw new TaskSyncCloudError("network");
      return { ...(await changes(token, since)), hasMore: true };
    };
    await engine.sync();
    expect(disk.tasks.map((t) => t.id)).toEqual(["mine"]);
    // An edit saves the state, with the cursor already past the first page.
    await edit(engine, disk, localTask("mine", { title: "edited" }));
    expect(saved(disk).cursor).toBe(cloud.seq);

    // The rest of the pull turns out to be empty.
    cloud.changes = changes;
    cloud.push = async () => ({ remaps: { periods: [] } });
    await launch(cloud, disk).sync();
    expect(disk.tasks.map((t) => t.id).sort()).toEqual(["mine", "pulled"]);
    expect(saved(disk).applyPending).toBeUndefined();
  });

  it("queues edits after a restart when the first upload's answer was lost", async () => {
    const cloud = new FakeCloud();
    const disk = emptyDisk([localTask("t1", { title: "first" })]);
    loseNextPushAnswer(cloud);
    await launch(cloud, disk).verify("fixture@example.invalid", "123456");
    const engine = launch(cloud, disk);
    await edit(engine, disk, localTask("t1", { title: "second" }));
    await engine.sync();
    expect([...cloud.tasks.values()].map((t) => t.title)).toEqual(["second"]);
  });

  it("keeps an edit when another first load finishes after it", async () => {
    const cloud = new FakeCloud();
    const disk = emptyDisk();
    await launch(cloud, disk).verify("fixture@example.invalid", "123456");
    let finishSlowLoad = () => {};
    const slow = new Promise<void>((resolve) => {
      finishSlowLoad = resolve;
    });
    let loads = 0;
    const engine = launch(cloud, disk, undefined, async () => {
      const state = saved(disk);
      if ((loads += 1) === 1) await slow;
      return state;
    });
    const status = engine.status();
    await edit(engine, disk, localTask("t1"));
    finishSlowLoad();
    await status;
    await edit(engine, disk, localTask("t2"));
    expect(Object.keys(saved(disk).outbox.tasks).sort()).toEqual(["t1", "t2"]);
  });

  it("writes once for a check that found nothing, with the time it shows", async () => {
    const cloud = new FakeCloud();
    cloud.seedTask({ id: "t1", scheduledDate: "2026-11-13" });
    const disk = emptyDisk();
    const engine = launch(cloud, disk);
    await engine.verify("fixture@example.invalid", "123456");
    const before = saved(disk);
    const writes = disk.writes;
    await engine.sync();
    expect(disk.writes - writes).toBe(1);
    const { lastSyncedAt, ...rest } = saved(disk);
    const { lastSyncedAt: earlier, ...restBefore } = before;
    expect(rest).toEqual(restBefore);
    expect(Date.parse(lastSyncedAt!)).toBeGreaterThan(Date.parse(earlier!));
    expect(await launch(cloud, disk).status()).toEqual(await engine.status());
  });

  it("saves pulled rows, the cursor and the week start before applying them", async () => {
    const cloud = new FakeCloud();
    const disk = emptyDisk();
    let atApply: TaskSyncPersistedState | null = null;
    const engine = launch(cloud, disk, () => {
      atApply = saved(disk);
    });
    await engine.verify("fixture@example.invalid", "123456");
    cloud.seedTask({ id: "t1", scheduledDate: "2026-11-13" });
    cloud.weekStartsOn = 0;
    await engine.sync();
    expect(atApply).toMatchObject({ cursor: cloud.seq, weekStartsOn: 0, applyPending: true });
    expect(Object.keys(atApply!.mirror.tasks)).toEqual(["t1"]);
  });

  it("applies pulled rows again after the task list could not store them", async () => {
    const cloud = new FakeCloud();
    const disk = emptyDisk();
    let failing = false;
    const engine = launch(cloud, disk, () => {
      if (failing) throw new Error("database is locked");
    });
    await engine.verify("fixture@example.invalid", "123456");
    cloud.seedTask({ id: "t1", scheduledDate: "2026-11-13" });
    failing = true;
    await engine.sync();
    expect((await engine.status()).state).toBe("error");
    expect(saved(disk)).toMatchObject({ cursor: cloud.seq, applyPending: true });
    failing = false;
    // There is nothing new to pull, whether or not the app restarted.
    const restarted = { ...disk };
    await engine.sync();
    await launch(cloud, restarted).sync();
    for (const each of [disk, restarted]) {
      expect(each.tasks.map((t) => t.id)).toEqual(["t1"]);
      expect(saved(each).applyPending).toBeUndefined();
    }
    expect((await engine.status()).state).toBe("synced");
  });

  it("sends an edit made after the first pull could not be stored", async () => {
    const cloud = new FakeCloud();
    cloud.seedTask({ id: "t1", title: "newer in the cloud", scheduledDate: "2026-11-13" });
    // Signed in again: t1 is still here from last time, "mine" never went up.
    const disk = emptyDisk([localTask("t1", { title: "older here" }), inWeek("mine")]);
    let failing = true;
    const engine = launch(cloud, disk, () => {
      if (failing) throw new Error("database is locked");
    });
    await engine.verify("fixture@example.invalid", "123456");
    expect((await engine.status()).state).toBe("error");
    expect(saved(disk)).toMatchObject({ initialMergeDone: true, applyPending: true });
    expect(cloud.tasks.get("t1")?.title).toBe("newer in the cloud");
    expect(cloud.pushes.flatMap((b) => b.tasks.map((t) => t.id))).toEqual(["mine"]);

    await edit(engine, disk, localTask("t1", { title: "edited" }));
    failing = false;
    await engine.sync();
    expect((await engine.status()).state).toBe("synced");
    expect(saved(disk).applyPending).toBeUndefined();
    expect(cloud.tasks.get("t1")?.title).toBe("edited");
    expect(cloud.pushes.flatMap((b) => b.tasks.map((t) => t.id))).toEqual(["mine", "t1"]);
    expect(cloud.memberships.size).toBe(1);
    expect(disk.tasks.map((t) => [t.id, t.title]).sort()).toEqual([
      ["mine", "mine"],
      ["t1", "edited"],
    ]);
  });

  it("keeps the cloud's week intent when the first pull could not be stored", async () => {
    const cloud = new FakeCloud();
    cloud.seedPeriod("this-week", "week", "2026-11-09", "2026-11-15", { focus: "newer" });
    const disk = emptyDisk([
      localTask("mine", {
        home: { kind: "period", horizon: "week", startsOn: "2026-11-16", endsOn: "2026-11-22" },
      } as Partial<Task>),
    ]);
    disk.intents = [
      { horizon: "week", startsOn: "2026-11-09", text: "older", updatedAt: T0 },
      { horizon: "week", startsOn: "2026-11-16", text: "only here", updatedAt: T0 },
    ] as TaskIntent[];
    const engine = launch(cloud, disk, () => {
      throw new Error("database is locked");
    });
    await engine.verify("fixture@example.invalid", "123456");
    expect([...cloud.periods.values()].map((p) => [p.startsOn, p.focus])).toEqual([
      ["2026-11-09", "newer"],
      ["2026-11-16", "only here"],
    ]);
  });

  it("sends local tasks once when the app stops between a failed store and their upload", async () => {
    const cloud = new FakeCloud();
    cloud.seedTask({ id: "t1", scheduledDate: "2026-11-13" });
    const disk = emptyDisk([inWeek("mine")]);
    const refuse = () => {
      throw new Error("database is locked");
    };
    // Stopped before the merge was saved: only the pulled rows are on disk.
    const stopped = launch(cloud, disk, () => new Promise<void>(() => undefined));
    void stopped.verify("fixture@example.invalid", "123456");
    await vi.waitFor(() => expect(disk.file !== null && saved(disk).applyPending).toBe(true));
    expect(saved(disk).initialMergeDone).toBeUndefined();

    // Restarted, the store fails again and the upload's answer is lost.
    loseNextPushAnswer(cloud);
    await launch(cloud, disk, refuse).sync();
    expect(saved(disk)).toMatchObject({ initialMergeDone: true, applyPending: true });
    const restarted = launch(cloud, disk);
    await restarted.sync();
    expect((await restarted.status()).state).toBe("synced");
    expect(saved(disk).outbox).toEqual({ tasks: {}, periods: {}, memberships: {} });
    expect([...cloud.tasks.keys()].sort()).toEqual(["mine", "t1"]);
    expect([cloud.periods.size, cloud.memberships.size]).toEqual([1, 1]);
    expect(disk.tasks.map((t) => t.id).sort()).toEqual(["mine", "t1"]);
  });

  it("applies a rolled commitment again after the task list could not store it", async () => {
    const cloud = new FakeCloud();
    cloud.seedPeriod("last-week", "week", "2026-11-02", "2026-11-08");
    cloud.seedTask({ id: "t1" });
    cloud.seedCommitment("m1", "last-week", "t1");
    const disk = emptyDisk();
    let failing = false;
    const engine = launch(cloud, disk, () => {
      if (failing) throw new Error("database is locked");
    });
    await engine.verify("fixture@example.invalid", "123456");
    failing = true;
    await expect(engine.rollExpiredCommitments("2026-11-13")).rejects.toThrow("locked");
    failing = false;
    expect(saved(disk).applyPending).toBe(true);
    await launch(cloud, disk).reapply();
    expect(disk.tasks[0]?.home).toMatchObject({ kind: "period", startsOn: "2026-11-09" });
  });

  it("runs one sync at a time, and shows a row that arrives while another is applied", async () => {
    const cloud = new FakeCloud();
    const disk = emptyDisk();
    const engine = launch(cloud, disk);
    await engine.verify("fixture@example.invalid", "123456");
    cloud.seedTask({ id: "a", scheduledDate: "2026-11-13" });
    const changes = cloud.changes;
    let pulling = 0;
    let most = 0;
    cloud.changes = async (token, since) => {
      pulling += 1;
      most = Math.max(most, pulling);
      const page = await changes(token, since);
      if (!cloud.tasks.has("b")) cloud.seedTask({ id: "b", scheduledDate: "2026-11-13" });
      await Promise.resolve();
      pulling -= 1;
      return page;
    };
    await Promise.all([engine.sync(), engine.sync(), engine.syncFresh()]);
    expect(most).toBe(1);
    // The fresh one started after the first finished, so it has the new row.
    expect(disk.tasks.map((t) => t.id).sort()).toEqual(["a", "b"]);
    expect(saved(disk).applyPending).toBeUndefined();
  });

  it("keeps the mark of rows that arrive while earlier ones are being applied", async () => {
    const cloud = new FakeCloud();
    cloud.seedPeriod("last-week", "week", "2026-11-02", "2026-11-08");
    cloud.seedTask({ id: "t1" });
    cloud.seedCommitment("m1", "last-week", "t1");
    const disk = emptyDisk();
    const applies: Array<() => void | Promise<void>> = [];
    const engine = launch(cloud, disk, () => applies.shift()?.());
    await engine.verify("fixture@example.invalid", "123456");
    // A rollover runs inside a pull's apply, and its own apply fails.
    cloud.seedTask({ id: "t2", scheduledDate: "2026-11-13" });
    applies.push(
      async () => {
        await expect(engine.rollExpiredCommitments("2026-11-13")).rejects.toThrow("locked");
      },
      () => {
        throw new Error("database is locked");
      },
    );
    await engine.sync();
    expect(applies).toHaveLength(0);
    expect(saved(disk).applyPending).toBe(true);
    await engine.sync();
    expect(disk.tasks.find((t) => t.id === "t1")?.home).toMatchObject({ startsOn: "2026-11-09" });
    expect(saved(disk).applyPending).toBeUndefined();
  });

  it("merges a new sign-in even when a sync was already checking the old state", async () => {
    const cloud = new FakeCloud();
    cloud.seedTask({ id: "t1", scheduledDate: "2026-11-13" });
    const disk = emptyDisk();
    const engine = launch(cloud, disk);
    let release = () => {};
    const availability = cloud.availability;
    await engine.refreshAvailability();
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    engine.setPreview(false);
    cloud.availability = async () => {
      cloud.availability = availability;
      await held;
      return true;
    };
    const early = engine.sync();
    const signedIn = engine.verify("fixture@example.invalid", "123456");
    await vi.waitFor(() => expect(disk.token).not.toBeNull());
    release();
    await early;
    expect((await signedIn).state).toBe("synced");
    expect(disk.tasks.map((t) => t.id)).toEqual(["t1"]);
  });

  it("uploads 300 week tasks, more rows than one push may hold", async () => {
    const cloud = new FakeCloud();
    // The week exists already, so its id is replaced in the first batch.
    cloud.seedPeriod("their-week", "week", "2026-11-09", "2026-11-15");
    const changes = cloud.changes;
    cloud.changes = async (token, since) => {
      cloud.changes = changes;
      return { ...(await changes(token, since)), periods: [] };
    };
    const disk = emptyDisk(Array.from({ length: 300 }, (_, i) => inWeek(`local-${i}`)));
    const engine = launch(cloud, disk);
    await engine.verify("fixture@example.invalid", "123456");
    expect((await engine.status()).state).toBe("synced");
    expect(
      cloud.pushes.map((b) => [b.periods, b.tasks, b.memberships].map((r) => r.length)),
    ).toEqual([
      [1, 300, 199],
      [0, 0, 101],
    ]);
    expect(cloud.pushes[1]!.memberships.every((m) => m.periodId === "their-week")).toBe(true);
    expect(cloud.tasks.size).toBe(300);
    expect(saved(disk).outbox).toEqual({ tasks: {}, periods: {}, memberships: {} });
  });

  it("goes on after the second of three batches lost its answer and the app restarted", async () => {
    const cloud = new FakeCloud();
    const disk = emptyDisk();
    const engine = launch(cloud, disk);
    await engine.verify("fixture@example.invalid", "123456");
    // 1,200 edits made offline.
    const file = saved(disk);
    for (let i = 0; i < 1200; i += 1) {
      const row = { id: `t${i}`, title: `t${i}`, status: "todo", scheduledDate: "2026-11-13" };
      file.outbox.tasks[row.id] = {
        ...{ notes: null, reminderTime: null, backlogHorizon: null, completedAt: null },
        ...{ sortOrder: i, isTemplate: false, templateId: null, recurrence: null, ...row },
        ...{ createdAt: T0, updatedAt: T0, deletedAt: null },
      };
    }
    file.mirror.tasks = structuredClone(file.outbox.tasks) as never;
    disk.file = JSON.stringify(file);
    const offline = launch(cloud, disk);
    // An edit during the first batch, to a row that batch carries.
    cloud.duringPush = async () => {
      cloud.duringPush = null;
      await edit(offline, disk, localTask("t0", { title: "edited" }));
    };
    loseNextPushAnswer(cloud, 1);
    await offline.sync();
    expect((await offline.status()).state).toBe("error");
    expect(cloud.tasks.size).toBe(1000);
    expect(Object.keys(saved(disk).outbox.tasks)).toHaveLength(701);
    expect(saved(disk).outbox.tasks["t0"]?.title).toBe("edited");

    const restarted = launch(cloud, disk);
    await restarted.sync();
    expect((await restarted.status()).pendingChanges).toBe(0);
    expect(cloud.tasks.size).toBe(1200);
    expect(cloud.tasks.get("t0")?.title).toBe("edited");
    expect(cloud.pushes.map((b) => b.tasks.length)).toEqual([500, 500, 500, 201]);
    expect(new Set(disk.tasks.map((t) => t.id)).size).toBe(1200);
    expect(disk.tasks).toHaveLength(1200);
  });
});
