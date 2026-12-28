import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Command, Flag } from "effect/unstable/cli";
import * as CliError from "effect/unstable/cli/CliError";

import { writeLinkedAgentFile } from "../agentMachines/linkedAgentRepair.ts";
import {
  assertNoLiveServerProcess,
  resolveOfflineDbPath,
} from "../persistence/DatabaseRetentionOffline.ts";
import { baseDirFlag, resolveCliAuthConfig } from "./config.ts";

const usageError = (message: string) =>
  new CliError.UserError({ cause: message, userMessage: message });

const offlineFlag = Flag.Boolean("offline").pipe(
  Flag.withDescription("Required. Confirms that Control Plane is stopped on this machine."),
  Flag.withDefault(false),
);

export const linkedAgentsFileCommand = Command.make("linked-agents-file", {
  baseDir: baseDirFlag,
  offline: offlineFlag,
}).pipe(
  Command.withDescription(
    "With the app stopped, write all agents on linked machines to remote-agents.json. Run it before going back to an older version after a crash.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (!flags.offline)
        return yield* usageError(
          "linked-agents-file only runs offline: quit the app and pass --offline.",
        );
      const config = yield* resolveCliAuthConfig({ baseDir: flags.baseDir }, Option.none());
      const dbPath = yield* resolveOfflineDbPath({
        stateDbPath: config.dbPath,
        explicitDbPath: undefined,
      });
      yield* assertNoLiveServerProcess({
        dbPath,
        serverRuntimeStatePath: config.serverRuntimeStatePath,
      });
      const written = yield* writeLinkedAgentFile({ stateDir: config.stateDir, dbPath }).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
      );
      if (written === null) {
        yield* Console.log("Nothing to do: remote-agents.json is still in charge here.");
        return;
      }
      yield* Console.log(`Wrote ${written.agents} agents to remote-agents.json.`);
      yield* Console.log(`What was there before is in ${written.backup}.json and .sqlite.`);
      if (written.unreadable > 0)
        yield* Console.log(
          `${written.unreadable} more can only be read by a newer version and are not in the file.`,
        );
    }),
  ),
);
