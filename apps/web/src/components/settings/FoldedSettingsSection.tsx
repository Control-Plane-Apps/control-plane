import { SettingsGroup } from "./SettingsGroup";
import { ChevronRightIcon } from "~/icons";
import { type ReactNode, useState } from "react";

import { cn } from "~/lib/utils";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { useSettingsSearchTarget, useSettingsSearchTargetId } from "./settingsLayout";

/**
 * A grouped settings section that starts closed. The header carries the title,
 * a one line summary of what is set inside, and an optional control such as
 * the section's own switch. A settings search that targets the section opens it.
 */
export function FoldedSettingsSection({
  id,
  title,
  summary,
  control,
  children,
}: {
  readonly id: string;
  readonly title: string;
  readonly summary?: string | null;
  readonly control?: ReactNode;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const searchTargetId = useSettingsSearchTargetId();
  const targetRef = useSettingsSearchTarget<HTMLElement>(id);
  // A search jump lands inside the fold, so open it before the scroll runs.
  const [openedForTarget, setOpenedForTarget] = useState<string | null>(null);
  if (
    searchTargetId &&
    (searchTargetId === id || searchTargetId.startsWith(id + "/")) &&
    openedForTarget !== searchTargetId
  ) {
    setOpenedForTarget(searchTargetId);
    if (!open) setOpen(true);
  }

  if (!searchTargetId && openedForTarget) setOpenedForTarget(null);
  return (
    <section id={id} ref={targetRef} tabIndex={-1} className="outline-none">
      <Collapsible
        open={open}
        onOpenChange={setOpen}
        render={<SettingsGroup divided={false} className="border-b border-settings-divider" />}
      >
        <div className="flex items-center gap-4">
          <CollapsibleTrigger className="flex min-h-[60px] min-w-0 flex-1 items-center gap-2 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md">
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                open && "rotate-90",
              )}
            />
            <span className="shrink-0 text-sm font-medium">{title}</span>
            {summary ? (
              <span className="min-w-0 truncate text-[13px] leading-[18px] text-settings-muted">
                {summary}
              </span>
            ) : null}
          </CollapsibleTrigger>
          {control ? <div className="flex shrink-0 items-center">{control}</div> : null}
        </div>
        <CollapsiblePanel>
          <div className="border-t border-settings-divider [&>*+*]:border-t [&>*+*]:border-settings-divider">
            {children}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </section>
  );
}
