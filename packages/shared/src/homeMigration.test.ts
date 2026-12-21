// @effect-diagnostics nodeBuiltinImport:off - isolated bootstrap fixtures and concurrent Node processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import { assert, describe, it } from "@effect/vitest";
import { resolveDesktopAppControlAddress } from "./desktopAppControl.ts";
import { prepareStartupHome, prepareControlPlaneHome, sameHomeDirectory } from "./homeMigration.ts";
import { symlinksSupported } from "./testing/symlinks.ts";

function fixture() {
  const homeDirectory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-bootstrap-"));
  const at = (...parts: string[]) => NodePath.join(homeDirectory, ...parts);
  const input = { homeDirectory, env: {}, version: "test", mode: "migrate" } as const;
  const prepare = (options: Partial<Parameters<typeof prepareControlPlaneHome>[0]> = {}) =>
    prepareControlPlaneHome({ ...input, ...options }).baseDir;
  const own = (name: string) => {
    NodeFS.mkdirSync(at(name, "userdata"), { recursive: true });
    NodeFS.writeFileSync(
      at(name, "userdata", "cplane-owner"),
      '{"app":"control-plane","version":"1","at":"then"}',
    );
  };
  const link = (target: string, name: string) => NodeFS.symlinkSync(at(target), at(name), "dir");
  return {
    input,
    at,
    own,
    link,
    prepare,
    [Symbol.dispose]() {
      NodeFS.rmSync(homeDirectory, { recursive: true, force: true });
    },
  };
}

describe("legacy startup compatibility", () => {
  for (const name of [".t3", ".cplane"]) {
    it(`opens unmarked ${name} in place without claiming a foreign .cp`, () => {
      using f = fixture();
      NodeFS.mkdirSync(f.at(name, "userdata"), { recursive: true });
      const db = f.at(name, "userdata/state.sqlite");
      using database = new NodeSqlite.DatabaseSync(db);
      database.exec("CREATE TABLE threads(id TEXT); INSERT INTO threads VALUES ('legacy')");
      const original = NodeFS.statSync(db);
      assert.equal(f.prepare(), f.at(name));
      assert.equal(f.prepare({ mode: "rollback" }), f.at(name));
      assert.deepEqual(NodeFS.readdirSync(f.at()), [name]);
      NodeFS.mkdirSync(f.at(".cp"));
      NodeFS.writeFileSync(f.at(".cp/config"), "foreign");
      assert.equal(f.prepare(), f.at(name));
      assert.equal(NodeFS.statSync(db).ino, original.ino);
      assert.equal(database.prepare("SELECT id FROM threads").get()?.id, "legacy");
      assert.deepEqual(NodeFS.readdirSync(f.at(".cp")), ["config"]);
      NodeFS.mkdirSync(f.at(".cp/userdata"));
      assert.throws(() => f.prepare(), /Conflicting/);
    });
  }

  it.skipIf(!process.getuid?.())("does not treat a denied marker read as an absent marker", () => {
    using f = fixture();
    f.own(".t3");
    const marker = f.at(".t3/userdata/cplane-owner");
    NodeFS.chmodSync(marker, 0);
    assert.throws(() => f.prepare(), /EACCES/);
    assert.deepEqual(NodeFS.readdirSync(f.at()), [".t3"]);
  });

  it("rejects invalid metadata instead of treating it as missing", () => {
    using f = fixture();
    f.own(".t3");
    const marker = f.at(".t3/userdata/cplane-owner");
    NodeFS.writeFileSync(marker, "invalid");
    assert.throws(() => f.prepare());
    NodeFS.unlinkSync(marker);
    NodeFS.mkdirSync(marker);
    assert.throws(() => f.prepare(), /Unsafe/);
    assert.isFalse(NodeFS.existsSync(f.at(".cp")));
  });

  for (const initial of ["fresh", ".t3", ".cplane", ".cp", "race"]) {
    it(`preserves the old writer's selection on ${initial} without symlinks`, async () => {
      using f = fixture();
      if (initial.startsWith(".")) f.own(initial);
      const script = `import {prepareControlPlaneHome} from ${JSON.stringify(new URL("./homeMigration.ts", import.meta.url).href)};
        import fs from "node:fs";
        import {syncBuiltinESMExports} from "node:module";
        fs.symlinkSync = (_, name) => {
          if (${initial === "race"}) {
            fs.mkdirSync(name + "/userdata", {recursive:true});
            fs.writeFileSync(name + "/userdata/state.sqlite", "old");
            throw Object.assign(new Error("exists"), {code:"EEXIST"});
          }
          throw Object.assign(new Error("unsupported"), {code:"EPERM"});
        };
        syncBuiltinESMExports();
        process.stdout.write(prepareControlPlaneHome(${JSON.stringify(f.input)}).baseDir);`;
      const result = NodeUtil.promisify(NodeChildProcess.execFile)(process.execPath, [
        "--input-type=module",
        "-e",
        script,
      ]);
      if (initial === ".cp") {
        assert.match(
          await result.then(
            () => "unexpected success",
            (error: unknown) => String(error),
          ),
          /Conflicting/,
        );
        assert.deepEqual(NodeFS.readdirSync(f.at()), [".cp"]);
        return;
      }
      const expected = initial === ".cplane" ? initial : ".t3";
      assert.equal((await result).stdout, f.at(expected));
      assert.deepEqual(NodeFS.readdirSync(f.at()), [expected]);
      if (initial === "race")
        assert.equal(NodeFS.readFileSync(f.at(".t3/userdata/state.sqlite"), "utf8"), "old");
    });
  }
});

describe.skipIf(!symlinksSupported)("Control Plane home bootstrap", () => {
  for (const initial of ["fresh", ".t3", ".cplane", ".cp"]) {
    it(`shares writes across upgrades and rollback from ${initial}`, () => {
      using f = fixture();
      if (initial !== "fresh") f.own(initial);
      if (initial === ".t3") NodeFS.mkdirSync(f.at(".t3/worktrees"));
      assert.equal(f.prepare(), f.at(".cp"));
      const physical = NodeFS.realpathSync(f.at(".cp"));
      if (initial !== "fresh") assert.equal(physical, f.at(initial));
      if (initial === ".t3") assert.isTrue(NodeFS.lstatSync(f.at(".t3/worktrees")).isDirectory());
      NodeFS.writeFileSync(f.at(".cp/userdata/state"), "new");
      const rollback = f.prepare({ mode: "rollback" });
      assert.equal(NodeFS.readFileSync(NodePath.join(rollback, "userdata/state"), "utf8"), "new");
      NodeFS.appendFileSync(f.at(".t3/userdata/state"), "+old");
      NodeFS.appendFileSync(f.at(".cplane/userdata/state"), "+previous");
      assert.equal(
        NodeFS.readFileSync(NodePath.join(f.prepare(), "userdata/state"), "utf8"),
        "new+old+previous",
      );
      assert.equal(NodeFS.realpathSync(f.at(".cp")), physical);
    });
  }
  for (const fresh of [false, true]) {
    it(`preserves the old desktop socket for a ${fresh ? "fresh" : "migrated"} home`, () => {
      using f = fixture();
      if (!fresh) f.own(".t3");
      f.prepare();
      const legacy = f.at(fresh ? ".t3" : ".cplane", "userdata");
      const hash = NodeCrypto.createHash("sha256").update(legacy).digest("hex").slice(0, 24);
      for (const name of [".cp", ".cplane", ".t3"]) {
        const { address } = resolveDesktopAppControlAddress({
          stateDir: f.at(name, "userdata"),
          platform: "linux",
          tempDir: f.at(),
          userId: 123,
          joinPath: NodePath.join,
        });
        assert.equal(address, f.at("t3code-123", `${hash}.sock`));
      }
    });
  }
  it("hashes the explicit legacy spelling even when the default resolves through an alias", () => {
    using f = fixture();
    f.own(".t3");
    f.prepare();
    for (const name of [".t3", ".cplane", ".cp"]) {
      const home = prepareStartupHome({ ...f.input, env: { T3CODE_HOME: f.at(name) } });
      const stateDir = f.at(name, "userdata");
      const hash = NodeCrypto.createHash("sha256").update(stateDir).digest("hex").slice(0, 24);
      const { address } = resolveDesktopAppControlAddress({
        stateDir: NodePath.join(home.baseDir, "userdata"),
        explicitHome: home.explicit,
        platform: "linux",
        tempDir: f.at(),
        userId: 123,
        joinPath: NodePath.join,
      });
      assert.equal(address, f.at("t3code-123", `${hash}.sock`));
    }
  });
  it("shares IPC and exclusive locks with an old writer after an interrupted first link", () => {
    using f = fixture();
    f.own(".cp-home-ABC123");
    f.link(".cp-home-ABC123", ".t3");
    assert.equal(f.prepare({ mode: "rollback" }), f.at(".t3"));
    assert.isFalse(NodeFS.existsSync(f.at(".cp")));
    NodeFS.writeFileSync(f.at(".t3/userdata/lock"), "old", { flag: "wx" });
    f.prepare();
    assert.throws(
      () => NodeFS.writeFileSync(f.at(".cp/userdata/lock"), "new", { flag: "wx" }),
      /EEXIST/,
    );
    const address = (name: string) =>
      resolveDesktopAppControlAddress({
        stateDir: f.at(name, "userdata"),
        platform: "linux",
        tempDir: f.at(),
        userId: undefined,
        joinPath: NodePath.join,
      }).address;
    assert.equal(address(".cp"), address(".t3"));
    assert.equal(address(".cp"), address(".cplane"));
    assert.notEqual(address(".cp"), address("archive"));
  });
  it("expands the winning override without initializing a default home", () => {
    using f = fixture();
    assert.equal(
      prepareStartupHome({ ...f.input, env: { CP_HOME: " ~/custom ", T3CODE_HOME: "other" } })
        .baseDir,
      f.at("custom"),
    );
    assert.deepEqual(NodeFS.readdirSync(f.at()), []);
  });
  it("recovers after publication of only the first alias", () => {
    using f = fixture();
    f.own(".t3");
    f.link(".t3", ".cplane");
    assert.equal(f.prepare(), f.at(".cp"));
    assert.equal(NodeFS.realpathSync(f.at(".cp")), f.at(".t3"));
  });
  it("converges concurrent fresh processes on one physical home", async () => {
    using f = fixture();
    const script = `import { prepareControlPlaneHome } from ${JSON.stringify(new URL("./homeMigration.ts", import.meta.url).href)};
      import { writeFileSync } from "node:fs";
      writeFileSync(prepareControlPlaneHome(${JSON.stringify(f.input)}).baseDir + "/" + process.pid, "test");`;
    await Promise.all(
      Array.from({ length: 3 }, () =>
        NodeUtil.promisify(NodeChildProcess.execFile)(process.execPath, [
          "--input-type=module",
          "-e",
          script,
        ]),
      ),
    );
    assert.lengthOf(NodeFS.readdirSync(f.at(".cp")), 4);
    assert.lengthOf(
      NodeFS.readdirSync(f.at()).filter((name) => name.startsWith(".cp-home-")),
      1,
    );
  });
  for (const state of ["complete", "rolled-back", "fresh"]) {
    it(`respects a previous ${state} decision without rewriting it`, () => {
      using f = fixture();
      f.own(".t3");
      f.own(".cplane");
      const record = f.at(".cplane/userdata/home-migration.json");
      const raw = JSON.stringify({ state, from: f.at(".t3"), version: "before" });
      NodeFS.writeFileSync(record, raw);
      const source = f.at(state === "rolled-back" ? ".t3" : ".cplane");
      assert.equal(NodeFS.realpathSync(f.prepare()), source);
      assert.equal(NodeFS.realpathSync(f.prepare({ mode: "rollback" })), source);
      assert.equal(NodeFS.readFileSync(record, "utf8"), raw);
    });
  }
  it("preserves explicit homes, dev and symlink pins", () => {
    using f = fixture();
    f.own("custom");
    f.link("custom", ".t3");
    assert.equal(f.prepare(), f.at(".t3"));
    assert.equal(f.prepare({ variant: "dev" }), f.at(".t3"));
    assert.equal(f.prepare({ env: { CP_HOME: "override", T3CODE_HOME: "old" } }), "override");
    assert.equal(f.prepare({ homeDir: "flag", env: { CPLANE_HOME: "other" } }), "flag");
    assert.isFalse(NodeFS.existsSync(f.at(".cp")));
  });
  it("keeps the legacy spelling when only userdata is shared", () => {
    using f = fixture();
    f.own(".cp");
    NodeFS.mkdirSync(f.at(".t3"));
    f.link(".cp/userdata", ".t3/userdata");
    assert.equal(f.prepare(), f.at(".t3"));
    assert.equal(f.prepare({ mode: "rollback" }), f.at(".t3"));
    assert.isFalse(NodeFS.existsSync(f.at(".cplane")));
    assert.isFalse(sameHomeDirectory(f.at(".t3"), f.at(".cp")));
    const address = (name: string) =>
      resolveDesktopAppControlAddress({
        stateDir: f.at(name, "userdata"),
        platform: "linux",
        tempDir: f.at(),
        userId: 42,
        joinPath: NodePath.join,
      }).address;
    assert.equal(address(".t3"), address(".cp"));
    NodeFS.renameSync(f.at(".cp/userdata"), f.at("archived"));
    assert.throws(() => address(".t3"), /ENOENT/);
  });
  it("keeps a userdata pin and an external rollback destination", () => {
    using f = fixture();
    f.own("custom");
    NodeFS.mkdirSync(f.at(".t3"));
    f.link("custom/userdata", ".t3/userdata");
    assert.equal(f.prepare(), f.at(".t3"));
    NodeFS.unlinkSync(f.at(".t3/userdata"));
    f.own(".cplane");
    NodeFS.writeFileSync(
      f.at(".cplane/userdata/home-migration.json"),
      JSON.stringify({ state: "rolled-back", from: f.at("custom") }),
    );
    assert.equal(f.prepare(), f.at("custom"));
    assert.isFalse(NodeFS.existsSync(f.at(".cp")));
  });
  for (const collision of [".cp", ".cplane", ".t3"]) {
    it(`does not clobber a file or dangling link at ${collision}`, () => {
      using f = fixture();
      NodeFS.writeFileSync(f.at(collision), "sentinel");
      assert.throws(() => f.prepare());
      assert.equal(NodeFS.readFileSync(f.at(collision), "utf8"), "sentinel");
      NodeFS.unlinkSync(f.at(collision));
      f.link("absent", collision);
      assert.throws(() => f.prepare());
      assert.equal(NodeFS.readlinkSync(f.at(collision)), f.at("absent"));
    });
  }
  it("rejects ambiguous and unrelated homes", () => {
    using f = fixture();
    f.own(".t3");
    f.own(".cplane");
    assert.throws(() => f.prepare());
    assert.isFalse(NodeFS.existsSync(f.at(".cp")));
    f.own(".cp");
    assert.throws(() => f.prepare({ env: { CP_HOME: f.at(".cp") } }));
    assert.throws(() => f.prepare());
    assert.isTrue(NodeFS.lstatSync(f.at(".cp")).isDirectory());
  });
  it("rejects linked metadata, nested userdata and invalid records before publication", () => {
    using f = fixture();
    f.own(".cplane");
    const record = f.at(".cplane/userdata/home-migration.json");
    NodeFS.writeFileSync(record, "invalid");
    assert.throws(() => f.prepare({ env: { T3CODE_HOME: f.at(".t3") } }));
    assert.throws(() => f.prepare());
    NodeFS.unlinkSync(record);
    f.link("absent", ".cplane/userdata/home-migration.json");
    assert.throws(() => f.prepare());
    NodeFS.unlinkSync(record);
    NodeFS.renameSync(f.at(".cplane/userdata/cplane-owner"), f.at("owner"));
    f.link("owner", ".cplane/userdata/cplane-owner");
    assert.throws(() => f.prepare());
    NodeFS.renameSync(f.at(".cplane/userdata"), f.at("data"));
    f.link("data", ".cplane/userdata");
    assert.throws(() => f.prepare());
    assert.isFalse(NodeFS.existsSync(f.at(".cp")));
    assert.isFalse(NodeFS.existsSync(f.at(".t3")));
  });
  it("blocks explicit creation of a parallel .cp and leaves other overrides alone", () => {
    using f = fixture();
    f.own(".t3");
    assert.throws(() => f.prepare({ env: { CP_HOME: "~/.cp" } }));
    assert.throws(() => f.prepare({ homeDir: f.at(".cp") }));
    f.link(".", "parent-alias");
    assert.throws(() => f.prepare({ homeDir: f.at("parent-alias/.cp") }));
    assert.isFalse(NodeFS.existsSync(f.at(".cp")));
    assert.equal(f.prepare({ env: { T3CODE_HOME: f.at(".t3") } }), f.at(".t3"));
    f.prepare();
    assert.equal(f.prepare({ env: { CP_HOME: f.at(".cp") } }), f.at(".cp"));
  });
  it("resumes a fresh publication and leaves abandoned staging directories alone", () => {
    using f = fixture();
    f.own(".cp-home-ABC123");
    f.own(".cp-home-unused");
    f.link(".cp-home-ABC123", ".cplane");
    assert.equal(NodeFS.realpathSync(f.prepare()), f.at(".cp-home-ABC123"));
    assert.equal(NodeFS.realpathSync(f.at(".t3")), f.at(".cp-home-ABC123"));
    assert.isTrue(NodeFS.existsSync(f.at(".cp-home-unused/userdata/cplane-owner")));
  });
  it("cannot publish over a separate .cp even with valid owners", () => {
    using f = fixture();
    f.own(".t3");
    f.own(".cp");
    assert.throws(() => f.prepare({ env: { CP_HOME: f.at(".cp") } }));
    assert.throws(() => f.prepare());
    assert.isFalse(NodeFS.existsSync(f.at(".cplane")));
  });
  it("does not activate a latent rollback record or recreate a missing source", () => {
    using f = fixture();
    f.own(".t3");
    NodeFS.writeFileSync(
      f.at(".t3/userdata/home-migration.json"),
      JSON.stringify({ state: "rolled-back", from: f.at(".t3") }),
    );
    assert.throws(() => f.prepare());
    NodeFS.renameSync(f.at(".t3"), f.at(".cplane"));
    assert.throws(() => f.prepare());
    assert.isFalse(NodeFS.existsSync(f.at(".t3")));
    assert.isFalse(NodeFS.existsSync(f.at(".cp")));
  });
});
