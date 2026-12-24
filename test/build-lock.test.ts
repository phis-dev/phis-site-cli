import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { withPhisBuildLock } from "../src/build-lock.mts";
import { createPhisSiteContext } from "../src/context.mts";

/* The lock is `flock` itself, so these run it: a fake would only test the fake. */
let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "phis-build-lock-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const context = (sleeps: number[] = []) => createPhisSiteContext({
  paths: { hostDirectory: path.join(dir, "sites"), hostFile: path.join(dir, "host.json"), buildLockDirectory: dir },
  sleep: (ms) => { sleeps.push(ms); return new Promise((resolve) => setTimeout(resolve, 20)); },
});

describe.runIf(process.platform === "linux")("the host's build lock", () => {
  it("lets one build run and the other wait for it", async () => {
    const order: string[] = [];
    let finish!: () => void;
    const first = withPhisBuildLock(context(), () => order.push("first waits"), () => new Promise<void>((resolve) => {
      order.push("first builds");
      finish = () => { order.push("first done"); resolve(); };
    }));
    while (order.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    let waiting = false;
    const second = withPhisBuildLock(context(), () => { waiting = true; }, async () => { order.push("second builds"); });
    while (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(["first builds"]);
    finish();
    await Promise.all([first, second]);
    expect(order).toEqual(["first builds", "first done", "second builds"]);
  });

  it("gives as many slots as the host file says", async () => {
    writeFileSync(path.join(dir, "host.json"), JSON.stringify({ formatVersion: 1, concurrentBuilds: 2 }));
    let release!: () => void;
    let held = false;
    const first = withPhisBuildLock(context(), () => undefined, () => new Promise<void>((resolve) => { held = true; release = resolve; }));
    while (!held) await new Promise((resolve) => setTimeout(resolve, 10));
    let waited = false;
    await withPhisBuildLock(context(), () => { waited = true; }, async () => undefined);
    expect(waited).toBe(false);
    release();
    await first;
  });

  it("frees the lock when a build fails", async () => {
    await expect(withPhisBuildLock(context(), () => undefined, async () => { throw new Error("build broke"); })).rejects.toThrow("build broke");
    let waited = false;
    await withPhisBuildLock(context(), () => { waited = true; }, async () => undefined);
    expect(waited).toBe(false);
  });

  it("frees the lock when the process that holds it is killed", async () => {
    const holder = spawn(process.execPath, [
      "--disable-warning=ExperimentalWarning", "--experimental-strip-types", "--input-type=module", "-e",
      `import { withPhisBuildLock } from ${JSON.stringify(path.join(import.meta.dirname, "..", "src", "build-lock.mts"))};
       await withPhisBuildLock({ paths: { hostFile: ${JSON.stringify(path.join(dir, "host.json"))}, buildLockDirectory: ${JSON.stringify(dir)} }, now: () => Date.now(), sleep: async () => {} },
         () => {}, () => { process.stdout.write("held\\n"); return new Promise(() => setInterval(() => {}, 1000)); });`,
    ], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((resolve, reject) => {
      holder.stdout.once("data", () => resolve());
      holder.once("exit", (code) => reject(new Error(`holder exited ${code}`)));
    });
    let waited = false;
    const second = withPhisBuildLock(context(), () => { waited = true; holder.kill("SIGKILL"); }, async () => "ran");
    expect(await second).toBe("ran");
    expect(waited).toBe(true);
  });

  it("says how the operator creates a missing lock directory", async () => {
    const ctx = context();
    ctx.paths.buildLockDirectory = path.join(dir, "absent");
    await expect(withPhisBuildLock(ctx, () => undefined, async () => undefined)).rejects.toThrow(/install -d -m 0755/u);
  });
});
