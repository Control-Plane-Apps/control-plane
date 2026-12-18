export function SidebarWorkingDot({
  className = "",
  announce = false,
}: {
  className?: string;
  announce?: boolean;
}) {
  return (
    <span
      aria-hidden={announce ? undefined : true}
      role={announce ? "img" : undefined}
      aria-label={announce ? "Working" : undefined}
      className={`workbench-working-dot ${className}`}
    />
  );
}

/** The quiet "finished, not yet read" dot. Sits in the same far-right slot as the working dot. */
export function SidebarFinishedDot({
  className = "",
  announce = false,
}: {
  className?: string;
  announce?: boolean;
}) {
  return (
    <span
      aria-hidden={announce ? undefined : true}
      role={announce ? "img" : undefined}
      aria-label={announce ? "Finished" : undefined}
      className={`workbench-finished-dot ${className}`}
    />
  );
}
