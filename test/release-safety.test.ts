import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { readPhisSiteBuildReport } from "@phis/contracts/site-host";

import { tryPhisLock } from "../src/build-lock.mts";
import { PHIS_SITE_REPORT_BYTES_MAX } from "../src/report.mts";
import { createTestHost, linkRelease, type TestHost } from "./harness.ts";
import { CAN_LINK_FILES } from "./symlinks.ts";

let host: TestHost;
afterEach(() => host.close());

const reports = () => host.core.requests.filter((request) => request.method === "POST");
const drainFile = (instance: number) => path.join(host.dir, "run", `phis-site-acme@${instance}`, "drain");
const use = (...args: string[]) => host.run("release", "use", ...args, "--site", "acme");
const rollback = (...args: string[]) => host.run("release", "rollback", ...args, "--site", "acme");

/** Two instances on the old release, and a new one to switch to. */
async function twoOnOld() {
  host = await createTestHost({ instances: 2 });
  host.release("2026-01-old");
  host.release("2026-02-new");
  linkRelease(host, "current@1", "2026-01-old");
  linkRelease(host, "current@2", "2026-01-old");
}

function interruptible() {
  const state: { interrupt: (signal: string) => void; disposed: boolean } = { interrupt: () => undefined, disposed: false };
  host.ctx.onInterrupt = (handler) => {
    state.interrupt = handler;
    return () => { state.disposed = true; };
  };
  return state;
}

describe.runIf(CAN_LINK_FILES && process.platform === "linux")("switching safely", () => {
  it("refuses a second switch, restart or prune of the Site at once while one works", async () => {
    await twoOnOld();
    mkdirSync(path.join(host.root, ".phis"), { recursive: true });
    const held = await tryPhisLock(path.join(host.root, ".phis", "switch.lock"));
    if (held === "busy") throw new Error("the lock is taken");
    try {
      expect(await use("2026-02-new")).toBe(1);
      expect(await rollback()).toBe(1);
      expect(await host.run("restart", "--site", "acme")).toBe(1);
      expect(await host.run("release", "prune", "--keep", "1", "--site", "acme")).toBe(1);
      expect(host.err.filter((line) => line.includes("works on acme right now"))).toHaveLength(4);
      expect(host.systemctl).toEqual([]);
      expect(host.linkOf("1")).toBe("2026-01-old");
    } finally {
      await held.release();
    }
    expect(await use("2026-02-new")).toBe(0);
  });

  it("rolls every instance back to what it ran before the last run, and back again", async () => {
    await twoOnOld();
    host.ready[52101] = (release) => ({ ready: release === "2026-01-old", release });
    expect(await use("2026-02-new")).toBe(1);
    expect([host.linkOf("1"), host.linkOf("2")]).toEqual(["2026-02-new", "2026-01-old"]);

    host.systemctl.length = 0;
    expect(await rollback()).toBe(0);
    expect(host.out.join("\n")).toContain("Instance 2 already runs 2026-01-old: nothing to switch.");
    expect([host.linkOf("1"), host.linkOf("2")]).toEqual(["2026-01-old", "2026-01-old"]);
    expect(host.systemctl).toHaveLength(1);

    expect(await rollback()).toBe(0);
    expect([host.linkOf("1"), host.linkOf("2")]).toEqual(["2026-02-new", "2026-01-old"]);
  });

  it("keeps what rollback leads to when it prunes", async () => {
    host = await createTestHost();
    for (const id of ["2026-01-a", "2026-02-b", "2026-03-c"]) host.release(id);
    linkRelease(host, "current", "2026-01-a");
    expect(await use("2026-02-b")).toBe(0);
    // Out of the pool, so only the record keeps it.
    rmSync(path.join(host.root, "static-pool", "releases"), { recursive: true });
    expect(await host.run("release", "prune", "--keep", "1", "--site", "acme")).toBe(0);
    expect(readdirSync(path.join(host.root, ".phis", "releases")).sort()).toEqual(["2026-01-a", "2026-02-b", "2026-03-c"]);
  });

  it("removes old leftovers of cut-short builds, but none while a build holds the Site", async () => {
    host = await createTestHost();
    host.release("2026-01-a");
    const releases = path.join(host.root, ".phis", "releases");
    for (const name of [".staging-old", ".staging-new"]) mkdirSync(path.join(releases, name));
    host.ctx.now = () => Date.now();
    const twoDaysAgo = new Date(Date.now() - 48 * 3600 * 1000);
    utimesSync(path.join(releases, ".staging-old"), twoDaysAgo, twoDaysAgo);
    mkdirSync(path.join(host.root, ".phis", "build"), { recursive: true });
    const held = await tryPhisLock(path.join(host.root, ".phis", "build", "site.lock"));
    if (held === "busy") throw new Error("the lock is taken");
    expect(await host.run("release", "prune", "--keep", "5", "--site", "acme")).toBe(0);
    expect(readdirSync(releases)).toContain(".staging-old");
    await held.release();
    expect(await host.run("release", "prune", "--keep", "5", "--site", "acme")).toBe(0);
    expect(readdirSync(releases).sort()).toEqual([".staging-new", "2026-01-a"]);
  });

  it("stops before touching anything where the history cannot be read or written", async () => {
    await twoOnOld();
    const file = path.join(host.root, ".phis", "release-history.json");
    writeFileSync(file, "{");
    expect(await use("2026-02-new")).toBe(1);
    rmSync(file);
    // The name the file is written under is taken by a directory.
    mkdirSync(`${file}.${process.pid}.tmp`);
    expect(await use("2026-02-new")).toBe(1);
    expect(host.err.join("\n")).toContain("cannot be written; nothing was switched");
    expect(host.systemctl).toEqual([]);
    expect([host.linkOf("1"), host.linkOf("2")]).toEqual(["2026-01-old", "2026-01-old"]);
    expect(existsSync(drainFile(1))).toBe(false);
  });

  it("puts the instance back when a signal cuts the switch short", async () => {
    await twoOnOld();
    const signals = interruptible();
    host.systemctlCode = () => {
      if (host.systemctl.length === 1) signals.interrupt("SIGINT");
      return 0;
    };
    expect(await use("2026-02-new")).toBe(1);
    expect(host.err.join("\n")).toContain("Instance 1 was not switched to 2026-02-new: interrupted by SIGINT. It is back on 2026-01-old and ready.");
    expect([host.linkOf("1"), host.linkOf("2")]).toEqual(["2026-01-old", "2026-01-old"]);
    expect(host.systemctl).toHaveLength(2);
    expect(existsSync(drainFile(1))).toBe(false);
    expect(signals.disposed).toBe(true);
  });

  it("leaves the instance as it was when the signal comes during the drain wait", async () => {
    await twoOnOld();
    const signals = interruptible();
    host.ctx.sleep = async () => signals.interrupt("SIGTERM");
    expect(await use("2026-02-new")).toBe(1);
    expect(host.err.join("\n")).toContain("interrupted by SIGTERM. Nothing about it was changed");
    expect(host.systemctl).toEqual([]);
    expect(host.linkOf("1")).toBe("2026-01-old");
    expect(existsSync(drainFile(1))).toBe(false);
  });

  it("says what is left to do where the put-back fails, and keeps the instance out of rotation", async () => {
    await twoOnOld();
    host.systemctlCode = () => 1;
    host.ready[52001] = () => null;
    expect(await use("2026-02-new")).toBe(1);
    const said = host.err.join("\n");
    expect(said).toContain("Its link is back on 2026-01-old, but it is not ready");
    expect(said).toContain("systemctl restart phis-site-acme@1.service");
    expect(said).toContain("phis-site undrain --instance 1");
    expect(existsSync(drainFile(1))).toBe(true);
  });

  it("keeps a failed first switch out of rotation and names the stop", async () => {
    host = await createTestHost({ instances: 2 });
    host.release("2026-02-new");
    host.ready[52001] = () => ({ ready: false, release: null });
    expect(await use("2026-02-new", "--instance", "1")).toBe(1);
    expect(host.err.join("\n")).toContain("As root: systemctl stop phis-site-acme@1.service.");
    expect(host.linkOf("1")).toBe("");
    expect(existsSync(drainFile(1))).toBe(true);
  });

  it("leaves a broken instance link by release use, and names a link of no instance", async () => {
    host = await createTestHost();
    host.release("2026-02-new");
    linkRelease(host, "current", "2026-00-gone");
    symlinkSync(".phis/releases/2026-00-gone", path.join(host.root, "current@7"));
    expect(await use("2026-02-new")).toBe(0);
    expect(host.linkOf("single")).toBe("2026-02-new");
    const said = host.err.join("\n");
    expect(said).toMatch(/current@7 \(a link to .*\) leads nowhere; it is left out\./u);
    expect(said).toContain("current@7 is the link of no instance in the host file; it is left alone.");
    expect(readdirSync(host.root)).toContain("current@7");
  });

  it("reports nothing while an instance runs a release that cannot be described", async () => {
    await twoOnOld();
    host.release("2025-12-before", { siteCliVersion: undefined, packages: undefined });
    rmSync(path.join(host.root, "current@2"));
    linkRelease(host, "current@2", "2025-12-before");
    expect(await host.run("report", "--site", "acme")).toBe(3);
    expect(host.err.join("\n")).toContain("Nothing was reported to Core: instance 2 runs 2025-12-before");
    expect(await use("2026-02-new", "--instance", "1")).toBe(3);
    expect(reports()).toEqual([]);
    expect(await use("2026-02-new", "--instance", "2")).toBe(0);
    expect(reports()).toHaveLength(1);
    expect(host.err.join("\n")).toContain("2025-12-before is not reported: built before 0.18");
  });

  it("leaves old releases that do not run out of a report too large for Core", async () => {
    host = await createTestHost();
    const packages = Array.from({ length: 200 }, (_, index) => ({ name: `@acme/module-with-a-long-name-${index}`, version: "1.2.3" }));
    for (let index = 10; index < 50; index += 1) host.release(`2026-${index}`, { packages });
    linkRelease(host, "current", "2026-10");
    expect(await host.run("report", "--site", "acme")).toBe(0);
    const [sent] = reports();
    expect(Buffer.byteLength(sent!.body)).toBeLessThanOrEqual(PHIS_SITE_REPORT_BYTES_MAX);
    const releases = readPhisSiteBuildReport(JSON.parse(sent!.body)).releases.map((entry) => entry.releaseId);
    expect(releases.slice(0, 2)).toEqual(["2026-10", "2026-49"]);
    expect(host.err.join("\n")).toContain("the report would be larger than Core takes");
  });

  it("holds its locks in a process group of their own, so a Ctrl-C does not free them", async () => {
    host = await createTestHost();
    const file = path.join(host.dir, "lock");
    const held = await tryPhisLock(file);
    if (held === "busy") throw new Error("the lock is taken");
    const children = await new Promise<string>((resolve) => {
      const ps = spawn("ps", ["-o", "pgid=,cmd=", "--ppid", String(process.pid)]);
      let output = "";
      ps.stdout.on("data", (chunk) => { output += String(chunk); });
      ps.on("close", () => resolve(output));
    });
    const holder = children.split("\n").find((entry) => entry.includes(file) && entry.includes("flock"))!;
    const own = readFileSync(`/proc/${process.pid}/stat`, "utf8").split(") ")[1]!.split(" ")[2];
    expect(holder.trim().split(/\s+/u)[0]).not.toBe(own);
    await held.release();
  });
});
