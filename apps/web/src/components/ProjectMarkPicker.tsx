import { PROJECT_MARK_IDS, type ProjectMarkId } from "@t3tools/contracts";

import { ProjectMark } from "./ProjectMark";

export function ProjectMarkPicker({
  value,
  disabled,
  onSelect,
}: {
  value: ProjectMarkId | null;
  disabled?: boolean;
  onSelect: (mark: ProjectMarkId) => void;
}) {
  return (
    <div role="group" aria-label="Mark" className="@container w-full">
      <div className="grid grid-cols-5 gap-1 @min-[436px]:grid-cols-10">
        {PROJECT_MARK_IDS.map((mark) => {
          const label = mark[0]!.toUpperCase() + mark.slice(1);
          return (
            <button
              key={mark}
              type="button"
              aria-label={label}
              aria-pressed={mark === value}
              disabled={disabled}
              onClick={() => onSelect(mark)}
              className="flex size-10 max-w-full cursor-pointer items-center justify-center rounded-[10px] hover:bg-(--hover) focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-(--surface-2) aria-pressed:inset-ring-2 aria-pressed:inset-ring-(--text) disabled:cursor-default"
            >
              <ProjectMark mark={mark} projectId={mark} projectName={label} className="size-6" />
            </button>
          );
        })}
      </div>
    </div>
  );
}
