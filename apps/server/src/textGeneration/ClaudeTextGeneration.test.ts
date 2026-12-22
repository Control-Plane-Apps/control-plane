import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ClaudeSettings, ProviderInstanceId } from "@cp/contracts";
import { HostProcessPlatform, isHostWindows } from "@cp/shared/hostProcess";
import * as TestClock from "effect/testing/TestClock";
import { createModelSelection } from "@cp/shared/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/unstable/process";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import {
  SYNTHETIC_CLAUDE_CAPABLE_MODEL,
  SYNTHETIC_CLAUDE_COLLIDING_ALIAS,
  SYNTHETIC_CLAUDE_MODEL_CATALOG,
  SYNTHETIC_CLAUDE_STANDARD_MODEL,
  SYNTHETIC_CLAUDE_THINKING_MODEL,
} from "../provider/ClaudeModelCatalog.testFixtures.ts";
import * as TextGeneration from "./TextGeneration.ts";
import { sanitizeThreadTitle } from "./TextGenerationUtils.ts";
import { makeClaudeTextGeneration } from "./ClaudeTextGeneration.ts";
import { writeFakeCli } from "../testUtils/fakeCli.ts";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const ClaudeTextGenerationTestLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "cp-claude-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

// The stub behaviour lives in Node so the same implementation runs on Windows,
// where a shebang file is not executable and would fall through to the real
// Claude CLI on PATH; `writeFakeCli` picks the launcher shape per host.
function makeFakeClaudeBinary(dir: string) {
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const platform = yield* HostProcessPlatform;
    const binDir = path.join(dir, "bin");
    writeFakeCli({
      directory: binDir,
      name: "claude",
      platform,
      source: [
        "const argv = process.argv.slice(2);",
        'const args = argv.join(" ");',
        'const { realpathSync } = await import("node:fs");',
        "",
        "function fail(message, code) {",
        '  process.stderr.write(message + "\\n");',
        "  process.exit(code);",
        "}",
        "",
        'const permissionIndex = argv.indexOf("--permission-mode");',
        'if (permissionIndex === -1 || argv[permissionIndex + 1] !== "dontAsk") {',
        '  fail("text generation must deny permission prompts", 12);',
        "}",
        'const toolsIndex = argv.indexOf("--tools");',
        'if (toolsIndex === -1 || argv[toolsIndex + 1] !== "") {',
        '  fail("text generation must receive an explicit empty tool set", 6);',
        "}",
        'if (argv.includes("--dangerously-skip-permissions")) {',
        '  fail("text generation must not bypass permissions", 7);',
        "}",
        'if (!argv.includes("--disable-slash-commands")) {',
        '  fail("text generation must disable skills", 8);',
        "}",
        'if (!argv.includes("--strict-mcp-config")) {',
        '  fail("text generation must not load configured MCP servers", 9);',
        "}",
        'const settingsIndex = argv.indexOf("--settings");',
        "if (settingsIndex === -1 || JSON.parse(argv[settingsIndex + 1]).disableAllHooks !== true) {",
        '  fail("text generation must disable hooks", 10);',
        "}",
        "const cwdMustNotBe = process.env.CP_FAKE_CLAUDE_CWD_MUST_NOT_BE;",
        "if (cwdMustNotBe && realpathSync(process.cwd()) === realpathSync(cwdMustNotBe)) {",
        '  fail("text generation ran in the project directory", 11);',
        "}",
        "",
        'let stdinContent = "";',
        "if (!process.stdin.isTTY) {",
        "  const chunks = [];",
        "  for await (const chunk of process.stdin) {",
        "    chunks.push(chunk);",
        "  }",
        '  stdinContent = Buffer.concat(chunks).toString("utf8");',
        "}",
        "",
        "const argsMustContain = process.env.CP_FAKE_CLAUDE_ARGS_MUST_CONTAIN;",
        "if (argsMustContain && !args.includes(argsMustContain)) {",
        '  fail("args missing expected content", 2);',
        "}",
        "",
        "const argsMustNotContain = process.env.CP_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN;",
        "if (argsMustNotContain && args.includes(argsMustNotContain)) {",
        '  fail("args contained forbidden content", 3);',
        "}",
        "",
        "const stdinMustContain = process.env.CP_FAKE_CLAUDE_STDIN_MUST_CONTAIN;",
        "if (stdinMustContain && !stdinContent.includes(stdinMustContain)) {",
        '  fail("stdin missing expected content", 4);',
        "}",
        "",
        "const configDirMustBe = process.env.CP_FAKE_CLAUDE_CONFIG_DIR_MUST_BE;",
        "if (configDirMustBe && process.env.CLAUDE_CONFIG_DIR !== configDirMustBe) {",
        '  fail("CLAUDE_CONFIG_DIR was " + (process.env.CLAUDE_CONFIG_DIR ?? ""), 5);',
        "}",
        "",
        "const stderrText = process.env.CP_FAKE_CLAUDE_STDERR;",
        "if (stderrText) {",
        '  process.stderr.write(stderrText + "\\n");',
        "}",
        "",
        'process.stdout.write(process.env.CP_FAKE_CLAUDE_OUTPUT ?? "");',
        "process.exitCode = Number(process.env.CP_FAKE_CLAUDE_EXIT_CODE ?? 0);",
        "",
      ].join("\n"),
    });
    return binDir;
  });
}

function withFakeClaudeEnv<A, E, R>(
  input: {
    output: string;
    exitCode?: number;
    stderr?: string;
    argsMustContain?: string;
    argsMustNotContain?: string;
    stdinMustContain?: string;
    configDirMustBe?: string;
    cwdMustNotBe?: string;
    claudeConfig?: Partial<ClaudeSettings>;
  },
  effectFn: (textGeneration: TextGeneration.TextGeneration["Service"]) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "cp-claude-text-" });
    const binDir = yield* makeFakeClaudeBinary(tempDir);
    const pathDelimiter = (yield* isHostWindows) ? ";" : ":";
    const previousPath = process.env.PATH;
    const previousOutput = process.env.CP_FAKE_CLAUDE_OUTPUT;
    const previousExitCode = process.env.CP_FAKE_CLAUDE_EXIT_CODE;
    const previousStderr = process.env.CP_FAKE_CLAUDE_STDERR;
    const previousArgsMustContain = process.env.CP_FAKE_CLAUDE_ARGS_MUST_CONTAIN;
    const previousArgsMustNotContain = process.env.CP_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN;
    const previousStdinMustContain = process.env.CP_FAKE_CLAUDE_STDIN_MUST_CONTAIN;
    const previousConfigDirMustBe = process.env.CP_FAKE_CLAUDE_CONFIG_DIR_MUST_BE;
    const previousCwdMustNotBe = process.env.CP_FAKE_CLAUDE_CWD_MUST_NOT_BE;

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.env.PATH = `${binDir}${pathDelimiter}${previousPath ?? ""}`;
        process.env.CP_FAKE_CLAUDE_OUTPUT = input.output;

        if (input.exitCode !== undefined) {
          process.env.CP_FAKE_CLAUDE_EXIT_CODE = String(input.exitCode);
        } else {
          delete process.env.CP_FAKE_CLAUDE_EXIT_CODE;
        }

        if (input.stderr !== undefined) {
          process.env.CP_FAKE_CLAUDE_STDERR = input.stderr;
        } else {
          delete process.env.CP_FAKE_CLAUDE_STDERR;
        }

        if (input.argsMustContain !== undefined) {
          process.env.CP_FAKE_CLAUDE_ARGS_MUST_CONTAIN = input.argsMustContain;
        } else {
          delete process.env.CP_FAKE_CLAUDE_ARGS_MUST_CONTAIN;
        }

        if (input.argsMustNotContain !== undefined) {
          process.env.CP_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN = input.argsMustNotContain;
        } else {
          delete process.env.CP_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN;
        }

        if (input.stdinMustContain !== undefined) {
          process.env.CP_FAKE_CLAUDE_STDIN_MUST_CONTAIN = input.stdinMustContain;
        } else {
          delete process.env.CP_FAKE_CLAUDE_STDIN_MUST_CONTAIN;
        }

        if (input.cwdMustNotBe !== undefined) {
          process.env.CP_FAKE_CLAUDE_CWD_MUST_NOT_BE = input.cwdMustNotBe;
        } else {
          delete process.env.CP_FAKE_CLAUDE_CWD_MUST_NOT_BE;
        }

        if (input.configDirMustBe !== undefined) {
          process.env.CP_FAKE_CLAUDE_CONFIG_DIR_MUST_BE = input.configDirMustBe;
        } else {
          delete process.env.CP_FAKE_CLAUDE_CONFIG_DIR_MUST_BE;
        }
      }),
      () =>
        Effect.sync(() => {
          process.env.PATH = previousPath;

          if (previousOutput === undefined) {
            delete process.env.CP_FAKE_CLAUDE_OUTPUT;
          } else {
            process.env.CP_FAKE_CLAUDE_OUTPUT = previousOutput;
          }

          if (previousExitCode === undefined) {
            delete process.env.CP_FAKE_CLAUDE_EXIT_CODE;
          } else {
            process.env.CP_FAKE_CLAUDE_EXIT_CODE = previousExitCode;
          }

          if (previousStderr === undefined) {
            delete process.env.CP_FAKE_CLAUDE_STDERR;
          } else {
            process.env.CP_FAKE_CLAUDE_STDERR = previousStderr;
          }

          if (previousArgsMustContain === undefined) {
            delete process.env.CP_FAKE_CLAUDE_ARGS_MUST_CONTAIN;
          } else {
            process.env.CP_FAKE_CLAUDE_ARGS_MUST_CONTAIN = previousArgsMustContain;
          }

          if (previousArgsMustNotContain === undefined) {
            delete process.env.CP_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN;
          } else {
            process.env.CP_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN = previousArgsMustNotContain;
          }

          if (previousStdinMustContain === undefined) {
            delete process.env.CP_FAKE_CLAUDE_STDIN_MUST_CONTAIN;
          } else {
            process.env.CP_FAKE_CLAUDE_STDIN_MUST_CONTAIN = previousStdinMustContain;
          }

          if (previousCwdMustNotBe === undefined) {
            delete process.env.CP_FAKE_CLAUDE_CWD_MUST_NOT_BE;
          } else {
            process.env.CP_FAKE_CLAUDE_CWD_MUST_NOT_BE = previousCwdMustNotBe;
          }

          if (previousConfigDirMustBe === undefined) {
            delete process.env.CP_FAKE_CLAUDE_CONFIG_DIR_MUST_BE;
          } else {
            process.env.CP_FAKE_CLAUDE_CONFIG_DIR_MUST_BE = previousConfigDirMustBe;
          }
        }),
    );

    const config = decodeClaudeSettings(input.claudeConfig ?? {});
    const textGeneration = yield* makeClaudeTextGeneration(
      config,
      undefined,
      Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
    );
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

it.layer(ClaudeTextGenerationTestLayer)("ClaudeTextGeneration", (it) => {
  it.effect("answers in an isolated process with only the selected account and supplied text", () =>
    Effect.gen(function* () {
      if (yield* isHostWindows) return;
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "answer-fixture-" });
      const binaryPath = writeFakeCli({
        directory: dir,
        name: "answer-fixture",
        source: `
          import { readFileSync } from "node:fs";
          import assert from "node:assert/strict";
          import { dirname } from "node:path";
          const args = process.argv.slice(2);
          const option = name => args[args.indexOf(name) + 1];
          assert.equal(process.env.CLAUDE_CONFIG_DIR, dirname(process.argv[1]));
          assert.notEqual(process.cwd(), process.env.CLAUDE_CONFIG_DIR);
          assert.equal(process.env.CP_MCP_BEARER_TOKEN, undefined);
          assert.equal(process.env.CLAUDE_CODE_SESSION_ID, undefined);
          assert.equal(option("--model"), "claude-test");
          assert.equal(option("--tools"), "");
          assert.equal(option("--setting-sources"), "");
          assert.equal(JSON.parse(option("--settings")).disableAllHooks, true);
          for (const flag of ["--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]) {
            assert(args.includes(flag));
          }
          assert(!args.includes("--resume"));
          assert.equal(JSON.parse(readFileSync(0, "utf8")).question, "What passed?");
          console.log(JSON.stringify({
            type: "result", subtype: "success", is_error: false, result: "The build passed."
          }));
        `,
      });
      const service = yield* makeClaudeTextGeneration(
        decodeClaudeSettings({ binaryPath, homePath: dir }),
        {
          PATH: process.env.PATH,
          HOME: dir,
          CLAUDE_CODE_SESSION_ID: "unrelated",
          CP_MCP_BEARER_TOKEN: "fixture",
        },
      );
      const answer = yield* service.generateCoordinatorAnswer({
        modelSelection: createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-test"),
        frozenPublication: "Building.",
        verifiedContext: "Build passed.",
        recentDiscussion: [],
        question: "What passed?",
      });
      expect(answer).toBe("The build passed.");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "passes the sign-in name and nothing else from the environment to a status update",
    () =>
      Effect.gen(function* () {
        if (yield* isHostWindows) return;
        const real = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawned: unknown[] = [];
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "status-fixture-" });
        const binaryPath = writeFakeCli({
          directory: dir,
          name: "status-fixture",
          source: `console.log(JSON.stringify({
          type: "result", subtype: "success", is_error: false, result: '{"changes":[]}'
        }));`,
        });
        const service = yield* makeClaudeTextGeneration(
          decodeClaudeSettings({ binaryPath, homePath: dir }),
          {
            HOME: dir,
            PATH: process.env.PATH,
            USER: "sample-user",
            LOGNAME: "sample-user",
            CLAUDE_CODE_SESSION_ID: "unrelated",
            CP_MCP_BEARER_TOKEN: "fixture",
            OPENAI_API_KEY: "fixture",
          },
        ).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              if (command._tag === "StandardCommand") spawned.push(command.options);
              return real.spawn(command);
            }),
          ),
        );
        const provider = yield* service.openStatusProvider;
        const session = yield* provider.open({
          modelSelection: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "claude-test",
          ),
          instructions: "Return JSON.",
          prompt: "",
        });
        expect(yield* session.generate("{}")).toBe('{"changes":[]}');
        expect(spawned).toHaveLength(1);
        expect(spawned[0]).toMatchObject({ extendEnv: false, shell: false });
        expect((spawned[0] as { env: unknown }).env).toStrictEqual({
          HOME: dir,
          PATH: process.env.PATH,
          USER: "sample-user",
          CLAUDE_CONFIG_DIR: dir,
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
          CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
        });
      }).pipe(Effect.scoped),
  );

  it.effect("returns the line once Claude has answered and lets the CLI end by itself", () =>
    Effect.gen(function* () {
      if (yield* isHostWindows) return;
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "early-answer-" });
      const binaryPath = writeFakeCli({
        directory: dir,
        name: "early-answer",
        source: `
          import { existsSync, readFileSync, writeFileSync } from "node:fs";
          const dir = process.env.CLAUDE_CONFIG_DIR;
          writeFileSync(dir + "/prompt", readFileSync(0, "utf8"));
          process.stdout.write(${encodeJson(encodeJson({ type: "result", subtype: "success", is_error: false, result: "{}" }) + "\n")});
          const wait = setInterval(() => {
            if (!existsSync(dir + "/release")) return;
            clearInterval(wait);
            writeFileSync(dir + "/ended", "");
          }, 10);
        `,
      });
      const service = yield* makeClaudeTextGeneration(
        decodeClaudeSettings({ binaryPath, homePath: dir }),
        { HOME: dir, PATH: process.env.PATH },
      );
      const provider = yield* service.openStatusProvider;
      const session = yield* provider.open({
        modelSelection: createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-test"),
        instructions: "Return JSON.",
        prompt: "",
      });
      expect(yield* session.generate("BOARD")).toBe("{}");
      expect(yield* fs.exists(dir + "/ended")).toBe(false);
      expect(yield* fs.readFileString(dir + "/prompt")).toMatch(/^BOARD\n\nDecide quickly/);
      yield* fs.writeFileString(dir + "/release", "");
      while (!(yield* fs.exists(dir + "/ended")))
        yield* TestClock.withLive(Effect.sleep("10 millis"));
    }).pipe(Effect.scoped),
  );

  it.effect("records why Claude failed without secrets, addresses or supplied text", () =>
    Effect.gen(function* () {
      if (yield* isHostWindows) return;
      const fs = yield* FileSystem.FileSystem;
      const prefix = "Claude could not produce an isolated answer (exit code 1)";
      const prompt = "Private board: the launch moves to Friday after the review.";
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "failure-fixture-" });
      const binaryPath = writeFakeCli({
        directory: dir,
        name: "failure-fixture",
        source: `
          import { readFileSync } from "node:fs";
          process.stdout.write(readFileSync(process.env.CLAUDE_CONFIG_DIR + "/output", "utf8"));
          process.exitCode = 1;
        `,
      });
      const service = yield* makeClaudeTextGeneration(
        decodeClaudeSettings({ binaryPath, homePath: dir }),
        { HOME: dir, PATH: process.env.PATH },
      );
      const provider = yield* service.openStatusProvider;
      const session = yield* provider.open({
        modelSelection: createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-test"),
        instructions: "Cannot follow Return JSON for the board.",
        prompt: "",
      });
      for (const [result, detail] of [
        ["Not logged in · Please run /login", ": Not logged in · Please run /login"],
        ['API Error: 529 {"message":"internal"}', ": API Error: 529"],
        ["Usage limit reached\nsecond line", ": Usage limit reached"],
        [
          "Invalid key sk-ant-REDACTED for someone@example.com at https://example.com/a and /tmp/private/file",
          ": Invalid key [removed] for [removed] at [removed] and [removed]",
        ],
        ["Cannot answer: the launch moves to Friday after the review", "."],
        ["Cannot follow Return JSON for the board", "."],
        [undefined, "."],
      ] as const) {
        yield* fs.writeFileString(
          dir + "/output",
          result === undefined
            ? "unreadable output"
            : encodeJson({ type: "result", subtype: "success", is_error: true, result }),
        );
        const error = yield* Effect.flip(session.generate(prompt));
        expect(error).toMatchObject({ detail: prefix + detail });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("forwards Claude thinking settings without passing unsupported effort", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            subject: "Add important change",
            body: "",
          },
        }),
        argsMustContain: '--settings {"disableAllHooks":true,"alwaysThinkingEnabled":false}',
        argsMustNotContain: "--effort",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateCommitMessage({
            cwd: process.cwd(),
            branch: "feature/claude-effect",
            stagedSummary: "M README.md",
            stagedPatch: "diff --git a/README.md b/README.md",
            modelSelection: {
              ...createModelSelection(
                ProviderInstanceId.make("claudeAgent"),
                SYNTHETIC_CLAUDE_THINKING_MODEL,
                [
                  { id: "thinking", value: false },
                  { id: "effort", value: "high" },
                ],
              ),
            },
          });

          expect(generated.subject).toBe("Add important change");
        }),
    ),
  );

  it.effect("keeps a configured custom alias opaque to the Claude CLI", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            title: "Keep custom model",
            body: "",
          },
        }),
        argsMustContain: `--model ${SYNTHETIC_CLAUDE_COLLIDING_ALIAS} --settings`,
        claudeConfig: { customModels: [SYNTHETIC_CLAUDE_COLLIDING_ALIAS] },
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generatePrContent({
            cwd: process.cwd(),
            baseBranch: "main",
            headBranch: "feature/custom-model",
            commitSummary: "Keep custom model",
            diffSummary: "1 file changed",
            diffPatch: "diff --git a/README.md b/README.md",
            modelSelection: createModelSelection(
              ProviderInstanceId.make("claudeAgent"),
              SYNTHETIC_CLAUDE_COLLIDING_ALIAS,
              [
                { id: "effort", value: "max" },
                { id: "fastMode", value: true },
                { id: "contextWindow", value: "expanded" },
              ],
            ),
          });

          expect(generated.title).toBe("Keep custom model");
        }),
    ),
  );

  it.effect(
    "keeps canonical built-in capabilities when a custom model collides with its alias",
    () =>
      withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: {
              title: "Improve orchestration flow",
              body: "Body",
            },
          }),
          argsMustContain: `--model ${SYNTHETIC_CLAUDE_CAPABLE_MODEL}[expanded] --effort max --settings {"disableAllHooks":true,"fastMode":true}`,
          claudeConfig: { customModels: [SYNTHETIC_CLAUDE_COLLIDING_ALIAS] },
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generatePrContent({
              cwd: process.cwd(),
              baseBranch: "main",
              headBranch: "feature/claude-effect",
              commitSummary: "Improve orchestration",
              diffSummary: "1 file changed",
              diffPatch: "diff --git a/README.md b/README.md",
              modelSelection: {
                ...createModelSelection(
                  ProviderInstanceId.make("claudeAgent"),
                  SYNTHETIC_CLAUDE_CAPABLE_MODEL,
                  [
                    { id: "effort", value: "max" },
                    { id: "fastMode", value: true },
                  ],
                ),
              },
            });

            expect(generated.title).toBe("Improve orchestration flow");
          }),
      ),
  );

  it.effect(
    "generates thread titles outside the project with tools, skills, and hooks disabled",
    () =>
      withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: {
              title:
                '  "Reconnect failures after restart because the session state does not recover"  ',
            },
          }),
          cwdMustNotBe: process.cwd(),
          stdinMustContain: "/call-script",
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "/call-script",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            expect(generated.title).toBe(
              sanitizeThreadTitle(
                '"Reconnect failures after restart because the session state does not recover"',
              ),
            );
          }),
      ),
  );

  it.effect("generates branch names from skill prompts without executable capabilities", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { branch: "call-script" } }),
        stdinMustContain: "/call-script",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateBranchName({
            cwd: process.cwd(),
            message: "/call-script",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.branch).toBe("call-script");
        }),
    ),
  );

  it.effect("runs Claude text generation with the configured CLAUDE_CONFIG_DIR", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const claudeConfigDir = path.join(process.cwd(), ".claude-work-test");
      return yield* withFakeClaudeEnv(
        {
          // @effect-diagnostics-next-line preferSchemaOverJson:off
          output: JSON.stringify({
            structured_output: {
              title: "Use Claude home",
            },
          }),
          configDirMustBe: claudeConfigDir,
          claudeConfig: { homePath: claudeConfigDir },
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "thread title",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            expect(generated.title).toBe(sanitizeThreadTitle("Use Claude home"));
          }),
      );
    }),
  );

  for (const verbose of [false, true]) {
    it.effect(`unwraps a JSON title in ${verbose ? "verbose" : "normal"} Claude output`, () => {
      const result = {
        type: "result",
        structured_output: { title: '{"title": "Refresh ev-stg APP ASG instances"}' },
      };
      return withFakeClaudeEnv(
        { output: JSON.stringify(verbose ? [result] : result) },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Refresh ev-stg APP ASG instances",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            expect(generated.title).toBe("Refresh ev-stg APP ASG instances");
          }),
      );
    });
  }

  for (const previousTitle of [undefined, "Old thread title"]) {
    it.effect(
      `reads the result from verbose Claude output when ${previousTitle ? "regenerating" : "generating"} a title`,
      () =>
        withFakeClaudeEnv(
          {
            output: JSON.stringify([
              { type: "system", subtype: "init" },
              { type: "assistant", message: { content: [] } },
              { type: "user", message: { content: [] } },
              { type: "rate_limit_event" },
              {
                type: "result",
                subtype: "success",
                result: '{"title":"Refresh ev-stg APP ASG Instances"}',
                structured_output: { title: "Refresh ev-stg APP ASG Instances" },
              },
            ]),
          },
          (textGeneration) =>
            Effect.gen(function* () {
              const generated = yield* textGeneration.generateThreadTitle({
                cwd: process.cwd(),
                message: "Refresh ev-stg APP ASG instances",
                previousTitle,
                modelSelection: {
                  instanceId: ProviderInstanceId.make("claudeAgent"),
                  model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
                },
              });

              expect(generated.title).toBe("Refresh ev-stg APP ASG Instances");
            }),
        ),
    );
  }

  for (const [name, output] of [
    ["empty message array", []],
    ["missing result", [{ type: "assistant", structured_output: { title: "Not a result" } }]],
    ["invalid title", [{ type: "result", structured_output: { title: 42 } }]],
    [
      "final result without structured output",
      [
        { type: "result", structured_output: { title: "Earlier result" } },
        { type: "result", subtype: "error_max_structured_output_retries" },
      ],
    ],
  ] as const) {
    it.effect(`rejects verbose Claude output with ${name}`, () =>
      withFakeClaudeEnv({ output: JSON.stringify(output) }, (textGeneration) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(
            textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Name this thread",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            }),
          );

          expect(error._tag).toBe("TextGenerationError");
        }),
      ),
    );
  }

  it.effect("falls back when Claude thread title normalization becomes whitespace-only", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            title: '  """   """  ',
          },
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Name this thread.",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.title).toBe("New thread");
        }),
    ),
  );
});
