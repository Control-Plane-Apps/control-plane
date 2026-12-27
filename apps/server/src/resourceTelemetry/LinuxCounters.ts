export function parseMeminfo(text: string) {
  const field = (name: string) => {
    const match = new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(text);
    return match ? Number(match[1]) * 1024 : undefined;
  };
  const total = field("MemTotal");
  const available = field("MemAvailable");
  if (total === undefined || available === undefined) throw new Error("meminfo is incomplete");
  return { totalBytes: total, availableBytes: available };
}

export function swapCounters(text: string) {
  const field = (name: string) => {
    const match = new RegExp(`^${name} (\\d+)$`, "m").exec(text);
    if (!match) throw new Error("vmstat is incomplete");
    return Number(match[1]);
  };
  const input = field("pswpin");
  const output = field("pswpout");
  return { input, output, pages: input + output };
}

/** Pages swapped in plus out since boot. */
export function parseVmstatSwap(text: string) {
  return swapCounters(text).pages;
}
