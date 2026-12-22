import {
  answerError,
  answerInstructions,
  answerPrompt,
  type CoordinatorAnswerInput,
} from "./CoordinatorAnswer.ts";
import { readClaudePlanOwner } from "../claudePlans/owner.ts";
/**
 * ClaudeTextGeneration – Text generation layer using the Claude CLI.
 *
 * Implements the same TextGeneration service contract as CodexTextGeneration but
 * delegates to the `claude` CLI (`claude -p`) with structured JSON output
 * instead of the `codex exec` CLI.
 *
 * @module ClaudeTextGeneration
 */
import * as Path from "effect/Path";
import { ServerConfig } from "../config.ts";
import { ClaudePlanChoiceStore } from "../claudePlans/choiceStore.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import { type ClaudeSettings, type ModelSelection } from "@cp/contracts";
import { sanitizeBranchFragment, sanitizeFeatureBranchName } from "@cp/shared/git";
import { resolveSpawnCommand } from "@cp/shared/shell";

import { TextGenerationError } from "@cp/contracts";
import * as TextGeneration from "./TextGeneration.ts";
import {
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildPrContentPrompt,
  buildThreadTitlePrompt,
} from "./TextGenerationPrompts.ts";
import {
  normalizeCliError,
  sanitizeCommitSubject,
  sanitizePrTitle,
  sanitizeThreadTitle,
  toJsonSchemaObject,
} from "./TextGenerationUtils.ts";
import { getModelSelectionStringOptionValue, getProviderOptionDescriptors } from "@cp/shared/model";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  type ClaudeModelCatalog,
  getClaudeCatalogModelCapabilities,
  isClaudeCatalogUltracodeEffort,
  normalizeClaudeCatalogEffort,
  resolveClaudeCatalogApiModelId,
  resolveClaudeCatalogEffort,
  resolveClaudeModelSlug,
  scopeClaudeModelCatalog,
} from "../provider/ClaudeModelCatalog.ts";
import { makeClaudeEnvironment } from "../provider/Drivers/ClaudeHome.ts";

const CLAUDE_TIMEOUT_MS = 180_000;

/**
 * Schema for the wrapper JSON returned by `claude -p --output-format json`.
 * Verbose mode wraps the result in an array of conversation messages.
 */
const ClaudeOutputEnvelope = Schema.Struct({
  structured_output: Schema.Unknown,
});
const ClaudeOutputMessage = Schema.Struct({
  type: Schema.String,
  structured_output: Schema.optionalKey(Schema.Unknown),
});
const isClaudeOutputEnvelope = Schema.is(ClaudeOutputEnvelope);

const isTextGenerationError = Schema.is(TextGenerationError);
const decodeIsolatedAnswer = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("result"),
      subtype: Schema.Literal("success"),
      is_error: Schema.Literal(false),
      result: Schema.String,
    }),
  ),
);
const decodeIsolatedFailure = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("result"),
      is_error: Schema.Literal(true),
      result: Schema.String,
    }),
  ),
);

const plainWords = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * The CLI's own short error, safe to record. Response bodies, credentials, addresses and paths
 * are removed, and a message that repeats any of the supplied text is left out.
 */
function isolatedFailureReason(stdout: string, supplied: string): string | undefined {
  const failure = decodeIsolatedFailure(stdout);
  if (Option.isNone(failure)) return undefined;
  const reason = (failure.value.result.trim().split(/[\r\n{]/, 1)[0] ?? "")
    .replace(/https?:\/\/\S+|\S+@\S+|(?:~|\.{1,2}|[a-z]:)?[\\/][^\s\\/]+[\\/]\S*/gi, "[removed]")
    .replace(
      /\b(?:bearer|authorization|token|key|secret|password)\b\s*[:=]?\s*\S*\d\S*/gi,
      "[removed]",
    )
    .replace(/\bsk-\S+|[\w-]{20,}/g, "[removed]")
    .trim()
    .slice(0, 160);
  const words = plainWords(reason);
  const source = ` ${plainWords(supplied).join(" ")} `;
  const repeats = words.some(
    (_, index) =>
      index + 5 <= words.length && source.includes(` ${words.slice(index, index + 5).join(" ")} `),
  );
  return reason && !repeats ? reason : undefined;
}
const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeClaudeOutput = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Union([ClaudeOutputEnvelope, Schema.Array(ClaudeOutputMessage)])),
);

// Most of an update is the model reasoning about wording. Turning that off
// invents news for quiet reports, so this only keeps it short.
const STATUS_CUE =
  "Decide quickly whether there is news. Then write the JSON straight away, with no drafts.";

export const makeClaudeTextGeneration = Effect.fn("makeClaudeTextGeneration")(function* (
  claudeSettings: ClaudeSettings,
  environment?: NodeJS.ProcessEnv,
  modelCatalog: Effect.Effect<ClaudeModelCatalog> = Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
) {
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const server = yield* Effect.serviceOption(ServerConfig);
  const path = yield* Path.Path;
  const defaultEnvironment = yield* makeClaudeEnvironment(claudeSettings, environment);
  const scopedModelCatalog = modelCatalog.pipe(
    Effect.map((catalog) => scopeClaudeModelCatalog(catalog, claudeSettings.customModels)),
  );

  const readStreamAsString = <E>(
    operation: string,
    stream: Stream.Stream<Uint8Array, E>,
  ): Effect.Effect<string, TextGenerationError> =>
    stream.pipe(
      Stream.decodeText(),
      Stream.runFold(
        () => "",
        (acc, chunk) => acc + chunk,
      ),
      Effect.mapError((cause) =>
        normalizeCliError("claude", operation, cause, "Failed to collect process output"),
      ),
    );

  const encodeJsonForOperation = (
    operation:
      | "generateCommitMessage"
      | "generatePrContent"
      | "generateBranchName"
      | "generateThreadTitle",
    value: unknown,
    detail: string,
  ): Effect.Effect<string, TextGenerationError> =>
    encodeJsonString(value).pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail,
            cause,
          }),
      ),
    );

  const resolveEnvironment = Effect.fnUntraced(function* (
    operation: string,
    modelSelection: ModelSelection,
  ) {
    let claudeEnvironment = defaultEnvironment;
    if (claudeSettings.accounts?.length) {
      if (Option.isNone(server))
        return yield* new TextGenerationError({
          operation,
          detail: "Cannot resolve Claude account for this thread.",
        });
      const owner =
        (yield* readClaudePlanOwner(fileSystem, server.value.settingsPath).pipe(
          Effect.mapError(
            () => new TextGenerationError({ operation, detail: "Cannot read Claude plan owner." }),
          ),
        )) ??
        (yield* fileSystem
          .readFileString(server.value.environmentIdPath)
          .pipe(
            Effect.mapError(
              () => new TextGenerationError({ operation, detail: "Missing environment identity." }),
            ),
          )).trim();
      const selected = yield* Effect.try({
        try: () => {
          const store = new ClaudePlanChoiceStore(
            path.join(server.value.stateDir, "claude-plan-choices.sqlite"),
          );
          try {
            return store.get(owner, modelSelection.instanceId).accountId;
          } finally {
            store.close();
          }
        },
        catch: () =>
          new TextGenerationError({ operation, detail: "Could not read Claude plan choice." }),
      });
      const account = claudeSettings.accounts.find((entry) => entry.id === selected);
      if ((selected || operation === "generateCoordinatorAnswer") && !account)
        return yield* new TextGenerationError({
          operation,
          detail: "Selected Claude account is unavailable.",
        });
      if (account)
        claudeEnvironment = yield* makeClaudeEnvironment(
          { homePath: account.configDir },
          environment,
        ).pipe(Effect.provideService(Path.Path, path));
    }
    return claudeEnvironment;
  });

  const generateCoordinatorAnswer = Effect.fn("ClaudeTextGeneration.generateCoordinatorAnswer")(
    function* (
      input: CoordinatorAnswerInput | TextGeneration.StatusInput,
      onAnswer?: (answer: string) => Effect.Effect<unknown>,
    ) {
      const supplied = "prompt" in input ? input.prompt : yield* answerPrompt(input);
      const source = yield* resolveEnvironment("generateCoordinatorAnswer", input.modelSelection);
      if (
        source.ANTHROPIC_API_KEY ||
        source.ANTHROPIC_AUTH_TOKEN ||
        source.CLAUDE_CODE_OAUTH_TOKEN ||
        source.ANTHROPIC_BASE_URL ||
        source.CLAUDE_CODE_USE_BEDROCK ||
        source.CLAUDE_CODE_USE_VERTEX ||
        source.CLAUDE_CODE_USE_FOUNDRY ||
        claudeSettings.launchArgs.trim()
      ) {
        return yield* answerError(
          "Cannot isolate this Claude configuration without changing account.",
        );
      }
      const instructions = "instructions" in input ? input.instructions : answerInstructions;
      const env = {
        HOME: source.HOME,
        PATH: source.PATH,
        // macOS files the Claude sign-in in the Keychain under this name.
        USER: source.USER,
        CLAUDE_CONFIG_DIR: source.CLAUDE_CONFIG_DIR,
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
        CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
      };
      const catalog = yield* scopedModelCatalog;
      const model = resolveClaudeCatalogApiModelId(catalog, input.modelSelection);
      const effort = normalizeClaudeCatalogEffort(
        catalog,
        resolveClaudeCatalogEffort(
          catalog,
          input.modelSelection.model,
          getModelSelectionStringOptionValue(input.modelSelection, "effort"),
        ),
        input.modelSelection.model,
      );
      const prompt = "instructions" in input ? `${supplied}\n\n${STATUS_CUE}` : supplied;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cp-answer-" });
      const command = yield* resolveSpawnCommand(
        claudeSettings.binaryPath || "claude",
        [
          "-p",
          "--model",
          model,
          ...(effort ? ["--effort", effort] : []),
          "--output-format",
          "json",
          "--no-session-persistence",
          "--setting-sources",
          "",
          "--settings",
          '{"disableAllHooks":true}',
          "--system-prompt",
          instructions,
          "--tools",
          "",
          "--disable-slash-commands",
          "--strict-mcp-config",
          "--permission-mode",
          "dontAsk",
        ],
        { env },
      );
      if (command.shell) return yield* answerError("Claude requires a direct executable.");
      const child = yield* commandSpawner.spawn(
        ChildProcess.make(command.command, command.args, {
          cwd,
          env,
          extendEnv: false,
          shell: false,
          stdin: { stream: Stream.encodeText(Stream.make(prompt)) },
          stderr: "ignore",
        }),
      );
      const reportAnswer = (text: string) =>
        onAnswer && text.endsWith("\n")
          ? decodeIsolatedAnswer(text).pipe(
              Effect.flatMap(({ result }) => onAnswer(result)),
              Effect.ignore,
              Effect.as(text),
            )
          : Effect.succeed(text);
      const [code, stdout] = yield* Effect.all(
        [
          child.exitCode,
          child.stdout.pipe(
            Stream.decodeText(),
            Stream.runFoldEffect(
              () => "",
              (text, chunk) =>
                text.length + chunk.length > 128_000
                  ? Effect.fail(answerError("Claude response exceeds the limit."))
                  : reportAnswer(text + chunk),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );
      const reason = isolatedFailureReason(stdout, instructions + "\n" + prompt);
      if (code !== 0 || reason) {
        return yield* answerError(
          `Claude could not produce an isolated answer (exit code ${code})${reason ? `: ${reason}` : "."}`,
        );
      }
      const response = yield* decodeIsolatedAnswer(stdout);
      return response.result;
    },
    Effect.scoped,
    Effect.timeout("90 seconds"),
    Effect.mapError((error) =>
      isTextGenerationError(error)
        ? error
        : answerError("Claude isolated generation timed out, failed or returned invalid output."),
    ),
  );

  /**
   * Spawn the Claude CLI with structured JSON output and return the parsed,
   * schema-validated result.
   */
  const runClaudeJson = Effect.fn("runClaudeJson")(function* <S extends Schema.Top>({
    operation,
    cwd,
    prompt,
    outputSchemaJson,
    modelSelection,
  }: {
    operation:
      | "generateCommitMessage"
      | "generatePrContent"
      | "generateBranchName"
      | "generateThreadTitle";
    cwd: string;
    prompt: string;
    outputSchemaJson: S;
    modelSelection: ModelSelection;
  }): Effect.fn.Return<S["Type"], TextGenerationError, S["DecodingServices"]> {
    const claudeEnvironment = yield* resolveEnvironment(operation, modelSelection);
    const catalog = yield* scopedModelCatalog;
    const resolvedModelSelection = {
      ...modelSelection,
      model: resolveClaudeModelSlug(catalog, modelSelection.model),
    };
    const jsonSchemaStr = yield* encodeJsonForOperation(
      operation,
      toJsonSchemaObject(outputSchemaJson),
      "Failed to encode structured output schema.",
    );
    const caps = getClaudeCatalogModelCapabilities(catalog, resolvedModelSelection.model);
    const descriptors = getProviderOptionDescriptors({
      caps,
      selections: resolvedModelSelection.options,
    });
    const findDescriptor = (id: string) => descriptors.find((descriptor) => descriptor.id === id);
    const rawEffortSelection = getModelSelectionStringOptionValue(resolvedModelSelection, "effort");
    const resolvedEffort = resolveClaudeCatalogEffort(
      catalog,
      resolvedModelSelection.model,
      rawEffortSelection,
    );
    const cliEffort = normalizeClaudeCatalogEffort(
      catalog,
      resolvedEffort,
      resolvedModelSelection.model,
    );
    const ultracode = isClaudeCatalogUltracodeEffort(resolvedEffort);
    const thinkingDescriptor = findDescriptor("thinking");
    const fastModeDescriptor = findDescriptor("fastMode");
    const thinking =
      thinkingDescriptor?.type === "boolean" ? thinkingDescriptor.currentValue : undefined;
    const fastMode =
      fastModeDescriptor?.type === "boolean" ? fastModeDescriptor.currentValue : undefined;
    const settings = {
      disableAllHooks: true,
      ...(typeof thinking === "boolean" ? { alwaysThinkingEnabled: thinking } : {}),
      ...(fastMode ? { fastMode: true } : {}),
      ...(ultracode ? { ultracode: true } : {}),
    };
    const settingsJson = yield* encodeJsonForOperation(
      operation,
      settings,
      "Failed to encode Claude CLI settings.",
    );

    const runClaudeCommand = Effect.fn("runClaudeJson.runClaudeCommand")(function* () {
      // Titles need only the supplied prompt, not configuration from the checkout.
      const workingDirectory =
        operation === "generateThreadTitle"
          ? yield* fileSystem
              .makeTempDirectoryScoped({ prefix: "t3code-claude-title-" })
              .pipe(
                Effect.mapError((cause) =>
                  normalizeCliError("claude", operation, cause, "Failed to create title directory"),
                ),
              )
          : cwd;
      const spawnCommand = yield* resolveSpawnCommand(
        claudeSettings.binaryPath || "claude",
        [
          "-p",
          "--output-format",
          "json",
          "--json-schema",
          jsonSchemaStr,
          "--model",
          resolveClaudeCatalogApiModelId(catalog, resolvedModelSelection),
          ...(cliEffort ? ["--effort", cliEffort] : []),
          "--settings",
          settingsJson,
          // Metadata prompts need no executable capabilities, even when they contain a skill name.
          "--tools",
          "",
          "--disable-slash-commands",
          "--strict-mcp-config",
          "--permission-mode",
          "dontAsk",
        ],
        { env: claudeEnvironment },
      );
      const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: claudeEnvironment,
        cwd: workingDirectory,
        shell: spawnCommand.shell,
        stdin: {
          stream: Stream.encodeText(Stream.make(prompt)),
        },
      });

      const child = yield* commandSpawner
        .spawn(command)
        .pipe(
          Effect.mapError((cause) =>
            normalizeCliError("claude", operation, cause, "Failed to spawn Claude CLI process"),
          ),
        );

      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          readStreamAsString(operation, child.stdout),
          readStreamAsString(operation, child.stderr),
          child.exitCode.pipe(
            Effect.mapError((cause) =>
              normalizeCliError("claude", operation, cause, "Failed to read Claude CLI exit code"),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );

      if (exitCode !== 0) {
        const stderrDetail = stderr.trim();
        const stdoutDetail = stdout.trim();
        const detail = stderrDetail.length > 0 ? stderrDetail : stdoutDetail;
        return yield* new TextGenerationError({
          operation,
          detail:
            detail.length > 0
              ? `Claude CLI command failed: ${detail}`
              : `Claude CLI command failed with code ${exitCode}.`,
        });
      }

      return stdout;
    });

    const rawStdout = yield* runClaudeCommand().pipe(
      Effect.scoped,
      Effect.timeoutOption(CLAUDE_TIMEOUT_MS),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new TextGenerationError({ operation, detail: "Claude CLI request timed out." }),
            ),
          onSome: (value) => Effect.succeed(value),
        }),
      ),
    );

    const output = yield* decodeClaudeOutput(rawStdout).pipe(
      Effect.catchTags({
        SchemaError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation,
              detail: "Claude CLI returned unexpected output format.",
              cause,
            }),
          ),
      }),
    );
    const envelope = isClaudeOutputEnvelope(output)
      ? output
      : output.findLast((message) => message.type === "result");

    const decodeOutput = Schema.decodeEffect(outputSchemaJson);
    return yield* decodeOutput(envelope?.structured_output).pipe(
      Effect.catchTags({
        SchemaError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation,
              detail: "Claude returned invalid structured output.",
              cause,
            }),
          ),
      }),
    );
  });

  // ---------------------------------------------------------------------------
  // TextGeneration service methods
  // ---------------------------------------------------------------------------

  const generateCommitMessage: TextGeneration.TextGeneration["Service"]["generateCommitMessage"] =
    Effect.fn("ClaudeTextGeneration.generateCommitMessage")(function* (input) {
      const { prompt, outputSchema } = buildCommitMessagePrompt({
        branch: input.branch,
        stagedSummary: input.stagedSummary,
        stagedPatch: input.stagedPatch,
        includeBranch: input.includeBranch === true,
        policy: input.policy,
      });

      const generated = yield* runClaudeJson({
        operation: "generateCommitMessage",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        modelSelection: input.modelSelection,
      });

      return {
        subject: sanitizeCommitSubject(generated.subject),
        body: generated.body.trim(),
        ...("branch" in generated && typeof generated.branch === "string"
          ? { branch: sanitizeFeatureBranchName(generated.branch) }
          : {}),
      };
    });

  const generatePrContent: TextGeneration.TextGeneration["Service"]["generatePrContent"] =
    Effect.fn("ClaudeTextGeneration.generatePrContent")(function* (input) {
      const { prompt, outputSchema } = buildPrContentPrompt({
        baseBranch: input.baseBranch,
        headBranch: input.headBranch,
        commitSummary: input.commitSummary,
        diffSummary: input.diffSummary,
        diffPatch: input.diffPatch,
        policy: input.policy,
        changeRequestTemplate: input.changeRequestTemplate,
      });

      const generated = yield* runClaudeJson({
        operation: "generatePrContent",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        modelSelection: input.modelSelection,
      });

      return {
        title: sanitizePrTitle(generated.title),
        body: generated.body.trim(),
      };
    });

  const generateBranchName: TextGeneration.TextGeneration["Service"]["generateBranchName"] =
    Effect.fn("ClaudeTextGeneration.generateBranchName")(function* (input) {
      const { prompt, outputSchema } = buildBranchNamePrompt({
        message: input.message,
        attachments: input.attachments,
      });

      const generated = yield* runClaudeJson({
        operation: "generateBranchName",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        modelSelection: input.modelSelection,
      });

      return {
        branch: sanitizeBranchFragment(generated.branch),
      };
    });

  const generateThreadTitle: TextGeneration.TextGeneration["Service"]["generateThreadTitle"] =
    Effect.fn("ClaudeTextGeneration.generateThreadTitle")(function* (input) {
      const { prompt, outputSchema } = buildThreadTitlePrompt({
        message: input.message,
        previousTitle: input.previousTitle,
        linkedContext: input.linkedContext,
        attachments: input.attachments,
      });

      const generated = yield* runClaudeJson({
        operation: "generateThreadTitle",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        modelSelection: input.modelSelection,
      });

      return {
        title: sanitizeThreadTitle(generated.title),
        ...(generated.needsRefinement ? { needsRefinement: true } : {}),
      };
    });

  return {
    openStatusProvider: Effect.map(Effect.scope, (scope) => ({
      open: (input: TextGeneration.StatusInput) =>
        Effect.succeed({
          // The CLI spends about half a second closing after it has answered.
          // The line is written meanwhile, and the CLI still ends by itself.
          generate: Effect.fnUntraced(function* (prompt: string) {
            const answered = yield* Deferred.make<string>();
            const cli = yield* generateCoordinatorAnswer({ ...input, prompt }, (answer) =>
              Deferred.succeed(answered, answer),
            ).pipe(Effect.forkIn(scope));
            return yield* Deferred.await(answered).pipe(
              Effect.raceFirst(Fiber.join(cli)),
              Effect.onInterrupt(() => Fiber.interrupt(cli)),
            );
          }),
          close: Effect.void,
        }),
    })),
    generateCoordinatorAnswer,
    generateCommitMessage,
    generatePrContent,
    generateBranchName,
    generateThreadTitle,
  } satisfies TextGeneration.TextGeneration["Service"];
});
