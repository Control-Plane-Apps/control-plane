import { EllipsisIcon } from "lucide-react";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { useComposerMenuProps } from "./composerEventScope";

export interface ProposedPlanActions {
  onBuild: () => void;
  onRevise: () => void;
  disabled: boolean;
}

export function PlanDecisionButtons({ actions }: { actions: ProposedPlanActions }) {
  return (
    <>
      <Button
        size="compact"
        className="rounded-full bg-(--text) px-3 text-[length:var(--fs-secondary)] text-(--on-primary) hover:bg-(--text)"
        disabled={actions.disabled}
        onClick={actions.onBuild}
      >
        Build it
      </Button>
      <Button
        size="compact"
        variant="ghost"
        className="rounded-full px-3 text-[length:var(--fs-secondary)] text-(--text-2)"
        disabled={actions.disabled}
        onClick={actions.onRevise}
      >
        Revise
      </Button>
    </>
  );
}

export function ComposerPlanFollowUpBanner({
  actions,
  onNewThread,
}: {
  actions: ProposedPlanActions;
  onNewThread: () => void;
}) {
  const floatingLayerProps = useComposerMenuProps();
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <span className="mr-auto font-medium text-(--text)">Plan ready</span>
      <PlanDecisionButtons actions={actions} />
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Implementation actions"
              disabled={actions.disabled}
            />
          }
        >
          <EllipsisIcon />
        </MenuTrigger>
        <MenuPopup align="end" side="top" {...floatingLayerProps}>
          <MenuItem onClick={onNewThread}>Implement in a new thread</MenuItem>
        </MenuPopup>
      </Menu>
    </div>
  );
}
