import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { readPhisSiteBuildReport } from "@phis/contracts/site-host";

import { tryPhisLock } from "../src/build-lock.mts";
import { PHIS_SITE_COMMANDS } from "../src/commands/index.mts";
import { assertPhisSecretMode } from "../src/keys.mts";
import { resolvePhiSitePackageEnvironment, runPhiSitePackageCommand } from "../src/scaffold.mts";
import { createTestHost, installPackage, writeJson, type TestHost } from "./harness.ts";
import { CAN_LINK_FILES } from "./symlinks.ts";

let host: TestHost;
afterEach(() => host.close());

const listFile = () => path.join(host.root, "config", "phis-modules.json");
const said = () => host.err.join("\n");
const acme = ["--site", "acme"];

/** Stands in for the package manager and notes what the projection held when the build ran. */
function fakeBuild(seen: { commands: string[]; projection: string[] }) {
  host.ctx.runPackage = async (root, _manager, args) => {
    seen.commands.push(args.join(" "));
    if (args[0] === "install") installPackage(root, "@acme/shop", "2.1.0");
    if (args.join(" ") !== "run build") return;
    seen.projection.push(readFileSync(path.join(root, "src", "generated", "site-module-packages.json"), "utf8"));
    seen.projection.push(readFileSync(path.join(root, "src", "generated", "site-modules.ts"), "utf8"));
    mkdirSync(path.join(root, ".next", "standalone", ".next"), { recursive: true });
    mkdirSync(path.join(root, ".next", "static"), { recursive: true });
    writeFileSync(path.join(root, ".next", "standalone", "server.js"), "");
    writeFileSync(path.join(root, ".next", "static", "main.js"), "built");
    writeFileSync(path.join(root, ".next", "BUILD_ID"), "build-1");
  };
}

describe("a Site without a Module list", () => {
  it.each([
    [["update"]], [["module", "list"]], [["module", "add", "--package", "@acme/x"]], [["module", "del", "--package", "@acme/x"]],
    [["module", "sync"]], [["module", "check"]], [["module", "media", "list"]], [["module", "products", "list"]],
    [["report", "--development"]], [["check"]],
  ])("is refused by %j, which says where the list comes from", async (argv) => {
    host = await createTestHost();
    rmSync(listFile());
    expect(await host.run(...argv, ...acme)).toBe(1);
    expect(said()).toContain("config/phis-modules.json");
    expect(said()).toContain('{"formatVersion":1,"modules":[]}');
    expect(said()).toContain("sites.acme.modules");
    expect(existsSync(path.join(host.root, "src"))).toBe(false);
    expect(existsSync(listFile())).toBe(false);
  });

  it("is refused where the list is the null the upgrade's query gives a Site without entry", async () => {
    host = await createTestHost();
    writeFileSync(listFile(), JSON.stringify({ formatVersion: 1, modules: null }));
    expect(await host.run("module", "list", ...acme)).toBe(1);
    expect(said()).toContain("modules must be a list");
    expect(said()).toContain("sites.acme.modules");
  });

  it("is not made by reconcile, and is by init", async () => {
    host = await createTestHost();
    rmSync(listFile());
    expect(await host.run("reconcile", "acme")).toBe(0);
    expect(existsSync(listFile())).toBe(false);
    rmSync(host.root, { recursive: true });
    mkdirSync(path.join(host.root, "config"), { recursive: true });
    writeFileSync(path.join(host.root, "config", "phis-site-credential"), "key", { mode: 0o600 });
    expect(await host.run("init", "acme", "--api-base-url", host.core.url)).toBe(0);
    expect(JSON.parse(readFileSync(listFile(), "utf8"))).toEqual({ formatVersion: 1, modules: [] });
  });
});

describe.runIf(CAN_LINK_FILES && process.platform === "linux")("the Module projection of a build", () => {
  it.each([
    ["a fresh clone, which has no src/generated", false],
    ["a Module added before it was installed", true],
  ])("is written after the install: %s", async (_name, added) => {
    host = await createTestHost();
    if (added) expect(await host.run("module", "add", "--package", "@acme/shop", "--spec", "2.1.0", ...acme)).toBe(0);
    else writeJson(listFile(), { formatVersion: 1, modules: [{ packageName: "@acme/shop", origin: "resolved", spec: "2.1.0" }] });
    const seen = { commands: [] as string[], projection: [] as string[] };
    fakeBuild(seen);
    expect(await host.run("update", "acme")).toBe(0);
    expect(seen.projection[0]).toContain("@acme/shop");
    expect(seen.projection[1]).toContain('from "@acme/shop/server"');
  });
});

describe("module add", () => {
  it("refuses a name or spec the list cannot hold before it writes anything", async () => {
    host = await createTestHost();
    const before = readFileSync(path.join(host.root, "package.json"), "utf8");
    for (const name of ["@phis/shop@1.0.0", "@Acme/Shop"]) {
      expect(await host.run("module", "add", "--package", name, "--spec", "1.0.0", ...acme)).toBe(1);
    }
    expect(said()).toContain("cannot be added");
    expect(readFileSync(path.join(host.root, "package.json"), "utf8")).toBe(before);
    expect(JSON.parse(readFileSync(listFile(), "utf8")).modules).toEqual([]);
    expect(await host.run("module", "list", ...acme)).toBe(0);
  });
});

describe("root", () => {
  it("runs no command, and is told whom to run it as", async () => {
    host = await createTestHost();
    host.ctx.uid = () => 0;
    for (const command of PHIS_SITE_COMMANDS) {
      host.err.length = 0;
      expect({ command: command.name, code: await host.run(...command.name.split(" "), ...acme) }).toEqual({ command: command.name, code: 1 });
      expect(said()).toContain("phis-site does not run as root.");
      expect(said()).toContain(host.root);
      expect(said()).toMatch(/sudo -u \S+ phis-site/u);
    }
    expect(host.core.requests).toEqual([]);
    expect(host.systemctl).toEqual([]);
    expect(existsSync(path.join(host.root, ".phis", "switch.lock"))).toBe(false);
  });

  it("is told the same where there is no Site directory yet", async () => {
    host = await createTestHost();
    host.ctx.uid = () => 0;
    expect(await host.run("credential", "generate", "--out", path.join(host.dir, "key"))).toBe(1);
    expect(said()).toContain("User= in the Site's build unit");
    expect(existsSync(path.join(host.dir, "key"))).toBe(false);
  });

  it("may still ask for the version and the help", async () => {
    host = await createTestHost();
    host.ctx.uid = () => 0;
    for (const argv of [["--version"], ["--help"], ["help"], [], ["release", "use", "--help"]]) {
      expect(await host.run(...argv)).toBe(0);
    }
  });
});

describe.runIf(process.platform === "linux" && process.getuid?.() !== 0)("the directory the Site's copy starts in", () => {
  /** A copy that notes where it was started and writes to its `--out`. */
  async function asHostCopy() {
    host = await createTestHost();
    host.ctx.env = { PATH: process.env.PATH };
    const directory = path.join(host.root, "node_modules", "@phis", "site-cli", "dist");
    mkdirSync(directory, { recursive: true });
    const record = path.join(host.dir, "started.json");
    writeFileSync(path.join(directory, "phis-site.mjs"), `import { writeFileSync } from "node:fs";
      if (process.argv[2] === "--version") { console.log("0.18.0"); process.exit(0); }
      const argv = process.argv.slice(2);
      writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv, cwd: process.cwd() }));
      const out = argv.indexOf("--out");
      if (out >= 0) { try { writeFileSync(argv[out + 1], "exported"); } catch {} }`);
    return () => JSON.parse(readFileSync(record, "utf8")) as { argv: string[]; cwd: string };
  }

  it("is the Site's, also where the caller's cannot be entered", async () => {
    const started = await asHostCopy();
    const locked = path.join(host.dir, "locked");
    mkdirSync(locked, { mode: 0o000 });
    host.ctx.cwd = locked;
    try {
      expect(await host.run("module", "list", ...acme)).toBe(0);
      expect(started().cwd).toBe(realpathSync(host.root));
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  it("leaves paths meaning what the caller typed", async () => {
    const started = await asHostCopy();
    const caller = path.join(host.dir, "caller");
    mkdirSync(caller);
    host.ctx.cwd = caller;
    expect(await host.run("export", "--out", "site.json", "--token-file=../token", ...acme)).toBe(0);
    expect(readFileSync(path.join(caller, "site.json"), "utf8")).toBe("exported");
    expect(started().argv).toContain(`--token-file=${path.join(host.dir, "token")}`);
    expect(await host.run("media", "import", "--file", "a.png", "--file", "b.png", "--folder", "x/y", ...acme)).toBe(0);
    expect(started().argv.slice(0, 8)).toEqual(
      ["media", "import", "--file", path.join(caller, "a.png"), "--file", path.join(caller, "b.png"), "--folder", "x/y"],
    );
    expect(await host.run("addon", "command", "--addon", "a", "--command", "c", "--input", "@in.json", ...acme)).toBe(0);
    expect(started().argv).toContain(`@${path.join(caller, "in.json")}`);
    expect(await host.run("module", "list", "--site", "acme", "--path", "../sites/acme")).toBe(0);
    expect(started().argv.at(-1)).toBe(host.root);
  });
});

describe.runIf(CAN_LINK_FILES && process.platform === "linux")("the pool after a build", () => {
  const pooled = () => {
    const directory = path.join(host.root, "static-pool", "releases");
    return existsSync(directory) ? readdirSync(directory) : [];
  };
  async function holdSwitchLock() {
    mkdirSync(path.join(host.root, ".phis"), { recursive: true });
    const held = await tryPhisLock(path.join(host.root, ".phis", "switch.lock"));
    if (held === "busy") throw new Error("the lock is taken");
    return held;
  }

  it("is synced once a running switch has ended", async () => {
    host = await createTestHost();
    fakeBuild({ commands: [], projection: [] });
    const held = await holdSwitchLock();
    let waits = 0;
    const sleep = host.ctx.sleep;
    host.ctx.sleep = async (ms) => {
      expect(pooled()).toEqual([]);
      if (++waits === 3) await held.release();
      await sleep(ms);
    };
    expect(await host.run("update", "acme")).toBe(0);
    expect(waits).toBeGreaterThanOrEqual(3);
    expect(pooled()).toHaveLength(1);
  });

  it("is left alone, and the build holds, where the switch does not end", async () => {
    host = await createTestHost();
    fakeBuild({ commands: [], projection: [] });
    const held = await holdSwitchLock();
    try {
      expect(await host.run("update", "acme")).toBe(0);
      expect(said()).toContain("the static pool was not updated");
      expect(pooled()).toEqual([]);
    } finally {
      await held.release();
    }
  });
});

describe("what the Site's account can change", () => {
  async function asHostCopy(uid: number) {
    host = await createTestHost();
    host.ctx.env = { PATH: process.env.PATH };
    host.ctx.uid = () => uid;
    const directory = path.join(host.root, "node_modules", "@phis", "site-cli", "dist");
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "phis-site.mjs"), `import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(path.join(host.dir, "ran"))}, "");
      console.log("0.18.0");`);
  }

  it.each([
    ["root", 0, "phis-site does not run as root"],
    ["another account", 4242, "it is not run as uid 4242"],
  ])("is not handed to as %s", async (_name, uid, message) => {
    await asHostCopy(uid);
    for (const argv of [["module", "list", ...acme], ["update", "acme"], ["check", ...acme]]) {
      expect(await host.run(...argv)).toBe(1);
    }
    expect(said()).toContain(message);
    expect(said()).toContain("sudo -u");
    expect(existsSync(path.join(host.dir, "ran"))).toBe(false);
  });

  it("is installed by neither init nor reconcile for root", async () => {
    host = await createTestHost();
    host.ctx.uid = () => 0;
    const installed: unknown[] = [];
    host.ctx.runPackage = async (...args) => { installed.push(args); };
    expect(await host.run("reconcile", "acme", "--install")).toBe(1);
    rmSync(host.root, { recursive: true });
    mkdirSync(path.join(host.root, "config"), { recursive: true });
    expect(await host.run("init", "acme", "--api-base-url", host.core.url, "--install")).toBe(1);
    expect(installed).toEqual([]);
    expect(host.core.requests).toEqual([]);
  });

  it("is given up where the copy does not answer --version", async () => {
    await asHostCopy(process.getuid?.() ?? 0);
    host.ctx.uid = () => process.getuid?.();
    host.ctx.handoverProbeTimeoutMs = 200;
    writeFileSync(path.join(host.root, "node_modules", "@phis", "site-cli", "dist", "phis-site.mjs"), "setInterval(() => {}, 1000);");
    expect(await host.run("module", "list", ...acme)).toBe(1);
    expect(said()).toContain("did not answer within 0.2 s");
  });
});

describe.runIf(CAN_LINK_FILES && process.platform !== "win32")("reconcile on a tree the Site's account writes", () => {
  it("rejects a manifest that names a path outside the Site, and removes nothing", async () => {
    host = await createTestHost();
    const outside = path.join(host.dir, "sites", "outside");
    writeFileSync(outside, "keep");
    const { createHash } = await import("node:crypto");
    writeJson(path.join(host.root, ".phis", "scaffold-manifest.json"), {
      version: 3, siteKey: "acme", files: { "../outside": createHash("sha256").update("keep").digest("hex") },
    });
    expect(await host.run("reconcile", "acme")).toBe(1);
    expect(said()).toContain("no path inside the Site");
    expect(readFileSync(outside, "utf8")).toBe("keep");
  });

  it.each([["src/app", "directory"], [".gitignore", "file"]])("writes nothing through the linked %s", async (linked, kind) => {
    host = await createTestHost();
    const elsewhere = path.join(host.dir, "elsewhere");
    if (kind === "directory") mkdirSync(elsewhere);
    else writeFileSync(elsewhere, "secret\n");
    mkdirSync(path.dirname(path.join(host.root, linked)), { recursive: true });
    symlinkSync(elsewhere, path.join(host.root, linked));
    expect(await host.run("reconcile", "acme")).toBe(1);
    expect(said()).toContain("is a link");
    if (kind === "file") expect(readFileSync(elsewhere, "utf8")).toBe("secret\n");
    expect(existsSync(path.join(host.root, "next.config.ts"))).toBe(false);
  });
});

describe("an interrupted init", () => {
  async function interrupted() {
    host = await createTestHost();
    rmSync(host.root, { recursive: true, force: true });
    await mkdir(path.join(host.root, "config"), { recursive: true });
    await writeFile(path.join(host.root, "config", "phis-site-credential"), "key", { mode: 0o600 });
    await mkdir(path.join(host.root, ".phis"));
    await writeFile(path.join(host.root, ".phis", "init-pending"), "acme\n");
    await writeFile(path.join(host.root, "next.config.ts"), "half");
  }

  it("is finished by init again, and reconcile says so", async () => {
    await interrupted();
    expect(await host.run("reconcile", "acme")).toBe(1);
    expect(said()).toContain("phis-site init acme --api-base-url");
    expect(await host.run("init", "acme", "--api-base-url", host.core.url)).toBe(0);
    expect(existsSync(path.join(host.root, ".phis", "init-pending"))).toBe(false);
    expect(await readFile(path.join(host.root, "next.config.ts"), "utf8")).not.toBe("half");
    expect(await host.run("reconcile", "acme")).toBe(0);
  });

  it("starts over where only the empty .phis was made", async () => {
    await interrupted();
    rmSync(path.join(host.root, ".phis", "init-pending"));
    rmSync(path.join(host.root, "next.config.ts"));
    expect(await host.run("init", "acme", "--api-base-url", host.core.url)).toBe(0);
  });
});

describe.runIf(process.platform !== "win32")("secrets and the package manager", () => {
  it("accepts a secret that only its owner reads and refuses one others may", async () => {
    host = await createTestHost();
    const file = path.join(host.dir, "secret");
    writeFileSync(file, "x", { mode: 0o400 });
    expect(() => assertPhisSecretMode(file)).not.toThrow();
    chmodSync(file, 0o640);
    expect(() => assertPhisSecretMode(file)).toThrow(/make it 0600/u);
  });

  it("refuses a Server Actions key others may read", async () => {
    host = await createTestHost();
    const file = path.join(host.root, "config", "next-server-actions-key");
    writeFileSync(file, `${"A".repeat(43)}=`);
    chmodSync(file, 0o644);
    expect(await host.run("actions-key", "rotate", ...acme)).toBe(1);
    expect(said()).toContain("make it 0600");
  });

  it("gives an account without a writable home a cache and a home in the Site", async () => {
    host = await createTestHost();
    const bare = resolvePhiSitePackageEnvironment(host.root, { HOME: "/nonexistent" });
    expect(bare.npm_config_cache).toBe(path.join(host.root, ".phis", "npm-cache"));
    expect(bare.HOME).toBe(path.join(host.root, ".phis", "home"));
    expect(statSync(bare.HOME!).isDirectory()).toBe(true);
    const own = resolvePhiSitePackageEnvironment(host.root, { HOME: host.dir, npm_config_cache: "/mine" });
    expect(own).toEqual({ HOME: host.dir, npm_config_cache: "/mine" });
  });

  it("runs the manager with that environment", async () => {
    host = await createTestHost();
    const bin = path.join(host.dir, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "pnpm"), "#!/bin/sh\necho \"$HOME|$npm_config_cache\"\n", { mode: 0o755 });
    let output = "";
    await runPhiSitePackageCommand(host.root, "pnpm", ["install"], {
      HOME: "/nonexistent", npm_config_cache: "", PATH: `${bin}:${process.env.PATH}`,
    }, (chunk) => { output += String(chunk); });
    expect(output.trim()).toBe(`${host.root}/.phis/home|${host.root}/.phis/npm-cache`);
  });
});

describe("the platform", () => {
  const linuxOnly = [
    ["update", "acme"], ["build-run", "acme"], ["release", "list"], ["release", "use", "x"], ["release", "rollback"],
    ["release", "prune"], ["restart"], ["drain"], ["undrain"], ["static", "sync"], ["static", "list"],
  ];
  const refused = "needs a Linux host and this one is";

  it.each(["win32", "darwin"] as const)("refuses the commands that build and run a Site on %s, at once", async (platform) => {
    host = await createTestHost();
    host.ctx.platform = platform;
    for (const argv of linuxOnly) {
      host.err.length = 0;
      expect(await host.run(...argv, ...acme)).toBe(1);
      expect(said()).toContain(`${refused} ${platform}:`);
    }
    expect(host.core.requests).toEqual([]);
    expect(host.systemctl).toEqual([]);
  });

  it("refuses none of them on linux", async () => {
    host = await createTestHost();
    host.ctx.platform = "linux";
    host.ctx.runPackage = async () => { throw new Error("not built here"); };
    for (const argv of linuxOnly) await host.run(...argv, ...acme);
    expect(said()).not.toContain(refused);
  });

  it.each(["win32", "darwin"] as const)("lets the rest work on %s", async (platform) => {
    host = await createTestHost();
    host.ctx.platform = platform;
    expect(await host.run("module", "list", ...acme)).toBe(0);
    expect(await host.run("reconcile", "acme")).toBe(0);
    expect(await host.run("report", "--development", ...acme)).toBe(0);
    expect(await host.run("credential", "generate", "--out", path.join(host.dir, "key"))).toBe(0);
    expect(said()).not.toContain(refused);
  });
});

describe("what a terminal is shown", () => {
  it("has no control characters of Core's in a host command", async () => {
    host = await createTestHost();
    host.core.answers["GET /api/v1/site/build-report"] = () => ({ status: 500, body: { error: "bad\u001b[2Jthing\r" } });
    expect(await host.run("report", "--development", ...acme)).toBe(1);
    expect(said()).toContain("bad[2Jthing.");
    expect(said()).not.toMatch(/[\u001b\r]/u);
  });

  it("is not asked over plain http beyond this host, where the Site's key would be readable", async () => {
    host = await createTestHost();
    expect(await host.run("check", "--url", "http://site.example", ...acme)).toBe(1);
    expect(said()).toContain("https address, or http on this host only");
    expect(host.core.requests).toEqual([]);
  });
});

describe.runIf(CAN_LINK_FILES && process.platform === "linux")("an update whose build unit still runs", () => {
  it("waits for the earlier build before it asks for its own", async () => {
    host = await createTestHost({ buildUnit: true });
    const seen = { commands: [] as string[], projection: [] as string[] };
    fakeBuild(seen);
    const request = path.join(host.root, ".phis", "build", "request.json");
    const calls: string[] = [];
    let running = 2;
    host.ctx.systemctl = async (args) => {
      calls.push(args[0]!);
      if (args[0] === "is-active") {
        // Nothing of this call's is written while the earlier one builds.
        expect(existsSync(request)).toBe(false);
        return running-- > 0 ? { code: 3, output: "activating" } : { code: 3, output: "inactive" };
      }
      return { code: await host.run("build-run", "acme"), output: "" };
    };
    expect(await host.run("update", "acme")).toBe(0);
    expect(calls).toEqual(["is-active", "is-active", "is-active", "start"]);
    expect(said()).toContain("An earlier build is still running");
    const reports = host.core.requests.filter((entry) => entry.method === "POST");
    expect(readPhisSiteBuildReport(JSON.parse(reports.at(-1)!.body)).releases).toHaveLength(1);
  });
});
