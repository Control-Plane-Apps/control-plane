import { formatStatusAgeShort } from "./projectStatus.logic";

export function DecisionAge({ openedAt, now }: { openedAt: string; now: number }) {
  const age = formatStatusAgeShort(openedAt, now);
  return age ? (
    <time
      dateTime={openedAt}
      aria-label={`Needs you since ${new Date(openedAt).toLocaleString()}`}
      className="ms-auto shrink-0 text-xs font-normal text-(--text-3) tabular-nums"
    >
      {age}
    </time>
  ) : null;
}
