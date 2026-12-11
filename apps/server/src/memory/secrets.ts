// Fork-owned. Secrets never reach the Memory Ledger: every write passes its
// text through here first, and the ledger is a git repo synced across machines.

interface SecretPattern {
  readonly kind: string;
  readonly pattern: RegExp;
  /** Keep this capture group (a label such as "password=") and redact the rest. */
  readonly keepGroup?: number;
}

const SECRET_PATTERNS: ReadonlyArray<SecretPattern> = [
  {
    kind: "private-key",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
  { kind: "aws-access-key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  {
    kind: "github-token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/g,
  },
  { kind: "anthropic-key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { kind: "openai-key", pattern: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}/g },
  { kind: "stripe-key", pattern: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { kind: "slack-token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { kind: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  {
    kind: "url-credentials",
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+(?=@)/gi,
    keepGroup: 1,
  },
  {
    kind: "assigned-secret",
    pattern:
      /\b((?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|token)\s*[:=]\s*["']?)[^\s"',;]{6,}/gi,
    keepGroup: 1,
  },
  { kind: "bearer-token", pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/-]{20,}=*/g, keepGroup: 1 },
];

export const REDACTED = "[REDACTED]";

export interface ScrubResult {
  readonly text: string;
  /** Kinds of secret removed, one entry per match. */
  readonly redacted: ReadonlyArray<string>;
}

export function scrubSecrets(text: string): ScrubResult {
  const redacted: string[] = [];
  let out = text;
  for (const { kind, pattern, keepGroup } of SECRET_PATTERNS) {
    out = out.replace(pattern, (...args: unknown[]) => {
      redacted.push(kind);
      const kept = keepGroup !== undefined ? String(args[keepGroup] ?? "") : "";
      return `${kept}${REDACTED}`;
    });
  }
  return { text: out, redacted };
}
