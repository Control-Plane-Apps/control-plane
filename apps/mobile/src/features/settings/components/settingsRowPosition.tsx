import { Children, createContext, Fragment, isValidElement, use, type ReactNode } from "react";

/**
 * Whether a Settings row sits last in its card. Rows draw the inset
 * separator under their text area except on the last row (Phone-Settings).
 * SettingsSection provides it; a row outside a section draws no separator.
 */
const SettingsRowPositionContext = createContext<{ readonly last: boolean }>({ last: true });

const LAST = { last: true } as const;
const NOT_LAST = { last: false } as const;

export function useSettingsRowIsLast(): boolean {
  return use(SettingsRowPositionContext).last;
}

/** Section children with fragments opened and empty slots (null, false) dropped. */
export function flattenSettingsChildren(children: ReactNode): ReadonlyArray<ReactNode> {
  const out: ReactNode[] = [];
  Children.forEach(children, (child) => {
    if (child === null || child === undefined || typeof child === "boolean") return;
    if (isValidElement<{ children?: ReactNode }>(child) && child.type === Fragment) {
      out.push(...flattenSettingsChildren(child.props.children));
      return;
    }
    out.push(child);
  });
  return out;
}

export function SettingsRowPositions(props: { readonly children: ReactNode }) {
  const rows = flattenSettingsChildren(props.children);
  return rows.map((row, index) => (
    <SettingsRowPositionContext
      // Rows keep their own keys when they have them.
      key={isValidElement(row) && row.key !== null ? row.key : index}
      value={index === rows.length - 1 ? LAST : NOT_LAST}
    >
      {row}
    </SettingsRowPositionContext>
  ));
}
