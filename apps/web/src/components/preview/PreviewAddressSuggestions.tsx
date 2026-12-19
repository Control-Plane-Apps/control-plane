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
      className="absolute inset-x-0 top-full z-50 mt-1 rounded-2xl bg-popover p-1.5 text-popover-foreground shadow-lg ring-1 ring-border/60"
    >
      {suggestions.map((suggestion, index) => (
        <div
          key={suggestionKey(suggestion)}
          id={suggestionOptionId(id, index)}
          role="option"
          aria-selected={index === activeIndex}
          // Keep focus in the address bar so typing continues after a hover.
          onMouseDown={(event) => event.preventDefault()}
          onMouseEnter={() => onHover(index)}
          onClick={() => onChoose(suggestion)}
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
            <span className="shrink-0 truncate text-muted-foreground">
              {suggestionHint(suggestion)}
            </span>
          ) : null}
        </div>
      ))}
    </div>
  );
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
