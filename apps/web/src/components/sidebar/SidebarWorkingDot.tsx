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
