import { canCreateProjectInEnvironment } from "@cp/client-runtime/operations/projects";
import type { EnvironmentConnectionPhase } from "@cp/client-runtime/connection";
import type { EnvironmentId } from "@cp/contracts";

let addProjectClosesSheet = false;

export function setAddProjectClosesSheet(value: boolean) {
  addProjectClosesSheet = value;
}

export function consumeAddProjectClosesSheet(): boolean {
  const value = addProjectClosesSheet;
  addProjectClosesSheet = false;
  return value;
}

export function resolveAddProjectEnvironment<
  T extends {
    readonly environmentId: EnvironmentId;
    readonly connectionState: EnvironmentConnectionPhase;
  },
>(environmentOptions: ReadonlyArray<T>, requestedEnvironmentId: EnvironmentId | null): T | null {
  if (requestedEnvironmentId !== null) {
    return (
      environmentOptions.find(
        (environment) =>
          environment.environmentId === requestedEnvironmentId &&
          canCreateProjectInEnvironment(environment.connectionState),
      ) ?? null
    );
  }

  return (
    environmentOptions.find((environment) =>
      canCreateProjectInEnvironment(environment.connectionState),
    ) ?? null
  );
}
