import type { ReactNode } from "react";

import { BookmarkIcon, Globe, SearchIcon, SparklesIcon } from "~/icons";
import { cn } from "~/lib/utils";

import {
  type AddressSuggestion,
  displayAddress,
  displayHost,
  splitCompletion,
  splitMatch,
} from "./addressSuggestions";

interface Props {
  id: string;
  suggestions: ReadonlyArray<AddressSuggestion>;
  activeIndex: number;
  /** The typed text, bolded where it appears in page titles. */
  query: string;
  renderPageIcon?: ((url: string) => ReactNode) | undefined;
  onHover: (index: number) => void;
  onChoose: (suggestion: AddressSuggestion) => void;
}

export function suggestionOptionId(listId: string, index: number): string {
  return `${listId}-option-${index}`;
}

/** The address bar dropdown shown while typing. Rows are chosen with the mouse or arrow keys. */
export function PreviewAddressSuggestions({
  id,
  suggestions,
  activeIndex,
  query,
  renderPageIcon,
  onHover,
  onChoose,
}: Props) {
  return (
    <div
      id={id}
      role="listbox"
      aria-label="Suggestions"
      className="@container absolute inset-x-2 top-full z-50 mt-1 rounded-2xl bg-popover p-1.5 text-popover-foreground shadow-lg ring-1 ring-border/60"
    >
      {suggestions.map((suggestion, index) => (
        <div
          key={suggestionKey(suggestion)}
          id={suggestionOptionId(id, index)}
          role="option"
          aria-selected={index === activeIndex}
          onMouseDown={(event) => chooseOnMouseDown(event, () => onChoose(suggestion))}
          onMouseEnter={() => onHover(index)}
          className={cn(
            "flex h-9 cursor-default items-center gap-2.5 rounded-lg px-3 text-[0.8125rem]",
            index === activeIndex && "bg-accent text-accent-foreground",
          )}
        >
          <span className="flex w-4.5 shrink-0 justify-center text-muted-foreground">
            {suggestionIcon(suggestion, renderPageIcon)}
          </span>
          <span className="min-w-0 flex-1 truncate">{suggestionLabel(suggestion, query)}</span>
          {suggestionHint(suggestion) ? (
            // The title matters more than the domain, so a narrow panel drops the hint.
            <span className="hidden shrink-0 text-muted-foreground @min-[22rem]:inline">
              {suggestionHint(suggestion)}
            </span>
          ) : null}
        </div>
      ))}
    </div>
  );
}

/**
 * Rows commit on mouse down, like browser address bars. The address bar keeps
 * focus (no blur closes the list first), and a click never depends on the
 * mouse up landing on the same row, which a list that reorders as live
 * suggestions arrive, or a page view under the list, can break.
 */
function chooseOnMouseDown(
  event: { button: number; preventDefault: () => void },
  choose: () => void,
): void {
  event.preventDefault();
  if (event.button === 0) choose();
}

function suggestionKey(suggestion: AddressSuggestion): string {
  switch (suggestion.kind) {
    case "typed":
    case "ask":
      return suggestion.kind;
    case "search":
      return `search:${suggestion.text}`;
    case "bookmark":
    case "history":
      return `${suggestion.kind}:${suggestion.page.url}`;
  }
}

function suggestionIcon(
  suggestion: AddressSuggestion,
  renderPageIcon: ((url: string) => ReactNode) | undefined,
): ReactNode {
  switch (suggestion.kind) {
    case "typed":
      return suggestion.target._tag === "Search" ? (
        <SearchIcon className="size-3.5" />
      ) : (
        <Globe className="size-3.5" />
      );
    case "search":
      return <SearchIcon className="size-3.5" />;
    case "bookmark":
      return renderPageIcon?.(suggestion.page.url) ?? <BookmarkIcon className="size-3.5" />;
    case "history":
      return renderPageIcon?.(suggestion.page.url) ?? <Globe className="size-3.5" />;
    case "ask":
      return <SparklesIcon className="size-3.5" />;
  }
}

function suggestionLabel(suggestion: AddressSuggestion, query: string): ReactNode {
  switch (suggestion.kind) {
    case "typed":
      return suggestion.text;
    case "search": {
      const { prefix, completion } = splitCompletion(suggestion.text, query);
      return (
        <>
          {prefix}
          {completion ? <span className="font-semibold">{completion}</span> : null}
        </>
      );
    }
    case "bookmark":
    case "history": {
      const { before, match, after } = splitMatch(
        suggestion.page.title || displayAddress(suggestion.page.url),
        query,
      );
      return (
        <>
          {before}
          {match ? <span className="font-semibold">{match}</span> : null}
          {after}
        </>
      );
    }
    case "ask":
      return `Ask Control Plane about \u201c${suggestion.text}\u201d`;
  }
}

function suggestionHint(suggestion: AddressSuggestion): string {
  switch (suggestion.kind) {
    case "typed":
      return suggestion.hint;
    case "bookmark":
    case "history":
      return suggestion.page.title ? displayHost(suggestion.page.url) : "";
    case "search":
    case "ask":
      return "";
  }
}
