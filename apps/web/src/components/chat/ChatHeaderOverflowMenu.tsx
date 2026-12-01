"use client";

import { BrainIcon, ClockIcon, EllipsisIcon } from "lucide-react";
import { createContext, useState, type ReactNode, type Ref } from "react";

import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";

export const HeaderOverflowMenuContext = createContext<{
  open: boolean;
  setOpen: (open: boolean) => void;
} | null>(null);

export function HeaderOverflowMenuItems({ children }: { children: ReactNode }) {
  return children;
}

export function ChatHeaderOverflowMenu({
  children,
  triggerRef,
  onOpenMemory,
  onOpenSchedules,
}: {
  children?: ReactNode;
  triggerRef?: Ref<HTMLButtonElement>;
  onOpenMemory?: (() => void) | undefined;
  onOpenSchedules?: (() => void) | undefined;
}) {
  const [open, setOpen] = useState(false);

  return (
    <HeaderOverflowMenuContext value={{ open, setOpen }}>
      <Menu modal={false} open={open} onOpenChange={setOpen}>
        <Tooltip>
          <TooltipTrigger
            render={
              <MenuTrigger
                render={
                  <Button
                    ref={triggerRef}
                    className="workbench-header-icon"
                    variant="ghost"
                    size="icon-sm"
                    type="button"
                    aria-label="More actions"
                  />
                }
              />
            }
          >
            <EllipsisIcon />
          </TooltipTrigger>
          <TooltipPopup>More</TooltipPopup>
        </Tooltip>
        <MenuPopup align="end" keepMounted sideOffset={6} className="min-w-44">
          {onOpenMemory && (
            <MenuItem onClick={onOpenMemory}>
              <BrainIcon aria-hidden /> Memory
            </MenuItem>
          )}
          {onOpenSchedules && (
            <MenuItem onClick={onOpenSchedules}>
              <ClockIcon aria-hidden /> Schedules
            </MenuItem>
          )}
          {children}
        </MenuPopup>
      </Menu>
    </HeaderOverflowMenuContext>
  );
}
