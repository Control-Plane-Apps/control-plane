/**
 * UsageService - scans provider transcripts and returns priced usage buckets.
 *
 * The scan reads the provider CLIs' own session files (Claude Code, Codex, and
 * Grok Build) rather than Control Plane's orchestration projections, so usage covers
 * turns driven outside Control Plane too. This is the approach `ccusage` takes.
 *
 * Transcripts are append-only, so parsed records are memoised per file by
 * `(size, mtime)` in an indexed NDJSON cache (`usage-scan-cache.ndjson`). Only
 * a lightweight metadata + byte-offset index is held in memory during activity,
 * window-overlapping payloads stream one file at a time during aggregation,
 * dirty scans append only changed files, and all in-memory caches (index,
 * sources, rates) are evicted after `IDLE_CACHE_TTL` of inactivity and reloaded
 * lazily on the next request.
 *
 * @module UsageService
 */
import * as NodeOS from "node:os";

import {
  ClaudeSettings,
  CodexSettings,
  type ProviderInstanceConfig,
  USAGE_CONTRACT_VERSION,
  type ServerSettings as ServerSettingsValue,
  type UsageProviderKind,
  type UsageSource,
  type UsagePricing,
  type UsageSummary,
  type UsageSummaryInput,
  UsageReadError,
} from "@cp/contracts";
import { HostProcessEnvironment } from "@cp/shared/hostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";

import { ServerConfig } from "../config.ts";
import { expandHomePath } from "../pathExpansion.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import { mergeProviderInstanceEnvironment } from "../provider/ProviderInstanceEnvironment.ts";
import { UsageAggregator } from "./usageAggregation.ts";
import { createOverrideRateTable, parseRateTable, type RateTable } from "./usagePricing.ts";
import {
  listTranscriptFiles,
  readDirectoryVolumeId,
  readTranscriptRecords,
} from "./usageTranscriptReader.ts";
import { dedupeWithinFile } from "./usageScanCache.ts";
import { createUsageScanCacheStore } from "./usageScanCacheStore.ts";
import type { UsageRecord } from "./usageTranscripts.ts";

const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

/** Rates move rarely; a day-old table keeps the page working offline. */
const RATES_TTL_MS = 24 * 60 * 60 * 1000;

/** An explicit refresh ignores the TTL, but not a table fetched this recently. */
const RATES_REFRESH_FLOOR_MS = 60 * 1000;

/**
 * Files are filtered by mtime before opening. The slack covers a session whose
 * last write lands just before local midnight on the window's first day.
 */
const MTIME_SLACK_MS = 36 * 60 * 60 * 1000;
const MAX_HOURLY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Safe UTC padding around `[sinceDay, untilDay]` covering all IANA timezone
 * offsets (`UTC-12` through `UTC+14`) plus DST shifts before skipping payload
 * reads for out-of-window files.
 */
const DAY_QUERY_LOWER_MARGIN_MS = 15 * 60 * 60 * 1000;
const DAY_QUERY_UPPER_MARGIN_MS = 39 * 60 * 60 * 1000;

/** Longest window the UI offers, plus slack. Older entries are pruned. */
const CACHE_RETENTION_DAYS = 90;

/**
 * In-memory caches (scan index, source metadata, and model rate table) are
 * evicted after this idle period and reloaded lazily from disk on next read.
 */
export const IDLE_CACHE_TTL = Duration.minutes(3);

const decodeCodexSettings = Schema.decodeOption(CodexSettings);
const decodeClaudeSettings = Schema.decodeOption(ClaudeSettings);

/** On-disk shape of the rate snapshot. */
const RatesCacheFile = Schema.Struct({
  fetchedAtMs: Schema.Number,
  document: Schema.Unknown,
});
const decodeRatesCache = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RatesCacheFile as unknown as Schema.Codec<typeof RatesCacheFile.Type>),
);
const encodeRatesCache = Schema.encodeEffect(
  Schema.fromJsonString(RatesCacheFile as unknown as Schema.Codec<typeof RatesCacheFile.Type>),
);

function buildCodexDedupeBaseKey(record: UsageRecord): string {
  const t = record.totals;
  return `${record.sessionId}\0${record.timestampMs}\0${record.model}\0${t.uncachedInputTokens},${t.cachedInputTokens},${t.cacheCreationTokens},${t.outputTokens},${t.reasoningTokens}`;
}

export class UsageService extends Context.Service<
  UsageService,
  {
    readonly readSummary: (input: UsageSummaryInput) => Effect.Effect<UsageSummary, UsageReadError>;
    /** Refetches the rate table ahead of its TTL. See `ensureRates`. */
    readonly refreshRates: Effect.Effect<UsagePricing>;
  }
>()("t3/usage/UsageService") {}

const EMPTY_PRICING: UsagePricing = {
  status: "unavailable",
  source: LITELLM_RATES_URL,
  fetchedAt: null,
  knownModels: 0,
};

/** Empty summary, for suites that only need the RPC surface to resolve. */
export const layerTest = Layer.succeed(
  UsageService,
  UsageService.of({
    readSummary: (input) =>
      Effect.succeed({
        contractVersion: USAGE_CONTRACT_VERSION,
        readAt: "1970-01-01T00:00:00.000Z",
        timeZone: input.timeZone,
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        buckets: [],
        sources: [],
        pricing: EMPTY_PRICING,
        scanDurationMs: 0,
      }),
    refreshRates: Effect.succeed(EMPTY_PRICING),
  }),
);

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const hostEnvironment = yield* HostProcessEnvironment;
  const serviceScope = yield* Effect.scope;

  const isWithinDirectory = (filePath: string, dir: string) => {
    const relative = path.relative(dir, filePath);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };

  const ratesCachePath = path.join(config.stateDir, "usage-model-rates.json");
  const scanCachePath = path.join(config.stateDir, "usage-scan-cache.ndjson");
  const legacyScanCachePath = path.join(config.stateDir, "usage-scan-cache.json");

  const store = createUsageScanCacheStore({
    ndjsonPath: scanCachePath,
    legacyJsonPath: legacyScanCachePath,
  });
  const storeLock = yield* Semaphore.make(1);

  yield* Effect.addFinalizer(() => Effect.promise(() => store.close()));

  let rates: RateTable = new Map();
  let ratesFetchedAtMs: number | null = null;
  let ratesStatus: UsagePricing["status"] = "unavailable";
  // One fetch at a time. A burst of refreshes from several clients waits on
  // the first fetch and then sees a table young enough to skip its own.
  const ratesLock = yield* Semaphore.make(1);

  let activeOperations = 0;
  let idleEvictFiber: Fiber.Fiber<void, never> | null = null;

  const cancelIdleEviction = Effect.gen(function* () {
    const fiber = idleEvictFiber;
    idleEvictFiber = null;
    if (fiber !== null) {
      yield* Fiber.interrupt(fiber);
    }
  });

  const evictIdleCaches = storeLock.withPermit(
    ratesLock.withPermit(
      Effect.gen(function* () {
        if (activeOperations > 0) return;
        yield* Effect.promise(() => store.evict());
        rates = new Map();
        ratesFetchedAtMs = null;
        ratesStatus = "unavailable";
      }),
    ),
  );

  const scheduleIdleEviction: Effect.Effect<void> = Effect.gen(function* () {
    if (activeOperations > 0) return;
    yield* cancelIdleEviction;
    const fiber = yield* Effect.sleep(IDLE_CACHE_TTL).pipe(
      Effect.andThen(
        Effect.suspend(() => (activeOperations === 0 ? evictIdleCaches : Effect.void)),
      ),
      Effect.forkIn(serviceScope),
    );
    idleEvictFiber = fiber;
  });

  const withActiveUsage = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        activeOperations += 1;
      }).pipe(Effect.andThen(cancelIdleEviction)),
      () => effect,
      () =>
        Effect.sync(() => {
          activeOperations = Math.max(0, activeOperations - 1);
        }).pipe(
          Effect.andThen(
            Effect.suspend(() => (activeOperations === 0 ? scheduleIdleEviction : Effect.void)),
          ),
        ),
    );

  const pricing = (): UsagePricing => ({
    status: ratesStatus,
    source: LITELLM_RATES_URL,
    fetchedAt:
      ratesFetchedAtMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ratesFetchedAtMs)),
    knownModels: rates.size,
  });

  /**
   * Loads the LiteLLM rate table, preferring a fresh copy and falling back to
   * the on-disk snapshot. With neither, every model reports as unpriced rather
   * than the page failing. `force` refetches inside the TTL so a model that
   * LiteLLM added since the last fetch gets priced now.
   */
  const loadRates = Effect.fn("UsageService.loadRates")(function* (force: boolean) {
    const now = yield* Clock.currentTimeMillis;
    const maxAgeMs = force ? RATES_REFRESH_FLOOR_MS : RATES_TTL_MS;
    if (ratesFetchedAtMs !== null && now - ratesFetchedAtMs < maxAgeMs) return;

    if (ratesFetchedAtMs === null) {
      const fromDisk = yield* fileSystem.readFileString(ratesCachePath).pipe(
        Effect.flatMap((raw) => decodeRatesCache(raw)),
        Effect.catchCause(() => Effect.succeed(null)),
      );
      if (fromDisk !== null) {
        const parsed = parseRateTable(fromDisk.document);
        if (parsed.size > 0) {
          rates = parsed;
          ratesFetchedAtMs = fromDisk.fetchedAtMs;
          ratesStatus = "cached";
          if (now - fromDisk.fetchedAtMs < maxAgeMs) return;
        }
      }
    }

    const fetched = yield* httpClient.get(LITELLM_RATES_URL).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.timeout(10_000),
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (fetched === null) {
      // The refresh failed; whatever we are serving is now past its TTL and
      // must not keep claiming to be fresh.
      if (rates.size > 0) ratesStatus = "cached";
      return;
    }

    const parsed = parseRateTable(fetched);
    if (parsed.size === 0) return;

    rates = parsed;
    ratesFetchedAtMs = now;
    ratesStatus = "fresh";

    yield* encodeRatesCache({ fetchedAtMs: now, document: fetched }).pipe(
      Effect.flatMap((serialized) => fileSystem.writeFileString(ratesCachePath, serialized)),
      Effect.catchCause(() => Effect.void),
    );
  });

  const ensureRates = (force: boolean) => ratesLock.withPermit(loadRates(force));

  const refreshRates = withActiveUsage(ensureRates(true).pipe(Effect.map(pricing))).pipe(
    Effect.withSpan("UsageService.refreshRates"),
  );

  // A settings failure must not silently discard custom rates or transcript homes.
  const readSettings = settingsService.getSettings.pipe(
    Effect.catchCause(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Server settings could not be read.",
          cause: Cause.squash(cause),
        }),
    ),
  );

  /** Resolves the transcript directory for each provider. */
  const resolveTranscriptDirs = Effect.fn("UsageService.resolveTranscriptDirs")(function* (
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
  ) {
    const dirs: Array<{
      provider: UsageProviderKind;
      dir: string;
      volumeId: string;
      fileName?: string;
    }> = [];
    const seen = new Set<string>();
    for (const driver of ["claudeAgent", "codex", "grok"] as const) {
      // Disabled accounts still have history. Explicit default slots replace
      // the legacy settings, just as they do in the provider registry.
      const instances: Array<Pick<ProviderInstanceConfig, "config" | "environment">> =
        Object.values(settings.providerInstances).filter((instance) => instance.driver === driver);
      if (!Object.hasOwn(settings.providerInstances, driver)) {
        instances.push({ config: settings.providers[driver] });
      }
      for (const instance of instances) {
        const environment = mergeProviderInstanceEnvironment(instance.environment, hostEnvironment);
        const provider = driver === "claudeAgent" ? "claude" : driver;
        let homes: readonly string[];
        if (driver === "codex") {
          const decoded = decodeCodexSettings(instance.config ?? {});
          if (Option.isNone(decoded)) continue;
          const config = decoded.value;
          const environmentHome = environment.CODEX_HOME?.trim();
          const layout = yield* resolveCodexHomeLayout(
            !config.homePath.trim() && !config.shadowHomePath.trim() && environmentHome
              ? { ...config, homePath: environmentHome }
              : config,
          );
          homes = [layout.sharedHomePath];
        } else if (driver === "claudeAgent") {
          const decoded = decodeClaudeSettings(instance.config ?? {});
          if (Option.isNone(decoded)) continue;
          const defaultHome =
            environment.CLAUDE_CONFIG_DIR?.trim() || path.join(NodeOS.homedir(), ".claude");
          const accounts = decoded.value.accounts ?? [];
          homes = [decoded.value.homePath, ...accounts.map((account) => account.configDir)].map(
            (configured) => (configured.trim() ? expandHomePath(configured.trim()) : defaultHome),
          );
        } else {
          homes = [
            expandHomePath(environment.GROK_HOME?.trim() || path.join(NodeOS.homedir(), ".grok")),
          ];
        }
        for (const home of homes) {
          const directory = path.resolve(home, provider === "claude" ? "projects" : "sessions");
          const sourceKey = provider + "\0" + directory;
          const previous = store.getSource(sourceKey);
          // Keep canonical paths and source fingerprints stable after root cleanup,
          // including aliases and clients merging pre-cleanup environment summaries.
          const dir = yield* fileSystem
            .realPath(directory)
            .pipe(Effect.orElseSucceed(() => previous?.dir ?? directory));
          const currentVolumeId = yield* Effect.promise(() => readDirectoryVolumeId(dir));
          const hasRetainedHistory = store.hasRetainedHistory(
            provider,
            dir,
            retentionCutoffMs,
            isWithinDirectory,
          );
          // A recreated directory still reports the retained history under its old identity.
          const volumeId =
            previous?.dir === dir && (hasRetainedHistory || !currentVolumeId)
              ? previous.volumeId || currentVolumeId
              : currentVolumeId;
          if (previous?.dir !== dir || previous.volumeId !== volumeId) {
            store.setSource(sourceKey, { dir, volumeId });
          }
          const key = `${provider}\0${dir}`;
          if (seen.has(key)) continue;
          seen.add(key);
          dirs.push({
            provider,
            dir,
            volumeId,
            ...(provider === "grok" ? { fileName: "updates.jsonl" } : {}),
          });
        }
      }
    }
    return dirs;
  });

  /**
   * Loads the persisted scan cache index lazily (and reloads it after idle
   * eviction). Guarded by `storeLock` so concurrent callers await one load.
   */
  const ensureScanCacheLoaded = storeLock.withPermit(Effect.promise(() => store.ensureLoaded()));

  const persistScanCache = Effect.fn("UsageService.persistScanCache")(function* (
    retentionCutoffMs: number,
  ) {
    yield* storeLock.withPermit(
      Effect.gen(function* () {
        // Only prune and compact when no sibling scan is actively reading the
        // file, so concurrent readers never see entries or offsets shift.
        const allowCompact = activeOperations <= 1;
        if (allowCompact) {
          store.prune(retentionCutoffMs);
        }
        yield* Effect.promise(() => store.flush({ allowCompact })).pipe(
          // A cache we cannot write is a slower next start, not a failed read.
          Effect.catchCause(() => Effect.void),
        );
        if (allowCompact) {
          yield* Effect.promise(() => store.releaseReadHandle()).pipe(
            Effect.catchCause(() => Effect.void),
          );
        }
      }),
    );
  });

  /**
   * Syncs one live transcript against the disk-backed scan cache.
   *
   * Unchanged files return immediately without reading any payload from disk.
   * A file that only grew reads only its own cached entry to resume from the
   * saved parse position, then stages the updated entry for delta flush.
   */
  const syncFileEntry = (
    filePath: string,
    size: number,
    mtimeMs: number,
    provider: UsageProviderKind,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const cachedMeta = store.getMeta(filePath);
      // Provider is part of the identity: if both providers were ever pointed
      // at one directory, a hit parsed by the other parser must not be reused.
      if (
        cachedMeta !== undefined &&
        cachedMeta.size === size &&
        cachedMeta.mtimeMs === mtimeMs &&
        cachedMeta.provider === provider
      ) {
        return;
      }

      // Only a strictly grown file may resume. Same size with a new mtime, or
      // a shrunken file, means rewritten content; re-parse it whole.
      const cached =
        cachedMeta !== undefined && cachedMeta.provider === provider && size > cachedMeta.size
          ? yield* storeLock.withPermit(Effect.promise(() => store.readEntry(filePath)))
          : null;
      const resumeFrom = cached?.position;

      const parsed = yield* Effect.promise(() =>
        readTranscriptRecords(filePath, provider, resumeFrom),
      );
      // A read failure is not an empty transcript: caching it under this
      // (size, mtime) would silently drop the file's usage until it changes.
      if (parsed === null) return;

      // Stored already de-duplicated within the file, which is 99% of all
      // duplicates. The aggregator still runs the cross-file dedupe pass. One
      // seen set spans the cached base, the new lines, and the tail so a
      // resumed parse dedupes exactly like a full one.
      const base = parsed.resumed && cached !== null ? cached.records : [];
      const seen = new Set<string>();
      const records = dedupeWithinFile([...base, ...parsed.records], seen);
      const tailRecords = dedupeWithinFile(parsed.tailRecords, seen);

      store.stageFile(filePath, {
        size,
        mtimeMs,
        provider,
        records,
        tailRecords,
        position: parsed.position,
      });
    });

  /** Lightweight per-directory walk result; records stay out of memory until streamed. */
  interface ScannedDirMeta {
    readonly provider: UsageProviderKind;
    readonly dir: string;
    readonly volumeId: string;
    /** Live transcript file paths, or `null` when the directory does not exist. */
    readonly livePaths: readonly string[] | null;
  }

  const collectDirs = Effect.fn("UsageService.collectDirs")(function* (
    windowStartMs: number,
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
  ) {
    // The home resolvers ask for `Path` themselves; satisfy them from the
    // instance we already hold so the scan stays context-free.
    const dirs = yield* resolveTranscriptDirs(settings, retentionCutoffMs).pipe(
      Effect.provideService(Path.Path, path),
    );
    const scanned: ScannedDirMeta[] = [];
    for (const { provider, dir, volumeId, fileName } of dirs) {
      const exists = yield* fileSystem
        .exists(dir)
        .pipe(Effect.catchCause(() => Effect.succeed(false)));
      if (!exists) {
        scanned.push({ provider, dir, volumeId, livePaths: null });
        continue;
      }
      const files = yield* Effect.promise(() =>
        listTranscriptFiles(dir, windowStartMs, fileName === undefined ? undefined : { fileName }),
      );
      const livePaths: string[] = [];
      for (const file of files) {
        yield* syncFileEntry(file.path, file.size, file.mtimeMs, provider);
        livePaths.push(file.path);
      }
      scanned.push({ provider, dir, volumeId, livePaths });
    }
    return scanned;
  });

  const scanSummary = Effect.fn("UsageService.scanSummary")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
  ) {
    if (input.sinceDay > input.untilDay) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
      });
    }

    let hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number } | null = null;
    if (input.resolution === "hour") {
      const sinceTime =
        input.sinceTime === undefined ? Option.none() : DateTime.make(input.sinceTime);
      const untilTime =
        input.untilTime === undefined ? Option.none() : DateTime.make(input.untilTime);
      if (Option.isNone(sinceTime) || Option.isNone(untilTime)) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage requires valid sinceTime and untilTime instants",
        });
      }
      const sinceTimeMs = DateTime.toEpochMillis(sinceTime.value);
      const untilTimeMs = DateTime.toEpochMillis(untilTime.value);
      const durationMs = untilTimeMs - sinceTimeMs;
      if (durationMs <= 0 || durationMs > MAX_HOURLY_WINDOW_MS) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage window must be greater than zero and at most 24 hours",
        });
      }
      hourlyWindow = { sinceTimeMs, untilTimeMs };
    }

    const windowStart = DateTime.make(`${input.sinceDay}T00:00:00Z`);
    if (Option.isNone(windowStart)) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is not a valid date`,
      });
    }
    const windowEnd = DateTime.make(`${input.untilDay}T00:00:00Z`);
    if (Option.isNone(windowEnd)) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `untilDay '${input.untilDay}' is not a valid date`,
      });
    }

    const sinceDayUtcMs = DateTime.toEpochMillis(windowStart.value);
    const untilDayUtcMs = DateTime.toEpochMillis(windowEnd.value);
    const queryLowerBoundMs =
      hourlyWindow !== null ? hourlyWindow.sinceTimeMs : sinceDayUtcMs - DAY_QUERY_LOWER_MARGIN_MS;
    const queryUpperBoundMs =
      hourlyWindow !== null ? hourlyWindow.untilTimeMs : untilDayUtcMs + DAY_QUERY_UPPER_MARGIN_MS;
    const windowStartMs = (hourlyWindow?.sinceTimeMs ?? sinceDayUtcMs) - MTIME_SLACK_MS;

    return yield* withActiveUsage(
      Effect.gen(function* () {
        const startedAtMs = yield* Clock.currentTimeMillis;
        yield* ensureScanCacheLoaded;

        const hostId = NodeOS.hostname();
        const retentionCutoffMs = startedAtMs - CACHE_RETENTION_DAYS * 24 * 60 * 60 * 1000;

        // Pricing only matters once records are aggregated, so the rate table
        // loads while transcripts stream instead of gating them: a cold rates
        // fetch on a slow network no longer delays the scan by its own timeout.
        const [, scannedDirs] = yield* Effect.all(
          [ensureRates(false), collectDirs(windowStartMs, settings, retentionCutoffMs)],
          { concurrency: 2 },
        );

        const aggregator = new UsageAggregator({
          timeZone: input.timeZone,
          sinceDay: input.sinceDay,
          untilDay: input.untilDay,
          resolution: input.resolution ?? "day",
          ...hourlyWindow,
          rates,
          priceOverrides: createOverrideRateTable(settings.usagePriceOverrides),
        });

        const sources: UsageSource[] = [];

        for (const { provider, dir, volumeId, livePaths } of scannedDirs) {
          const livePathSet = new Set(livePaths ?? []);
          // Cleanup may remove transcripts, but the usage we already saved still
          // contributes to this source. Keep the normal aggregation and dedupe path.
          const retainedPaths = store.listRetainedPaths(
            provider,
            dir,
            retentionCutoffMs,
            livePathSet,
            isWithinDirectory,
          );
          const allPaths = livePaths === null ? retainedPaths : [...livePaths, ...retainedPaths];

          let scannedFiles = 0;
          let skippedFiles = 0;
          // Distinct per directory. Buckets carry per-cell session counts, but a
          // session spans days and models, so clients total this figure instead.
          const sessionIds = new Set<string>();

          for (const filePath of allPaths) {
            const meta = store.getMeta(filePath);
            if (meta === undefined || meta.provider !== provider || meta.recordCount === 0) {
              skippedFiles += 1;
              continue;
            }
            scannedFiles += 1;

            // Skip reading payloads from disk when every record in the file
            // falls strictly outside the timezone-safe bounding window.
            if (meta.minTimestampMs !== null && meta.maxTimestampMs !== null) {
              const strictlyBefore = meta.maxTimestampMs < queryLowerBoundMs;
              const strictlyAfter =
                hourlyWindow !== null
                  ? meta.minTimestampMs >= queryUpperBoundMs
                  : meta.minTimestampMs > queryUpperBoundMs;
              if (strictlyBefore || strictlyAfter) {
                continue;
              }
            }

            const records = yield* storeLock.withPermit(
              Effect.promise(() => store.readRecords(filePath)),
            );
            if (records === null || records.length === 0) continue;

            const codexEventOccurrences = new Map<string, number>();
            for (const record of records) {
              if (
                record.timestampMs < queryLowerBoundMs ||
                (hourlyWindow !== null
                  ? record.timestampMs >= queryUpperBoundMs
                  : record.timestampMs > queryUpperBoundMs)
              ) {
                continue;
              }
              let usageRecord = record;
              if (record.provider === "codex" && record.sessionId.length > 0) {
                // Match moved rollout copies without collapsing repeated equal events
                // within one rollout (timestamps can have only second precision).
                const key = buildCodexDedupeBaseKey(record);
                const occurrence = (codexEventOccurrences.get(key) ?? 0) + 1;
                codexEventOccurrences.set(key, occurrence);
                usageRecord = { ...record, dedupeKey: `${key}:${occurrence}` };
              }
              // Only sessions contributing in-window count; the mtime slack can
              // admit boundary files whose records fall outside the range.
              if (aggregator.add(usageRecord) && record.sessionId.length > 0) {
                sessionIds.add(record.sessionId);
              }
            }
          }

          sources.push({
            fingerprint: { hostId, provider, resolvedHomePath: dir, volumeId },
            // Clients exclude missing sources, so saved records remain an available source.
            status: livePaths === null && scannedFiles === 0 ? "missing" : "ok",
            scannedFiles,
            skippedFiles,
            malformedRecords: 0,
            distinctSessions: sessionIds.size,
            message: livePaths === null ? "No transcript directory on this environment." : null,
          });
        }

        yield* persistScanCache(retentionCutoffMs);

        const aggregated = aggregator.finish();
        const readAt = yield* DateTime.now;
        const finishedAtMs = yield* Clock.currentTimeMillis;

        return {
          contractVersion: USAGE_CONTRACT_VERSION,
          readAt: DateTime.formatIso(readAt),
          timeZone: input.timeZone,
          sinceDay: input.sinceDay,
          untilDay: input.untilDay,
          buckets: aggregated.buckets,
          sources,
          pricing: pricing(),
          scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
        } satisfies UsageSummary;
      }),
    );
  });

  /**
   * In-flight scans by window and custom prices, so concurrent identical requests (the usage
   * page open on two clients at once) share one scan instead of racing over
   * the same corpus twice.
   */
  const inflightScans = new Map<string, Deferred.Deferred<UsageSummary, UsageReadError>>();

  const scanKey = (
    input: UsageSummaryInput,
    priceOverrides: ServerSettingsValue["usagePriceOverrides"],
  ): string =>
    JSON.stringify([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.sinceTime ?? null,
      input.untilTime ?? null,
      priceOverrides,
    ]);

  const readSummary = Effect.fn("UsageService.readSummary")(function* (input: UsageSummaryInput) {
    const settings = yield* readSettings;
    const key = scanKey(input, settings.usagePriceOverrides);
    const deferred = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const existing = inflightScans.get(key);
        if (existing !== undefined) return existing;

        // Enrollment and detached-fiber creation must be atomic. Otherwise a
        // canceled first caller can leave a Deferred with no scan to finish it.
        const created = Deferred.makeUnsafe<UsageSummary, UsageReadError>();
        inflightScans.set(key, created);
        // Detached so one departing client cannot tear the scan out from under
        // the fibers awaiting it; a finished scan warms the cache either way.
        yield* scanSummary(input, settings).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => inflightScans.delete(key)).pipe(
              Effect.andThen(Deferred.done(created, exit)),
            ),
          ),
          Effect.forkDetach,
        );
        return created;
      }),
    );
    // Waiting stays interruptible. The detached scan continues for other
    // callers and still warms the cache if this caller leaves.
    return yield* Deferred.await(deferred);
  });

  return { readSummary, refreshRates } as const;
});

export const layer = Layer.effect(UsageService, make);
