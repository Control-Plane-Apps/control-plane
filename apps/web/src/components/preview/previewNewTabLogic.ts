import type { DiscoveredLocalServer, ProjectId, ProjectScript } from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";

import type { BrowserHistoryEntry } from "~/browserHistoryStore";

/** The slice of a Project the new tab needs to name a local server. */
export interface NewTabProject {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly scripts: ReadonlyArray<ProjectScript>;
}

/** The slice of a thread shell that ties a terminal or worktree to its Project. */
export interface NewTabThread {
  readonly id: string;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
}

const SIGN_IN_PATH_SEGMENT =
  /^(?:login|log-in|log_in|signin|sign-in|sign_in|signup|sign-up|logout|signout|sign-out|auth|oauth|oauth2|authorize|authorise|callback|sso|saml|saml2|openid|connect|consent|mfa|2fa|verify|session|sessions|identifier)$/i;

const SIGN_IN_HOST =
  /^(?:accounts\.google\.com|login\.microsoftonline\.com|login\.live\.com|appleid\.apple\.com|id\.atlassian\.com|auth\.|login\.|sso\.|signin\.|oauth\.|accounts\.)/i;

const SIGN_IN_QUERY_KEYS = [
  "redirect_uri",
  "client_id",
  "response_type",
  "code_challenge",
  "SAMLRequest",
  "SAMLResponse",
];

const SIGN_IN_TITLE =
  /^(?:sign in|log in|login|sign up|signing in|redirecting|authorize|authorise)\b/i;

/**
 * True for sign-in, sign-up and OAuth redirect pages. They are steps on the
 * way to a page, not pages anyone wants to return to.
 */
export function isSignInPage(url: string, title?: string | undefined): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (SIGN_IN_HOST.test(parsed.hostname)) return true;
  if (parsed.pathname.split("/").some((segment) => SIGN_IN_PATH_SEGMENT.test(segment))) {
    return true;
  }
  if (SIGN_IN_QUERY_KEYS.some((key) => parsed.searchParams.has(key))) return true;
  if (parsed.searchParams.has("code") && parsed.searchParams.has("state")) return true;
  return title !== undefined && SIGN_IN_TITLE.test(title.trim());
}

/** `www.github.com` reads as `github.com`; ports stay, they name local apps. */
export function displayDomain(url: URL): string {
  return url.host.replace(/^www\./i, "");
}

export interface RecentRow {
  readonly url: string;
  readonly name: string;
  readonly domain: string;
}

/**
 * Recent pages as name plus domain, newest first. Sign-in and OAuth steps are
 * left out, and a page title stands in for the URL whenever one is known.
 */
export function recentRows(
  entries: ReadonlyArray<BrowserHistoryEntry>,
  limit = 8,
): ReadonlyArray<RecentRow> {
  const rows: RecentRow[] = [];
  for (const entry of entries) {
    if (rows.length >= limit) break;
    let parsed: URL;
    try {
      parsed = new URL(entry.url);
    } catch {
      continue;
    }
    if (isSignInPage(entry.url, entry.title)) continue;
    const domain = displayDomain(parsed);
    const title = entry.title?.trim();
    rows.push({ url: entry.url, name: title && title.length > 0 ? title : domain, domain });
  }
  return rows;
}

export function serverAddress(server: Pick<DiscoveredLocalServer, "host" | "port">): string {
  return `${server.host}:${server.port}`;
}

function portOf(url: URL): number {
  if (url.port) return Number.parseInt(url.port, 10);
  return url.protocol === "https:" ? 443 : 80;
}

function scriptPorts(script: ProjectScript): number | null {
  if (!script.previewUrl) return null;
  try {
    const parsed = new URL(script.previewUrl);
    return isLoopbackHost(parsed.hostname) ? portOf(parsed) : null;
  } catch {
    return null;
  }
}

/** A Project's script that serves this local port, by its preview URL. */
export function scriptForPort(
  project: Pick<NewTabProject, "scripts">,
  port: number,
): ProjectScript | null {
  return project.scripts.find((script) => scriptPorts(script) === port) ?? null;
}

function isWithin(path: string, root: string): boolean {
  const trimmedRoot = root.replace(/[\\/]+$/, "");
  if (path === trimmedRoot) return true;
  return path.startsWith(`${trimmedRoot}/`) || path.startsWith(`${trimmedRoot}\\`);
}

/**
 * The Project a local server belongs to: the thread whose terminal started it,
 * then the deepest Project folder or thread worktree holding its working
 * directory, then a Project script that previews its port. Null when nothing
 * ties it to one.
 */
export function projectForLocalServer<P extends NewTabProject>(
  server: Pick<DiscoveredLocalServer, "port" | "terminal"> & { readonly cwd?: string | undefined },
  projects: ReadonlyArray<P>,
  threads: ReadonlyArray<NewTabThread>,
): P | null {
  const byId = new Map(projects.map((project) => [project.id, project] as const));
  if (server.terminal) {
    const thread = threads.find((candidate) => candidate.id === server.terminal?.threadId);
    const project = thread ? byId.get(thread.projectId) : undefined;
    if (project) return project;
  }
  if (server.cwd) {
    const cwd = server.cwd;
    let best: P | null = null;
    let bestDepth = -1;
    const roots = [
      ...projects.map((project) => [project.workspaceRoot, project] as const),
      ...threads.flatMap((thread) => {
        const project = byId.get(thread.projectId);
        return thread.worktreePath && project ? [[thread.worktreePath, project] as const] : [];
      }),
    ];
    for (const [root, project] of roots) {
      if (root.length > bestDepth && isWithin(cwd, root)) {
        best = project;
        bestDepth = root.length;
      }
    }
    if (best) return best;
  }
  return projects.find((project) => scriptForPort(project, server.port) !== null) ?? null;
}

/**
 * The Running list: only servers that belong to a Project, in discovery order.
 * Servers no Project can be tied to are left out rather than shown as bare
 * addresses.
 */
export function runningProjectServers<
  S extends Pick<DiscoveredLocalServer, "port" | "terminal"> & {
    readonly cwd?: string | undefined;
  },
  P extends NewTabProject,
>(
  servers: ReadonlyArray<S>,
  projects: ReadonlyArray<P>,
  threads: ReadonlyArray<NewTabThread>,
): ReadonlyArray<{ readonly server: S; readonly project: P }> {
  return servers.flatMap((server) => {
    const project = projectForLocalServer(server, projects, threads);
    return project ? [{ server, project }] : [];
  });
}

// Local servers stop, and their error page still wants the Project's name.
// Remember which Project each address belonged to while it was running.
const lastProjectIdByAddress = new Map<string, ProjectId>();

export function rememberServerProject(address: string, projectId: ProjectId): void {
  lastProjectIdByAddress.set(address.toLowerCase(), projectId);
}

export function rememberedServerProjectId(address: string): ProjectId | null {
  return lastProjectIdByAddress.get(address.toLowerCase()) ?? null;
}

export function resetRememberedServerProjectsForTests(): void {
  lastProjectIdByAddress.clear();
}
