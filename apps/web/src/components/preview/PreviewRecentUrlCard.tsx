import type { ScopedThreadRef } from "@t3tools/contracts";
import { X } from "~/icons";

import { PreviewFaviconIcon } from "./PreviewFaviconIcon";
import { PreviewNewTabRow } from "./PreviewNewTabRow";
import type { RecentRow } from "./previewNewTabLogic";

interface Props {
  threadRef: ScopedThreadRef;
  row: RecentRow;
  onOpen: () => void;
  onRemove: () => void;
}

/** One Recent row: favicon, page name, and the domain on the right. */
export function PreviewRecentUrlCard({ threadRef, row, onOpen, onRemove }: Props) {
  return (
    <PreviewNewTabRow
      icon={<PreviewFaviconIcon threadRef={threadRef} url={row.url} label={row.domain} />}
      name={row.name}
      detail={row.domain}
      onOpen={onOpen}
      trailing={
        <button
          type="button"
          aria-label={`Remove ${row.name} from Recent`}
          onClick={onRemove}
          className="absolute -right-1 top-1/2 hidden -translate-y-1/2 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:flex focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:flex"
        >
          <X className="size-3.5" />
        </button>
      }
    />
  );
}
