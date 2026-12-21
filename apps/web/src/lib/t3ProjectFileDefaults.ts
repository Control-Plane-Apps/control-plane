import * as Cause from "effect/Cause";
import {
  CP_PROJECT_FILE_NAME,
  T3_PROJECT_FILE_NAME,
  type EnvironmentId,
  type ThreadEnvMode,
} from "@t3tools/contracts";
import { projectConfigRead, resolveProjectConfig } from "@t3tools/shared/t3ProjectFile";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";

import {
  getProjectFileQueryAtom,
  resolveProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { appAtomRegistry } from "~/rpc/atomRegistry";

/**
 * Read `defaultThreadEnvMode` from the project's checked-in project config.
 *
 * Imperative counterpart to `useT3ProjectFileScripts` for the new-thread
 * path, which resolves defaults at call time rather than render time. The
 * file query atom caches per (environment, cwd), so repeat calls don't
 * re-fetch. Optimistic in-app writes overlay the query result, matching what
 * `useProjectFileQuery` renders. Missing, truncated, or invalid files
 * resolve to null.
 */
export async function readT3ProjectFileDefaultThreadEnvMode(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): Promise<ThreadEnvMode | null> {
  const read = async (name: string) => {
    const result = await executeAtomQuery(
      appAtomRegistry,
      getProjectFileQueryAtom(environmentId, workspaceRoot, name),
      { reportDefect: false, reportFailure: false },
    );
    const data = resolveProjectFileQueryData(
      environmentId,
      workspaceRoot,
      name,
      result._tag === "Success" ? result.value : null,
    );
    return projectConfigRead(
      data,
      !data && result._tag === "Failure" ? Cause.squash(result.cause) : null,
    );
  };
  const preferred = await read(CP_PROJECT_FILE_NAME);
  const legacy = preferred ? null : await read(T3_PROJECT_FILE_NAME);
  return resolveProjectConfig(preferred, legacy).file?.defaultThreadEnvMode ?? null;
}
