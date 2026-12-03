import { useRef } from "react";
import { useClaudePlans } from "../../hooks/useClaudePlans";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

import { describePlan, projectsShortcut } from "./ClaudePlanShortcut.logic";

export function ClaudePlanShortcut() {
  const trigger = useRef<HTMLButtonElement>(null);
  const { supported, state, pending, select, selectedAccountIds } = useClaudePlans();
  const shortcut =
    supported && state && projectsShortcut(state.accounts, selectedAccountIds.projects);
  if (!shortcut || !state) return null;
  const { badge, next, tip, current } = shortcut;
  const button = (
    <SidebarMenuButton
      ref={trigger}
      size="icon"
      aria-label={tip}
      disabled={pending}
      onClick={(event) => {
        if (next && !pending && event.detail < 2) void select("projects", next.id, trigger.current);
      }}
    >
      <span
        aria-hidden="true"
        className="inline-flex size-[18px] items-center justify-center rounded-full border-[1.5px] border-current text-[10px] font-semibold leading-none"
      >
        {badge}
      </span>
    </SidebarMenuButton>
  );
  return (
    <SidebarMenuItem className="shrink-0">
      <Menu>
        <Tooltip>
          <TooltipTrigger render={next ? button : <MenuTrigger render={button} />} />
          <TooltipPopup side="top" align="start" className="max-w-64">
            {tip}
          </TooltipPopup>
        </Tooltip>
        {!next && (
          <MenuPopup side="top" align="start">
            <MenuRadioGroup
              value={current?.id ?? ""}
              onValueChange={(id) => {
                if (!pending && id !== current?.id) void select("projects", id, trigger.current);
              }}
            >
              {state.accounts.map((account) => (
                <MenuRadioItem key={account.id} value={account.id}>
                  {describePlan(account)}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuPopup>
        )}
      </Menu>
    </SidebarMenuItem>
  );
}
