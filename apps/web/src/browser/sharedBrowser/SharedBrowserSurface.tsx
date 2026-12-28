"use client";

import { useAtomValue } from "@effect/atom-react";
import type { PreviewViewportSetting } from "@cp/contracts";
import { sensitive, type BrowserInputEvent } from "@cp/shared/browserStream";
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { AgentBrowserCursorEvent } from "~/components/preview/AgentBrowserCursor";
import { PAGE_FIELD } from "~/components/preview/usePromptFocus";
import { resolveShortcutCommand } from "~/keybindings";
import { cn, isMacPlatform } from "~/lib/utils";
import { primaryServerKeybindingsAtom } from "~/state/server";

import { BrowserDeviceToolbar } from "../BrowserDeviceToolbar";
import { BrowserViewportResizeHandles } from "../BrowserViewportResizeHandles";
import { useBrowserViewportResize } from "../useBrowserViewportResize";
import type {
  DrawPicture,
  SharedBrowserAttachment,
  SharedBrowserClient,
  SharedBrowserState,
} from "./client";
import {
  buttonName,
  createClickCounter,
  createMoveMerger,
  createPressKeeper,
  keyEvent,
  modifierBits,
  pagePoint,
  planKeyDown,
  wheelPixels,
} from "./remoteInput";
import { pageBox, viewportFor } from "./surfaceLayout";

/** Long enough to skip the sizes in between while the panel is dragged. */
const RESIZE_SETTLE_MS = 150;

interface Props {
  readonly client: SharedBrowserClient;
  readonly state: SharedBrowserState;
  readonly tabId: string;
  /** Names the tab for device size changes. */
  readonly viewportKey: string;
  readonly viewport: PreviewViewportSetting;
  /** The floating player: shows the page as it is and never sizes it. */
  readonly fitted?: boolean;
  readonly canvasRef: RefObject<HTMLCanvasElement | null>;
}

/** The live picture of a page on another machine, and the way to use it. */
export function SharedBrowserSurface({
  client,
  state,
  tabId,
  viewportKey,
  viewport,
  fitted = false,
  canvasRef,
}: Props) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const fieldRef = useRef<HTMLTextAreaElement | null>(null);
  const attachmentRef = useRef<SharedBrowserAttachment | null>(null);
  const heldKeysRef = useRef(new Set<string>());
  const composingRef = useRef(false);
  const clickCountRef = useRef(1);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [aspectRatioLocked, setAspectRatioLocked] = useState(false);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const inControl = client.isInControl(tabId);
  const page = state.page?.tabId === tabId ? state.page : null;
  const deviceToolbarVisible = !fitted && viewport._tag !== "fill";
  const { activeDrag, commitViewportChange, effectiveViewport, layout, ...resize } =
    useBrowserViewportResize({
      tabId: viewportKey,
      viewport: fitted ? { _tag: "fill" } : viewport,
      zoomFactor: 1,
      containerSize: { width: Math.max(1, size.width), height: Math.max(1, size.height) },
      deviceToolbarVisible,
      aspectRatio:
        aspectRatioLocked && viewport._tag !== "fill" ? viewport.width / viewport.height : null,
    });
  const box = deviceToolbarVisible
    ? {
        x: layout.viewportX,
        y: layout.viewportY,
        width: layout.viewportWidth,
        height: layout.viewportHeight,
        fillsPanel: false,
      }
    : pageBox(size, page, inControl && !fitted);
  const [{ pointers, countClick, keepPress }] = useState(() => ({
    countClick: createClickCounter(),
    keepPress: createPressKeeper(),
    pointers: createMoveMerger((event) => void client.sendInput(tabId, event)),
  }));

  const send = (event: BrowserInputEvent) => {
    pointers.flush();
    return client.sendInput(tabId, event);
  };

  useLayoutEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = wrapper;
      setSize((current) =>
        current.width === width && current.height === height ? current : { width, height },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(wrapper);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const draw: DrawPicture = async ({ bytes }) => {
      const image = await createImageBitmap(
        new Blob([new Uint8Array(bytes)], { type: "image/jpeg" }),
      );
      const canvas = canvasRef.current;
      if (canvas) {
        if (canvas.width !== image.width) canvas.width = image.width;
        if (canvas.height !== image.height) canvas.height = image.height;
        canvas.getContext("2d", { alpha: false })?.drawImage(image, 0, 0);
      }
      image.close();
    };
    const attachment = client.attach(tabId, draw, { background: fitted });
    attachmentRef.current = attachment;
    return () => {
      attachmentRef.current = null;
      attachment.detach();
      pointers.dispose();
    };
  }, [canvasRef, client, fitted, pointers, tabId]);

  const wanted = fitted ? null : viewportFor(size, effectiveViewport, layout.viewportScale);
  const { width: wantedWidth, height: wantedHeight, scale: wantedScale } = wanted ?? {};
  const reportedRef = useRef(false);
  const resizing = activeDrag !== null;
  useEffect(() => {
    if (!wantedWidth || !wantedHeight || !wantedScale || resizing) return;
    const report = () => {
      reportedRef.current = true;
      attachmentRef.current?.setViewport({
        width: wantedWidth,
        height: wantedHeight,
        scale: wantedScale,
      });
    };
    if (!reportedRef.current) return report();
    const timer = setTimeout(report, RESIZE_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [resizing, wantedHeight, wantedScale, wantedWidth]);

  // React listens for wheel passively, which would let the chat scroll too.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const current = client.getState().page;
      // A pinch arrives as Control and wheel. Zoom is not shared.
      if (event.ctrlKey || current?.tabId !== tabId) return;
      pointers.wheel({
        kind: "wheel",
        ...pagePoint(event, canvas.getBoundingClientRect(), current),
        ...wheelPixels(event, current),
        view: current.view,
        modifiers: modifierBits(event),
      });
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [canvasRef, client, pointers, tabId]);

  const letGo = () => {
    heldKeysRef.current.clear();
    pointers.flush();
    if (client.isInControl(tabId)) client.sendInput(tabId, { kind: "release" });
  };

  const onPointer = (event: PointerEvent<HTMLCanvasElement>) => {
    const current = client.getState().page;
    if (current?.tabId !== tabId) return;
    const canvas = event.currentTarget;
    // A second button pressed or let go arrives as a move that names it.
    const button = event.type === "pointercancel" ? -1 : event.button;
    const bit = [1, 4, 2, 8, 16][button] ?? 0;
    const phase = bit === 0 ? "move" : (event.buttons & bit) !== 0 ? "down" : "up";
    if (phase === "down") {
      clickCountRef.current = countClick(event.timeStamp, event.clientX, event.clientY, button);
    }
    if (event.type === "pointercancel") {
      keepPress("up", event, { x: 0, y: 0 }, "");
      return letGo();
    }
    const rect = canvas.getBoundingClientRect();
    const point = keepPress(
      phase,
      event,
      pagePoint(event, rect, current),
      [rect.left, rect.top, rect.width, current.view].join(),
    );
    if (!point) return;
    const pointer = {
      kind: "pointer",
      phase,
      ...point,
      view: current.view,
      modifiers: modifierBits(event),
      button: buttonName(button),
      buttons: event.buttons & 31,
      clickCount: phase === "move" ? 0 : clickCountRef.current,
    } as const;
    if (phase === "move") return pointers.move(pointer);
    if (phase === "down") {
      canvas.setPointerCapture(event.pointerId);
      const field = fieldRef.current;
      if (field) {
        // Suggestions for Japanese and Chinese open beside the field.
        const area = wrapperRef.current?.getBoundingClientRect();
        field.style.left = `${event.clientX - (area?.left ?? 0)}px`;
        field.style.top = `${event.clientY - (area?.top ?? 0)}px`;
        field.focus({ preventScroll: true });
      }
    }
    send(pointer);
  };

  /** Finished text: accents, dictation, emoji, Japanese and Chinese. */
  const sendFieldText = () => {
    const field = fieldRef.current;
    if (!field || composingRef.current) return;
    const text = field.value;
    field.value = "";
    if (text !== "") send({ kind: "text", text: sensitive(text), replaceBefore: 0 });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const { nativeEvent } = event;
    const command = resolveShortcutCommand(nativeEvent, keybindings, {
      context: { previewFocus: true },
    });
    // This app's own shortcuts work here like anywhere else in it.
    if (command !== null && (event.metaKey || event.ctrlKey || event.altKey)) return;
    const plan = planKeyDown(nativeEvent, isMacPlatform(navigator.platform));
    if (plan.kind === "local") return;
    event.stopPropagation();
    if (plan.kind === "compose") return;
    event.preventDefault();
    if (plan.kind === "copy") {
      void client
        .copy(tabId, plan.cut)
        .then(
          (text) => navigator.clipboard.writeText(text.reveal()),
          // Nothing was selected, or another device is in control.
          () => undefined,
        )
        .catch(() => undefined);
      return;
    }
    for (const input of plan.events) {
      if (send(input) && plan.events.length === 1 && input.kind === "key") {
        heldKeysRef.current.add(event.code);
      }
    }
  };

  const onKeyUp = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!heldKeysRef.current.delete(event.code)) return;
    event.stopPropagation();
    send(keyEvent(event.nativeEvent, "up"));
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    event.preventDefault();
    const text = event.clipboardData.getData("text/plain");
    if (text !== "") send({ kind: "paste", text: sensitive(text) });
  };

  const pointer =
    state.pointer?.tabId === tabId && state.pointer.by === "agent" ? state.pointer : null;
  const contentScale = page ? box.width / page.width : 1;

  return (
    <div
      ref={wrapperRef}
      className={cn(
        "group/browser-viewport absolute inset-0 overflow-hidden",
        deviceToolbarVisible ? "bg-surface-3" : "bg-muted/35",
      )}
    >
      {deviceToolbarVisible && effectiveViewport._tag !== "fill" ? (
        <BrowserDeviceToolbar
          setting={effectiveViewport}
          width={Math.max(1, size.width)}
          aspectRatio={
            aspectRatioLocked ? effectiveViewport.width / effectiveViewport.height : null
          }
          onAspectRatioChange={(aspectRatio) => setAspectRatioLocked(aspectRatio !== null)}
          onChange={commitViewportChange}
        />
      ) : null}
      <canvas
        ref={canvasRef}
        aria-hidden
        className={cn(
          "absolute touch-none bg-white",
          page === null && "opacity-0",
          !box.fillsPanel &&
            (deviceToolbarVisible
              ? "ring-1 ring-black/[0.07] dark:ring-white/10"
              : "ring-1 ring-border/70 shadow-sm"),
        )}
        style={{
          left: box.x,
          top: box.y,
          width: box.width,
          height: box.height,
          borderRadius: deviceToolbarVisible ? 12 : undefined,
          cursor: inControl ? state.cursorByTabId[tabId] : undefined,
        }}
        onPointerDown={onPointer}
        onPointerMove={onPointer}
        onPointerUp={onPointer}
        onPointerCancel={onPointer}
        // Keeps the focus on the field, which receives the keys.
        onMouseDown={(event) => event.preventDefault()}
        onContextMenu={(event) => event.preventDefault()}
      />
      <textarea
        ref={fieldRef}
        aria-label="Web page"
        {...PAGE_FIELD}
        className="pointer-events-none absolute size-px resize-none overflow-hidden border-0 p-0 opacity-0 outline-none"
        style={{ left: 0, top: 0 }}
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onPaste={onPaste}
        onInput={sendFieldText}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
          sendFieldText();
        }}
        onBlur={letGo}
      />
      {deviceToolbarVisible ? (
        <>
          <BrowserViewportResizeHandles
            layout={layout}
            activeDirection={activeDrag?.direction ?? null}
            onPointerDown={resize.handleResizePointerDown}
            onKeyDown={resize.handleResizeKeyDown}
          />
          {activeDrag ? (
            <div
              className="pointer-events-none absolute z-40 -translate-x-1/2 rounded-md border border-border/80 bg-background/95 px-2 py-1 text-[11px] font-medium tabular-nums text-foreground shadow-md backdrop-blur-sm"
              style={{ left: box.x + box.width / 2, top: box.y + 10 }}
              aria-hidden="true"
            >
              {activeDrag.width} × {activeDrag.height}
            </div>
          ) : null}
        </>
      ) : null}
      {pointer ? (
        <AgentBrowserCursorEvent
          key={pointer.sequence}
          event={{ ...pointer, phase: pointer.pressed ? "click" : "move" }}
          content={{ x: box.x, y: box.y, scale: contentScale, scrollLeft: 0, scrollTop: 0 }}
          zoomFactor={1}
          controller="agent"
        />
      ) : null}
    </div>
  );
}
