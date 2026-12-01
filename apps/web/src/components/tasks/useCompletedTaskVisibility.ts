import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import type { TasksView } from "./tasksRange";

export function useCompletedTaskVisibility(view: TasksView) {
  return useLocalStorage(`control-plane:tasks:show-completed:${view}`, true, Schema.Boolean);
}
