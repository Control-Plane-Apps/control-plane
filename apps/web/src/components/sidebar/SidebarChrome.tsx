import { useAtomValue } from "@effect/atom-react";
import {
  ArrowLeftIcon,
  ChartNoAxesColumnIcon,
  CircleCheckIcon,
  EllipsisIcon,
  SlidersHorizontalIcon,
  CommandIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { memo, useCallback } from "react";
import { useCanGoBack, useLocation, useNavigate } from "@tanstack/react-router";

import { shortcutLabelForCommand } from "../../keybindings";
import { cn } from "../../lib/utils";
import { useEnvironments } from "../../state/environments";
import { primaryServerKeybindingsAtom } from "../../state/server";
import {
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebar,
} from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { openCommandPalette } from "../../commandPaletteBus";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuShortcut, MenuTrigger } from "../ui/menu";
import { ProviderUsageShortcut } from "./ProviderUsageShortcut";
import { SidebarNoticeStack } from "./SidebarNoticeStack";
import { SidebarProviderUpdatePrompt } from "./SidebarProviderUpdatePrompt";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
}: {
  isElectron: boolean;
}) {
  return (
    <SidebarHeader
      className={cn(
        "@container/sidebar-header relative h-12 shrink-0 flex-row items-center px-3 py-0 md:px-0",
        isElectron && "drag-region",
      )}
    >
      <SidebarTrigger className="relative z-10 md:hidden" />
    </SidebarHeader>
  );
});

function SidebarUtilityItem({
  icon,
  label,
  shortcutLabel,
  onClick,
  isActive = false,
}: {
  icon: ReactNode;
  label: string;
  shortcutLabel?: string | null;
  onClick: () => void;
  isActive?: boolean;
}) {
  const tooltip = shortcutLabel ? `${label} (${shortcutLabel})` : label;
  return (
    <SidebarMenuItem className="shrink-0">
      <Tooltip>
        <TooltipTrigger
          render={
            <SidebarMenuButton
              aria-label={tooltip}
              isActive={isActive}
              onClick={onClick}
              className="[&>svg]:text-(--text-3) hover:[&>svg]:text-(--text)"
              size="icon"
            >
              {icon}
            </SidebarMenuButton>
          }
        />
        <TooltipPopup side="top">{tooltip}</TooltipPopup>
      </Tooltip>
    </SidebarMenuItem>
  );
}

export const SidebarUtilityMenu = memo(function SidebarUtilityMenu({
  settledViewOpen = false,
  onToggleSettledView,
  children,
}: {
  children?: ReactNode;
  settledViewOpen?: boolean | undefined;
  onToggleSettledView?: (() => void) | undefined;
}) {
  const navigate = useNavigate();
  const canGoBack = useCanGoBack();
  const { isMobile, setOpenMobile } = useSidebar();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const paletteShortcut = shortcutLabelForCommand(keybindings, "commandPalette.toggle");
  const pullRequestsShortcutLabel = shortcutLabelForCommand(keybindings, "pullRequests.toggle");
  const usageShortcutLabel = shortcutLabelForCommand(keybindings, "usage.toggle");
  const settledShortcutLabel = shortcutLabelForCommand(keybindings, "settled.toggle");
  const currentFooterPage = useLocation({
    select: (location) =>
      /^\/settings(?:\/|$)/.test(location.pathname)
        ? "settings"
        : /^\/projects\/[^/]+\/?$/.test(location.pathname)
          ? "project-settings"
          : location.pathname === "/usage"
            ? "usage"
            : location.pathname === "/pull-requests"
              ? "pull-requests"
              : null,
  });
  const { environments } = useEnvironments();
  // The page reads every connected server, so one of them offering pull requests is enough for
  // the link to lead somewhere.
  const pullRequestsSupported = environments.some(
    (environment) => environment.serverConfig?.environment.capabilities.pullRequests === true,
  );
  const closeMobileSidebar = useCallback(() => {
    if (isMobile) {
      setOpenMobile(false);
    }
  }, [isMobile, setOpenMobile]);
  const handlePullRequestsClick = useCallback(() => {
    closeMobileSidebar();
    void navigate({
      to: "/pull-requests",
      search: readPullRequestListPreferences(),
    });
  }, [closeMobileSidebar, navigate]);
  const handleSettingsClick = useCallback(() => {
    closeMobileSidebar();
    void navigate({ to: "/settings" });
  }, [closeMobileSidebar, navigate]);

  const handleUsageClick = useCallback(() => {
    if (isMobile) {
      setOpenMobile(false);
    }
    void navigate({ to: "/usage" });
  }, [isMobile, navigate, setOpenMobile]);

  const handleBackClick = useCallback(() => {
    closeMobileSidebar();
    if (canGoBack) {
      window.history.back();
      return;
    }
    void navigate({ to: "/" });
  }, [canGoBack, closeMobileSidebar, navigate]);

  return (
    <SidebarMenu className="min-h-12 flex-row flex-nowrap items-center px-2.5 py-1 [&>li]:flex [&>li]:items-center">
      {currentFooterPage ? (
        <SidebarMenuItem className="min-w-0 flex-1">
          <SidebarMenuButton onClick={handleBackClick}>
            <ArrowLeftIcon />
            <span>Back</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ) : (
        <SidebarUtilityItem
          icon={<SlidersHorizontalIcon />}
          label="Settings"
          onClick={handleSettingsClick}
        />
      )}
      <ProviderUsageShortcut />
      <SidebarMenuItem>
        <Menu>
          <MenuTrigger
            render={
              <SidebarMenuButton
                className="[&>svg]:text-(--text-3) hover:[&>svg]:text-(--text)"
                size="icon"
                aria-label="More sidebar actions"
              />
            }
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup side="top" align="start">
            {children}
            {children ? <MenuSeparator /> : null}
            {pullRequestsSupported ? (
              <MenuItem onClick={handlePullRequestsClick}>
                <PullRequestGlyph.pullRequest />
                Pull requests
                <MenuShortcut>{pullRequestsShortcutLabel}</MenuShortcut>
              </MenuItem>
            ) : null}
            <MenuItem onClick={handleUsageClick}>
              <ChartNoAxesColumnIcon />
              Usage<MenuShortcut>{usageShortcutLabel}</MenuShortcut>
            </MenuItem>
            {onToggleSettledView ? (
              <MenuItem onClick={onToggleSettledView}>
                <CircleCheckIcon />
                {settledViewOpen ? "Exit settled threads" : "Settled threads"}
                <MenuShortcut>{settledShortcutLabel}</MenuShortcut>
              </MenuItem>
            ) : null}
          </MenuPopup>
        </Menu>
      </SidebarMenuItem>
      <SidebarUpdatePill />
      <SidebarMenuItem className="ml-auto">
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label="Open command palette"
                onClick={() => openCommandPalette()}
                className="inline-flex h-8 cursor-pointer items-center justify-center rounded-[0.4375rem] px-2 text-[var(--text-3)] outline-none hover:bg-sidebar-row-hover hover:text-(--text) focus-visible:ring-2 focus-visible:ring-ring"
              />
            }
          >
            {paletteShortcut ? (
              <kbd className="rounded-[0.3125rem] border border-[var(--border-strong)] px-[0.3125rem] py-px font-sans text-[0.6875rem]">
                {paletteShortcut}
              </kbd>
            ) : (
              <CommandIcon className="size-4" />
            )}
          </TooltipTrigger>
          <TooltipPopup side="top">Open command palette</TooltipPopup>
        </Tooltip>
      </SidebarMenuItem>
    </SidebarMenu>
  );
});

export const SidebarChromeFooter = memo(function SidebarChromeFooter({
  settledViewOpen,
  onToggleSettledView,
  children,
}: {
  children?: ReactNode;
  settledViewOpen?: boolean;
  onToggleSettledView?: () => void;
}) {
  return (
    <SidebarFooter className="shrink-0 gap-0 p-0">
      <div className="mx-2 flex flex-col [&>.sidebar-notices:has(.sidebar-notice)]:mb-1.5">
        <div className="pb-1.5 empty:hidden">
          <SidebarUpdateArchitectureWarning />
        </div>
        <div className="pb-1.5 empty:hidden">
          <SidebarProviderUpdatePrompt />
        </div>
        <SidebarNoticeStack />
        <div className="grid grid-rows-[0fr] has-[.provider-update-main]:grid-rows-[1fr] motion-safe:transition-[grid-template-rows] motion-safe:duration-180 motion-safe:ease-[cubic-bezier(0.22,1,0.36,1)]">
          <div className="min-h-0 overflow-hidden">
            <div className="min-h-[2.125rem] pb-1.5">
              <SidebarProviderUpdatePill />
            </div>
          </div>
        </div>
      </div>
      <SidebarUtilityMenu
        settledViewOpen={settledViewOpen}
        onToggleSettledView={onToggleSettledView}
      >
        {children}
      </SidebarUtilityMenu>
    </SidebarFooter>
  );
});
