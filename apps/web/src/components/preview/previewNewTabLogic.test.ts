import { ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isSignInPage,
  projectForLocalServer,
  recentRows,
  runningProjectServers,
  scriptForPort,
  type NewTabProject,
} from "./previewNewTabLogic";

function project(id: string, title: string, workspaceRoot: string, previewUrl?: string) {
  return {
    id: ProjectId.make(id),
    title,
    workspaceRoot,
    scripts: previewUrl
      ? [
          {
            id: "dev",
            name: "Dev",
            command: "pnpm dev",
            icon: "play" as const,
            runOnWorktreeCreate: false,
            previewUrl,
          },
        ]
      : [],
  } satisfies NewTabProject;
}

const hometrace = project("p-ht", "Hometrace", "/Users/n/Code/hometrace", "http://localhost:3000");
const controlPlane = project("p-cp", "Control Plane", "/Users/n/Code/control-plane");

describe("isSignInPage", () => {
  it.each([
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=x",
    "https://github.com/login",
    "https://github.com/login/oauth/authorize?client_id=x",
    "https://app.example.com/auth/callback?code=abc&state=xyz",
    "https://app.example.com/sign-in",
    "https://login.microsoftonline.com/common/oauth2",
    "https://example.com/start?redirect_uri=https%3A%2F%2Fx",
  ])("leaves out %s", (url) => {
    expect(isSignInPage(url)).toBe(true);
  });

  it.each([
    "https://github.com/Control-Plane-Apps/control-plane/pull/12",
    "https://dashboard.stripe.com/products",
    "http://localhost:3000/inspections",
    "https://vercel.com/hometrace/previews",
  ])("keeps %s", (url) => {
    expect(isSignInPage(url)).toBe(false);
  });

  it("uses the page title when the URL does not give it away", () => {
    expect(isSignInPage("https://example.com/", "Sign in to Example")).toBe(true);
    expect(isSignInPage("https://example.com/", "Signing guide")).toBe(false);
  });
});

describe("recentRows", () => {
  it("shows the page title and domain, never the long URL, and drops sign-in pages", () => {
    const rows = recentRows([
      { url: "https://github.com/login/oauth/authorize?client_id=x", lastVisitedAt: 3 },
      {
        url: "https://www.github.com/Control-Plane-Apps/control-plane/pull/12?tab=files",
        lastVisitedAt: 2,
        title: "Assistant schedules on the Mac mini",
      },
      { url: "https://dashboard.stripe.com/products?active=true", lastVisitedAt: 1 },
      { url: "not a url", lastVisitedAt: 0 },
    ]);
    expect(rows).toEqual([
      {
        url: "https://www.github.com/Control-Plane-Apps/control-plane/pull/12?tab=files",
        name: "Assistant schedules on the Mac mini",
        domain: "github.com",
      },
      {
        url: "https://dashboard.stripe.com/products?active=true",
        name: "dashboard.stripe.com",
        domain: "dashboard.stripe.com",
      },
    ]);
  });

  it("caps the list after filtering", () => {
    const entries = Array.from({ length: 12 }, (_, index) => ({
      url: `https://site${index}.test/`,
      lastVisitedAt: index,
    }));
    expect(recentRows(entries, 3).map((row) => row.domain)).toEqual([
      "site0.test",
      "site1.test",
      "site2.test",
    ]);
  });
});

describe("projectForLocalServer", () => {
  const projects = [hometrace, controlPlane];
  const threads = [
    { id: "t-1", projectId: controlPlane.id, worktreePath: "/Users/n/.t3/worktrees/cp/fix-x" },
    { id: "t-2", projectId: hometrace.id, worktreePath: null },
  ];

  it("names the Project whose thread terminal started the server", () => {
    const server = {
      port: 5173,
      terminal: { threadId: ThreadId.make("t-2"), terminalId: "term-1" },
    };
    expect(projectForLocalServer(server, projects, threads)?.title).toBe("Hometrace");
  });

  it("names the Project whose folder or thread worktree holds the working directory", () => {
    expect(
      projectForLocalServer(
        { port: 5173, terminal: null, cwd: "/Users/n/Code/hometrace/apps/web" },
        projects,
        threads,
      )?.title,
    ).toBe("Hometrace");
    expect(
      projectForLocalServer(
        { port: 5173, terminal: null, cwd: "/Users/n/.t3/worktrees/cp/fix-x/apps/server" },
        projects,
        threads,
      )?.title,
    ).toBe("Control Plane");
  });

  it("does not match a folder that only shares a name prefix", () => {
    expect(
      projectForLocalServer(
        { port: 5173, terminal: null, cwd: "/Users/n/Code/hometrace-old" },
        projects,
        threads,
      ),
    ).toBeNull();
  });

  it("falls back to a Project script that previews the port", () => {
    expect(projectForLocalServer({ port: 3000, terminal: null }, projects, threads)?.title).toBe(
      "Hometrace",
    );
  });

  it("returns null when nothing ties the server to a Project", () => {
    expect(projectForLocalServer({ port: 8080, terminal: null }, projects, threads)).toBeNull();
  });
});

describe("runningProjectServers", () => {
  it("lists only Project servers and drops other local ports", () => {
    const servers = [
      { port: 8080, terminal: null },
      { port: 5173, terminal: null, cwd: "/Users/n/Code/control-plane/apps/web" },
      { port: 9229, terminal: null, cwd: "/tmp/elsewhere" },
      { port: 3000, terminal: null },
    ];
    const rows = runningProjectServers(servers, [hometrace, controlPlane], []);
    expect(rows.map((row) => [row.server.port, row.project.title])).toEqual([
      [5173, "Control Plane"],
      [3000, "Hometrace"],
    ]);
  });
});

describe("scriptForPort", () => {
  it("finds a script by the port of its loopback preview URL", () => {
    expect(scriptForPort(hometrace, 3000)?.name).toBe("Dev");
    expect(scriptForPort(hometrace, 3001)).toBeNull();
    expect(scriptForPort(controlPlane, 3000)).toBeNull();
  });
});
