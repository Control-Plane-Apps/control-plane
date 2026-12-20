import { formatResourcePercent } from "@t3tools/shared/fleetResources";
import { useRef } from "react";
import { cn } from "~/lib/utils";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import type { machinesView } from "./machines";

function Meter({ value, tight = false }: { value: number | null; tight?: boolean }) {
  return (
    <span className={cn("flex flex-col gap-[5px]", tight && "text-warning")}>
      {formatResourcePercent(value)}
      {value !== null && (
        <span className="h-1 overflow-hidden rounded-sm bg-(--selected)">
          <span
            className={cn("block h-full rounded-sm", tight ? "bg-warning" : "bg-(--text-3)")}
            style={{ width: value + "%" }}
          />
        </span>
      )}
    </span>
  );
}

const columns =
  "grid grid-cols-[minmax(0,1fr)_58px_58px_66px_58px] gap-x-[18px] max-[478px]:grid-cols-[minmax(0,1fr)_16%_18%_22%] max-[478px]:gap-x-2";

export function MachinesPopover({
  rows,
  attention,
  open,
  onOpenChange,
  onSelect,
}: ReturnType<typeof machinesView> & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (id: string) => void;
}) {
  const itemRef = useRef<HTMLLIElement>(null);
  return (
    <SidebarMenuItem ref={itemRef} className="shrink-0">
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger
          render={
            <SidebarMenuButton
              size="icon"
              aria-label={attention ? "Machines, capacity warning" : "Machines"}
              className="relative overflow-visible rounded-full data-[popup-open]:bg-(--selected) [&>svg]:text-(--text-3) hover:[&>svg]:text-(--text)"
            />
          }
        >
          <svg
            aria-hidden
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.73"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="size-[18px]"
          >
            <path d="M6 4.2H18A2.5 2.5 0 0 1 20.5 6.7V8.5A2.5 2.5 0 0 1 18 11H6A2.5 2.5 0 0 1 3.5 8.5V6.7A2.5 2.5 0 0 1 6 4.2ZM6 13H18A2.5 2.5 0 0 1 20.5 15.5V17.3A2.5 2.5 0 0 1 18 19.8H6A2.5 2.5 0 0 1 3.5 17.3V15.5A2.5 2.5 0 0 1 6 13ZM7.3 7.6h.2M7.3 16.4h.2" />
          </svg>
          {attention && (
            <span
              aria-hidden
              className="absolute top-[5px] right-[5px] size-[7px] rounded-full bg-warning ring-2 ring-(--selected)"
            />
          )}
        </PopoverTrigger>
        <PopoverPopup
          side="top"
          align="start"
          anchor={() => itemRef.current?.parentElement ?? itemRef.current}
          alignOffset={10}
          sideOffset={4}
          className="w-[458px] max-w-[calc(100vw-20px)] rounded-[18px] bg-(--composer) shadow-(--shadow-pop)"
          viewportClassName="max-h-[min(var(--available-height),calc(100dvh-66px))] pt-[15px] pb-4 [--viewport-inline-padding:16px]"
        >
          <div className="flex flex-col gap-4 whitespace-nowrap text-[13px] leading-4 text-(--text) tabular-nums">
            <div className={cn(columns, "text-xs font-normal text-(--text-3)")}>
              <PopoverTitle className="text-xs font-normal">Machines</PopoverTitle>
              <span>CPU</span>
              <span>Memory</span>
              <span className="text-right max-[478px]:hidden">Disk I/O</span>
              <span className="text-right">Disk free</span>
            </div>
            {rows.map((row) => (
              <button
                type="button"
                key={row.id}
                aria-label={row.ariaLabel}
                onClick={() => onSelect(row.id)}
                className={cn(
                  columns,
                  "items-start rounded-sm text-left hover:bg-(--selected) focus-visible:ring-2 focus-visible:ring-ring",
                  (row.unavailable || row.stale) && "text-(--text-3)",
                )}
              >
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate font-medium leading-[18px]">{row.name}</span>
                  <span
                    className={cn(
                      "truncate text-xs",
                      row.waiting ? "text-warning" : "text-(--text-3)",
                    )}
                  >
                    {row.subtitle}
                  </span>
                </span>
                {!row.unavailable && (
                  <>
                    <Meter value={row.cpu} />
                    <Meter value={row.memory} tight={row.memoryTight} />
                    <span className="text-right max-[478px]:hidden">{row.io}</span>
                    <span className={cn("text-right", row.diskLow && "text-warning")}>
                      {row.free}
                    </span>
                  </>
                )}
                {row.capacity.length > 0 && (
                  <span className="col-span-full mt-1 text-xs leading-[18px] whitespace-pre-line text-(--text-3) wrap-anywhere">
                    {row.capacity.join("\n")}
                  </span>
                )}
              </button>
            ))}
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}
