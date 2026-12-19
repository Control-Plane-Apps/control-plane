"use client";

import type { PreviewViewportSetting } from "@t3tools/contracts";
import type { ReactNode } from "react";

import { BrowserDeviceToolbar } from "~/browser/BrowserDeviceToolbar";
import { BROWSER_DEVICE_TOP_GAP } from "~/browser/browserViewportLayout";

import { newTabDeviceFrameWidth } from "./newTabDeviceFrameLogic";

interface Props {
  readonly viewport: Exclude<PreviewViewportSetting, { readonly _tag: "fill" }>;
  readonly aspectRatio: number | null;
  readonly onAspectRatioChange: (aspectRatio: number | null) => void;
  readonly onChange: (setting: PreviewViewportSetting) => Promise<void>;
  readonly children: ReactNode;
}

/**
 * The new tab page at a picked device size: the same slim device bar a loaded
 * page gets, with the page pinned under it on gray at the device's size.
 */
export function NewTabDeviceFrame({
  viewport,
  aspectRatio,
  onAspectRatioChange,
  onChange,
  children,
}: Props) {
  return (
    <div className="absolute inset-0 flex flex-col bg-surface-3" data-new-tab-device-frame>
      <BrowserDeviceToolbar
        setting={viewport}
        width="100%"
        aspectRatio={aspectRatio}
        onAspectRatioChange={onAspectRatioChange}
        onChange={onChange}
      />
      <div
        className="flex min-h-0 flex-1 justify-center overflow-hidden [container-type:size]"
        style={{ paddingTop: BROWSER_DEVICE_TOP_GAP }}
      >
        <div
          className="relative flex-none overflow-hidden rounded-xl bg-background ring-1 ring-black/[0.07] dark:ring-white/10"
          style={{
            width: newTabDeviceFrameWidth(viewport, BROWSER_DEVICE_TOP_GAP),
            aspectRatio: `${viewport.width} / ${viewport.height}`,
          }}
        >
          <div className="absolute inset-0">{children}</div>
        </div>
      </div>
    </div>
  );
}
