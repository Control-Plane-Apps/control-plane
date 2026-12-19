import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { AssistantMark } from "../assistant/AssistantMark";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  BlocksIcon,
  BotIcon,
  BrainIcon,
  createLucideIcon,
  GitBranchIcon,
  GlobeIcon,
  HardDriveIcon,
  PanelsTopLeftIcon,
  KeyboardIcon,
  Link2Icon,
  PaletteIcon,
  SearchIcon,
  Settings2Icon,
  XIcon,
  CloudIcon,
} from "~/icons";
import { useCanGoBack, useLocation, useNavigate } from "@tanstack/react-router";

import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  SidebarContent,
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "../ui/sidebar";
import { ProjectFavicon } from "../ProjectFavicon";
import { scrollToSettingsTarget } from "./settingsLayout";
import {
  searchSettings,
  isSettingsOverviewVisible,
  SETTINGS_NAV_GROUPS,
  SETTINGS_SECTION_LABELS,
  type SettingsPath,
  type SettingsSearchItem,
} from "./settingsSearch";
import { useAvailableSettingsSearchItems } from "./useAvailableSettingsSearchItems";
import { validateSettingsScopeSearch } from "./settingsScope";
import { useSettingsProjectGroups } from "./useSettingsProjectGroups";
import { cn } from "~/lib/utils";

const SnapShotIcon = createLucideIcon("snap-shot", [
  [
    "path",
    {
      d: "M8 3H6a3 3 0 0 0-3 3v2M16 3h2a3 3 0 0 1 3 3v2M21 16v2a3 3 0 0 1-3 3h-2M8 21H6a3 3 0 0 1-3-3v-2",
      key: "capture-frame",
    },
  ],
  ["rect", { width: "10", height: "8", x: "7", y: "8", rx: "2", key: "window" }],
  ["circle", { cx: "12", cy: "12", r: "1.5", key: "lens" }],
]);

// Rendered, and so fetched, only when T3 Connect is on.
const T3ConnectSidebarSignIn = lazy(() =>
  import("../clerk/T3ConnectSidebarSignIn").then((module) => ({
    default: module.T3ConnectSidebarSignIn,
  })),
);
const T3ConnectSidebarAvatar = lazy(() =>
  import("../clerk/T3ConnectSidebarSignIn").then((module) => ({
    default: module.T3ConnectSidebarAvatar,
  })),
);

const SETTINGS_SECTION_ICONS: Readonly<
  Record<SettingsPath, ComponentType<{ className?: string }>>
> = {
  "/settings/assistant": AssistantMark,
  "/settings/general": Settings2Icon,
  "/settings/appearance": PaletteIcon,
  "/settings/browser": GlobeIcon,
  "/settings/projects": PanelsTopLeftIcon,
  "/settings/keybindings": KeyboardIcon,
  "/settings/snap-shot": SnapShotIcon,
  "/settings/providers": BotIcon,
  "/settings/integrations": BlocksIcon,
  "/settings/source-control": GitBranchIcon,
  "/settings/storage": HardDriveIcon,
  "/settings/connections": Link2Icon,
  "/settings/task-sync": CloudIcon,
  "/settings/memory": BrainIcon,
  "/settings/archived": ArchiveIcon,
};

/** Nav row geometry from Settings-*.dc.html: 32px, radius 9, 18px icon in a 20px slot. */
const SETTINGS_NAV_ROW_CLASSNAME =
  "h-8 gap-2.5 rounded-[9px] px-[9px] text-sm leading-5 font-normal text-settings-nav-label hover:text-foreground data-[active=true]:font-normal data-[active=true]:text-foreground";

function SettingsSectionIcon({ to }: { to: SettingsPath }) {
  const Icon = SETTINGS_SECTION_ICONS[to];
  // The Assistant keeps its clay mark here, as in the sidebar row.
  const tone =
    to === "/settings/assistant" ? "text-attention-foreground" : "text-sidebar-muted-foreground/60";
  return <Icon className={`mt-0.5 size-3.5 shrink-0 ${tone}`} />;
}

export function SettingsSidebarNav({ pathname }: { pathname: string }) {
  const navigate = useNavigate();
  const currentHash = useLocation({ select: (location) => location.hash });
  const currentSearch = useLocation({ select: (location) => location.search });
  const scopeSearch = useMemo(() => validateSettingsScopeSearch(currentSearch), [currentSearch]);
  const projectGroups = useSettingsProjectGroups();
  const scopedProject = isSettingsOverviewVisible(scopeSearch)
    ? (projectGroups.find((group) => group.projectKey === scopeSearch.project) ?? null)
    : null;
  const showProjectGroup = isSettingsOverviewVisible(scopeSearch);
  const canGoBack = useCanGoBack();
  const { isMobile, setOpenMobile, open, setOpen } = useSidebar();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [activeResultIndex, setActiveResultIndex] = useState(0);
  const searchableItems = useAvailableSettingsSearchItems();
  const results = useMemo(() => searchSettings(query, searchableItems), [query, searchableItems]);
  const isSearching = query.trim().length > 0;
  const hasResults = results.length > 0;

  useEffect(() => {
    setActiveResultIndex((index) => Math.min(index, Math.max(results.length - 1, 0)));
  }, [results.length]);

  useEffect(() => {
    const result = results[activeResultIndex];
    if (!result) return;
    document
      .getElementById(`settings-search-result-${result.id}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [activeResultIndex, results]);

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;

      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable ||
          // Keep focus inside open dialogs and popups instead of escaping
          // their focus trap into the sidebar search.
          target.closest('[role="dialog"], [aria-modal="true"], [data-slot$="popup"]') !== null)
      ) {
        return;
      }

      event.preventDefault();
      if (isMobile) {
        setOpenMobile(true);
      } else if (!open) {
        setOpen(true);
      }
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isMobile, open, setOpen, setOpenMobile]);

  const handleSectionClick = useCallback(
    (to: SettingsPath) => {
      if (isMobile) {
        setOpenMobile(false);
      }
      void navigate({
        to,
        hash: "",
        replace: true,
        hashScrollIntoView: false,
      });
    },
    [isMobile, navigate, setOpenMobile],
  );
  const handleBackClick = useCallback(() => {
    if (isMobile) setOpenMobile(false);
    if (canGoBack) {
      window.history.back();
      return;
    }
    void navigate({ to: "/" });
  }, [canGoBack, isMobile, navigate, setOpenMobile]);
  const clearSearch = useCallback(() => {
    setQuery("");
    setActiveResultIndex(0);
  }, []);
  const handleSearchResultClick = useCallback(
    (item: SettingsSearchItem) => {
      clearSearch();
      if (isMobile) {
        setOpenMobile(false);
      }
      const targetId = item.targetId ?? item.id;
      if (pathname === item.to && currentHash.replace(/^#/, "") === targetId) {
        scrollToSettingsTarget(targetId);
        return;
      }
      void navigate({
        to: item.to,
        hash: targetId,
        replace: true,
        hashScrollIntoView: false,
        state: { settingsTargetHighlight: true },
      });
    },
    [clearSearch, currentHash, isMobile, navigate, pathname, setOpenMobile],
  );
  const handleSearchKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Escape" && isSearching) {
        event.preventDefault();
        event.stopPropagation();
        clearSearch();
        return;
      }
      if (results.length === 0) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveResultIndex((index) => (index + 1) % results.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveResultIndex((index) => (index - 1 + results.length) % results.length);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        const result = results[activeResultIndex];
        if (result) handleSearchResultClick(result);
      }
    },
    [activeResultIndex, clearSearch, handleSearchResultClick, isSearching, results],
  );
  return (
    <>
      <SidebarContent className="overflow-x-hidden">
        <div className="flex flex-col gap-[18px] px-2 pt-0.5 pb-3">
          <div className="flex flex-col gap-2.5">
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton
                  className={cn(SETTINGS_NAV_ROW_CLASSNAME, "text-settings-secondary")}
                  onClick={handleBackClick}
                >
                  <NavIconSlot>
                    <ArrowLeftIcon className="size-[18px]" />
                  </NavIconSlot>
                  <span className="truncate">Back to app</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
            <div className="flex h-[34px] items-center gap-2.5 rounded-[17px] bg-settings-search px-[9px] text-settings-muted focus-within:ring-2 focus-within:ring-ring">
              <NavIconSlot>
                <SearchIcon className="size-4 text-settings-muted" />
              </NavIconSlot>
              <Input
                ref={searchInputRef}
                nativeInput
                unstyled
                type="search"
                value={query}
                onChange={(event) => {
                  setQuery(event.currentTarget.value);
                  setActiveResultIndex(0);
                }}
                onKeyDown={handleSearchKeyDown}
                placeholder="Search"
                aria-label="Search settings"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={isSearching && hasResults}
                aria-controls={isSearching && hasResults ? "settings-search-results" : undefined}
                aria-activedescendant={
                  isSearching && results[activeResultIndex]
                    ? `settings-search-result-${results[activeResultIndex].id}`
                    : undefined
                }
                className="min-w-0 flex-1 [&_[data-slot=input]]:h-auto [&_[data-slot=input]]:p-0 [&_[data-slot=input]]:leading-normal [&_[data-slot=input]]:text-[length:1em] [&_[data-slot=input]]:font-normal [&_[data-slot=input]]:text-foreground [&_[data-slot=input]]:placeholder:text-settings-muted"
              />
              {isSearching ? (
                <Button
                  type="button"
                  size="icon-micro"
                  variant="ghost"
                  className="shrink-0 text-sidebar-muted-foreground hover:bg-sidebar-control-surface hover:text-sidebar-foreground"
                  aria-label="Clear settings search"
                  onClick={() => {
                    clearSearch();
                    searchInputRef.current?.focus();
                  }}
                >
                  <XIcon className="size-3" />
                </Button>
              ) : null}
            </div>
          </div>
          {isSearching && results.length === 0 ? (
            <p
              role="status"
              className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground"
            >
              No settings found
            </p>
          ) : null}
          {isSearching ? (
            <SidebarMenu
              className="ps-px"
              id={hasResults ? "settings-search-results" : undefined}
              role={hasResults ? "listbox" : undefined}
              aria-label={hasResults ? "Settings search results" : undefined}
            >
              {results.map((item, index) => (
                <SidebarMenuItem key={item.id} role="presentation">
                  <SidebarMenuButton
                    id={`settings-search-result-${item.id}`}
                    role="option"
                    aria-selected={index === activeResultIndex}
                    tabIndex={-1}
                    size="sm"
                    isActive={index === activeResultIndex}
                    className="h-auto min-h-10 items-start gap-2 rounded-md px-2 py-2 text-left hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                    onMouseMove={() => setActiveResultIndex(index)}
                    onClick={() => handleSearchResultClick(item)}
                  >
                    <SettingsSectionIcon to={item.to} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[length:1em] font-medium leading-tight text-sidebar-foreground">
                        {item.title}
                      </span>
                      <span className="block truncate text-xs text-sidebar-muted-foreground/75">
                        {SETTINGS_SECTION_LABELS[item.to]}
                      </span>
                    </span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          ) : (
            SETTINGS_NAV_GROUPS.map((group) => {
              if (group.id === "project" && !showProjectGroup) return null;
              return (
                <div key={group.id} className="flex flex-col gap-px">
                  <h2 className="m-0 pr-[9px] pb-[5px] pl-3 text-[13px] leading-[18px] font-normal text-settings-muted">
                    {group.label}
                  </h2>
                  <SidebarMenu className="gap-px">
                    {group.paths.map((to) => {
                      const Icon = SETTINGS_SECTION_ICONS[to];
                      const isGeneralDetailPage =
                        to === "/settings/general" &&
                        (pathname === "/settings/open-source-licenses" ||
                          pathname === "/settings/diagnostics");
                      const isActive =
                        isGeneralDetailPage || pathname === to || pathname.startsWith(`${to}/`);
                      const label =
                        to === "/settings/projects"
                          ? (scopedProject?.displayName ?? SETTINGS_SECTION_LABELS[to])
                          : SETTINGS_SECTION_LABELS[to];
                      return (
                        <SidebarMenuItem key={to}>
                          <SidebarMenuButton
                            isActive={isActive}
                            aria-current={isActive ? "page" : undefined}
                            className={SETTINGS_NAV_ROW_CLASSNAME}
                            onClick={() => handleSectionClick(to)}
                          >
                            <NavIconSlot>
                              {to === "/settings/projects" && scopedProject ? (
                                <ProjectFavicon project={scopedProject} className="size-5" />
                              ) : (
                                <Icon className="size-[18px]" />
                              )}
                            </NavIconSlot>
                            <span className="truncate">{label}</span>
                          </SidebarMenuButton>
                        </SidebarMenuItem>
                      );
                    })}
                  </SidebarMenu>
                </div>
              );
            })
          )}
        </div>
      </SidebarContent>
      {hasCloudPublicConfig() ? (
        <SidebarFooter className="px-[var(--sidebar-content-inset)] py-1">
          <Suspense fallback={null}>
            <T3ConnectSidebarSignIn />
          </Suspense>
          <div className="flex items-center justify-end gap-1">
            <Suspense fallback={null}>
              <T3ConnectSidebarAvatar />
            </Suspense>
          </div>
        </SidebarFooter>
      ) : null}
    </>
  );
}

function NavIconSlot({ children }: { children: ReactNode }) {
  return <span className="flex w-5 shrink-0 items-center justify-center">{children}</span>;
}
