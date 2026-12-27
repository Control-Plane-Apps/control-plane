import { ListChecksIcon } from "~/icons";

// Fork-owned. A message asked from Tasks about one task ends with a task tag
// line for the Assistant (`assistantTaskAskText`). Chats show that task as
// this chip above the user's bubble instead of the raw line, like the Tasks
// ask composer's chip and the phone's TaskAskChip.

export function TaskAskChip(props: { readonly title: string }) {
  return (
    <span
      aria-label={`About the task ${props.title}`}
      className="inline-flex h-7 max-w-[80%] items-center gap-[7px] rounded-full bg-(--surface-3) ps-[9px] pe-3 text-xs text-(--text-2)"
    >
      <ListChecksIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">{props.title}</span>
    </span>
  );
}
