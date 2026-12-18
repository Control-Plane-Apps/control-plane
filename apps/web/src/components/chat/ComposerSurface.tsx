import type { ComponentProps } from "react";
import { cn } from "~/lib/utils";

function Shell({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="composer-shell"
      className={cn(
        "@container/composer-surface group/composer-surface relative isolate mx-auto w-full max-w-(--msg-width) [--chat-composer-drawer-inset:0px] [--chat-composer-glass-surface:var(--composer)] [--chat-composer-outline:color-mix(in_srgb,var(--text)_15%,transparent)]",
        className,
      )}
      {...props}
    />
  );
}

function Host({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="composer-host"
      className={cn(
        "relative z-10 w-full rounded-(--r-composer) bg-(--composer) shadow-(--shadow-composer)",
        className,
      )}
      {...props}
    />
  );
}

function Main({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-chat-composer-main-surface="true"
      className={cn(
        "group relative z-10 rounded-(--r-composer) border border-(--chat-composer-outline) bg-(--composer) has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring group-has-data-[composer-banner-surface=attached]/composer-surface:rounded-t-none",
        className,
      )}
      {...props}
    />
  );
}

function ContextStrip({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="composer-context-strip"
      className={cn(
        "relative mx-auto flex w-full items-center gap-2 px-[1.125rem] has-[:is(button,a)]:pt-1 text-(--text-3)",
        className,
      )}
      {...props}
    />
  );
}

export const ComposerSurface = { Shell, Host, Main, ContextStrip };
