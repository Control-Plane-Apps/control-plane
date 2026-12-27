type Child = Node | string | null | false;

/** Builds an element. Text always goes in as text, never as markup. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: {
    readonly class?: string;
    readonly label?: string;
    readonly attributes?: Readonly<Record<string, string>>;
    readonly onClick?: () => void;
  } = {},
  ...children: ReadonlyArray<Child>
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (options.class) element.className = options.class;
  if (options.label) element.setAttribute("aria-label", options.label);
  for (const [name, value] of Object.entries(options.attributes ?? {})) {
    element.setAttribute(name, value);
  }
  if (options.onClick) element.addEventListener("click", options.onClick);
  for (const child of children) if (child !== null && child !== false) element.append(child);
  return element;
}

/** Lucide outlines, the same set the app draws elsewhere. */
const ICONS = {
  back: ["m15 18-6-6 6-6"],
  forward: ["m9 18 6-6-6-6"],
  reload: ["M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8", "M21 3v5h-5"],
  close: ["M18 6 6 18", "m6 6 12 12"],
  plus: ["M5 12h14", "M12 5v14"],
  more: ["M5 12h.01", "M12 12h.01", "M19 12h.01"],
  keyboard: [
    "M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2",
    "M6 8h.01M10 8h.01M14 8h.01M18 8h.01M8 12h.01M12 12h.01M16 12h.01M7 16h10",
  ],
  check: ["M20 6 9 17l-5-5"],
  up: ["m18 15-6-6-6 6"],
  down: ["m6 9 6 6 6-6"],
} as const;
export type IconName = keyof typeof ICONS;

export function icon(name: IconName): SVGSVGElement {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const d of ICONS[name]) {
    const path = document.createElementNS(namespace, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

export const iconButton = (name: IconName, label: string, onClick: () => void) =>
  h("button", { class: "icon", label, onClick }, icon(name));

export const button = (text: string, onClick: () => void, primary = false) =>
  h("button", { class: primary ? "primary" : "plain", onClick }, text);
