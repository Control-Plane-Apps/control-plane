// Synthetic, with 121C byte units and native wall and monotonic clock units.
export const G = 2 ** 30;
export const target = {
  machine: "Office-1",
  environmentId: "test-host",
  boot: "test-boot",
} as const;
export function office(now: number, second = false, external = 0) {
  const machine = second ? ("Office-2" as const) : ("Office-1" as const);
  const t = { ...target, machine };
  const cap = (second ? 19.75 : 49.75) * G - external;
  const writer = [321, 123456];
  const host = {
    boot: t.boot,
    ts: now / 1000 - 2,
    free: 32 * 1024 ** 2,
    vm: 12 * G,
    disk: 119 * G,
    game: 0,
    ...(!second
      ? {
          host: "OFFICE-1",
          volume: "C",
          physical: 64 * G,
          logical: 28,
          running: true,
          filesystem: "NTFS",
          account: "n",
        }
      : {}),
  };
  const before = {
    protocol: 121,
    generation: "ab".repeat(16),
    boot: t.boot,
    writer,
    mono: 100,
    mode: "idle",
    host,
    total: (second ? 31.25 : 53) * G,
    available: (second ? 27 : 51.75) * G,
    ...(!second ? { budget: 53 * G } : {}),
    cap,
    limits: [cap - G, cap],
    used: G,
    dev: G,
    protected: 0,
    external,
    swap_charge: 0,
    swap: 14 * G,
    scopes: external / (0.75 * G),
    ci_growth: 0,
    hold: false,
    active: [],
    charged: {},
    peaks: {},
    pressure: false,
    ioHistory: { at: 100 },
    ioPressureV1: {
      hostAvg10: 0,
      hostAvg60: 0,
      serviceAvg10: 0,
      serviceAvg60: 0,
      severe: false,
      sustained: false,
      reason: "clear",
    },
    unknown: false,
    busy: false,
    pending: false,
  };
  const peak = { measurement: "synthetic provider and children", bytes: G / 2, millicores: 250 };
  return {
    ...t,
    sampledAt: now,
    expiresAt: now + 6000,
    authorized: true,
    responsive: true,
    releaseHold: false,
    helperPassed: true,
    swapStable: true,
    ioSafe: true,
    ciPending: false,
    envelope: { bytes: 55 * G, millicores: 8000 },
    forecasts: { alpha: peak, beta: peak },
    attributed: {},
    pending: { bytes: 0, millicores: 0 },
    source: {
      kind: "wsl",
      before,
      after: structuredClone(before),
      monotonic: 101,
      writer,
      limits: [...before.limits],
      ancestorHeadroom: second ? [28 * G, 27 * G] : [51 * G, 50 * G],
      idleMillicores: 6500,
      volume: second ? "D" : "C",
      cpuPressureSafe: true,
      sampledIo: { ...before.ioPressureV1 },
      measuredIo: { ...before.ioPressureV1 },
      inventory: {
        boot: t.boot,
        ts: now / 1000 - 1,
        unknown: false,
        growth: external,
        service: { growth: 0 },
        scopes: before.scopes,
      },
    },
  };
}
export function mac(now: number) {
  return {
    ...office(now),
    machine: "Mac16,1" as const,
    source: { kind: "mac", sample: [2 * G, 650, 119 * G, 1], reservations: [[G / 4, 100, G / 2]] },
  };
}
