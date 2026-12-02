/** A server only keeps the most recent probe for each local account. */
export class ClaudeAccountProbeCache<A> {
  private readonly entries = new Map<
    string,
    { fingerprint: string; expiresAt: number; value: A }
  >();

  get(key: string, fingerprint: string, now: number) {
    const entry = this.entries.get(key);
    return entry?.fingerprint === fingerprint && entry.expiresAt > now ? entry.value : undefined;
  }

  put(key: string, fingerprint: string, now: number, value: A) {
    for (const [id, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(id);
    this.entries.set(key, { fingerprint, expiresAt: now + 15_000, value });
  }
}
