import { useEffect, useState } from "react";
const MINUTE_MS = 60_000;
/** Refresh relative ages and deadlines once per minute. */
export function useMinuteNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), MINUTE_MS);
    return () => window.clearInterval(interval);
  }, []);
  return now;
}

export function ProjectStatusPanel({ children }: { children: React.ReactNode }) {
  return (
    <section className="sc-card" aria-label="Status">
      {children}
    </section>
  );
}
