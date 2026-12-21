import {
  CP_PROJECT_FILE_NAME,
  T3_PROJECT_FILE_NAME,
  type EnvironmentId,
  type T3ProjectFile,
  type T3ProjectFileScript,
} from "@t3tools/contracts";
import { projectConfigRead, resolveProjectConfig } from "@t3tools/shared/t3ProjectFile";
import { useMemo } from "react";

import { useProjectFileQuery } from "~/components/files/projectFilesQueryState";

const NO_SCRIPTS: ReadonlyArray<T3ProjectFileScript> = [];

export interface T3ProjectFileState {
  /**
   * - `valid`: project config exists and decoded.
   * - `invalid`: project config exists but fails to decode (the server then ignores
   *   the whole file, including `iconPath` and every script).
   * - `missing`: no project config at the workspace root.
   * - `unreadable`: the selected file could not be read.
   * - `loading`: the file query has not settled yet.
   */
  status: "loading" | "missing" | "unreadable" | "invalid" | "valid";
  fileName: string;
  hasConflict: boolean;
  /** The decoded file when status is `valid`, null otherwise. */
  file: T3ProjectFile | null;
  scripts: ReadonlyArray<T3ProjectFileScript>;
}

/**
 * Decoded state of the project's checked-in project config, including whether the
 * file exists but is broken — which the runtime otherwise swallows silently.
 */
export function useT3ProjectFileState(
  environmentId: EnvironmentId,
  cwd: string | null,
): T3ProjectFileState {
  const preferred = useProjectFileQuery(
    environmentId,
    cwd ?? "",
    CP_PROJECT_FILE_NAME,
    cwd !== null,
  );
  const legacy = useProjectFileQuery(environmentId, cwd ?? "", T3_PROJECT_FILE_NAME, cwd !== null);
  const cp = projectConfigRead(preferred.data, preferred.failure);
  const t3 = projectConfigRead(legacy.data, legacy.failure);
  const pending = cwd === null || preferred.isPending || (cp === null && legacy.isPending);
  return useMemo(() => {
    const { file, fileName, hasConflict } = resolveProjectConfig(cp, t3);
    const empty = { fileName, hasConflict, file: null, scripts: NO_SCRIPTS };
    if (pending) return { ...empty, status: "loading" } as const;
    if ((cp ?? t3) === "unreadable") return { ...empty, status: "unreadable" } as const;
    if (!cp && !t3) return { ...empty, status: "missing" } as const;
    if (!file) return { ...empty, status: "invalid" } as const;
    return {
      fileName,
      hasConflict,
      status: "valid",
      file,
      scripts: file.scripts ?? NO_SCRIPTS,
    } as const;
  }, [cp, t3, pending]);
}

/**
 * Scripts declared in the project's checked-in project config, offered in the
 * scripts menu for import. Missing, truncated, or invalid files resolve to
 * an empty list.
 */
export function useT3ProjectFileScripts(
  environmentId: EnvironmentId,
  cwd: string | null,
): ReadonlyArray<T3ProjectFileScript> {
  return useT3ProjectFileState(environmentId, cwd).scripts;
}
