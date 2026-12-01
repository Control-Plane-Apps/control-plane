import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { TASK_VIEWS, type TasksView } from "./tasksRange";
import { useCompletedTaskVisibility } from "./useCompletedTaskVisibility";

function Completed({ view }: { view: TasksView }) {
  const [visible, setVisible] = useCompletedTaskVisibility(view);
  return <button aria-expanded={visible} onClick={() => setVisible((current) => !current)} />;
}

let page: ReactTestRenderer;
afterEach(() => {
  act(() => page.unmount());
  vi.unstubAllGlobals();
});

it("restores each view's choice after switching views and reopening Tasks", () => {
  const values = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage }));
  act(() => {
    page = create(<Completed view="today" />);
  });
  const button = () => page.root.findByType("button");
  for (const view of TASK_VIEWS) {
    act(() => page.update(<Completed view={view} />));
    expect(button().props["aria-expanded"]).toBe(true);
    act(() => button().props.onClick());
  }
  act(() => page.unmount());
  act(() => {
    page = create(<Completed view="today" />);
  });
  for (const view of TASK_VIEWS) {
    act(() => page.update(<Completed view={view} />));
    expect(button().props["aria-expanded"]).toBe(false);
  }
  act(() => button().props.onClick());
  expect(button().props["aria-expanded"]).toBe(true);
  act(() => page.update(<Completed view="today" />));
  expect(button().props["aria-expanded"]).toBe(false);
});
