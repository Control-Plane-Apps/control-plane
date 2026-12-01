import type { ComponentProps, ReactNode } from "react";

import { Panel, listRowClassName } from "./panel";
import { cn } from "~/lib/utils";

export function DiscoveryList({ children }: { readonly children: ReactNode }) {
  return <Panel className="flex flex-col gap-px p-1">{children}</Panel>;
}

export function DiscoveryListRow({
  icon,
  title,
  description,
  action,
  ...props
}: Omit<ComponentProps<"button">, "title" | "children" | "className"> & {
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly description: ReactNode;
  readonly action?: ReactNode;
}) {
  return (
    <button
      type="button"
      {...props}
      className={cn(
        listRowClassName,
        "group w-full py-2 text-left hover:bg-(--hover) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
      )}
    >
      {icon}
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm font-medium text-foreground">{title}</span>
        <span className="truncate text-xs text-muted-foreground">{description}</span>
      </div>
      {action}
    </button>
  );
}
