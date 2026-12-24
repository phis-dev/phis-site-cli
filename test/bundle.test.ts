import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repository = path.join(import.meta.dirname, "..");
let dir: string;
let bundle: string;

/* The host's copy must run where the Site's node_modules are broken or absent: the bundle alone, elsewhere. */
beforeAll(() => {
  execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: repository, stdio: "pipe" });
  dir = mkdtempSync(path.join(tmpdir(), "phis-site-bundle-"));
  bundle = path.join(dir, "phis-site.mjs");
  copyFileSync(path.join(repository, "dist", "phis-site.mjs"), bundle);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const run = (...args: string[]) => spawnSync(process.execPath, [bundle, ...args], { cwd: dir, encoding: "utf8", env: {} });

describe("the bundle without node_modules", () => {
  it("says its version and its commands", () => {
    const version = (JSON.parse(readFileSync(path.join(repository, "package.json"), "utf8")) as { version: string }).version;
    expect(run("--version").stdout.trim()).toBe(version);
    const help = run("--help");
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("phis-site release use");
    expect(readFileSync(bundle, "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
  });

  it("refuses with a message and exit code 1, without a stack", () => {
    const unknown = run("frobnicate");
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain("Unknown command: frobnicate");
    const nowhere = run("drain");
    expect(nowhere.status).toBe(1);
    expect(nowhere.stderr).toContain("No Site named");
    expect(`${unknown.stderr}${nowhere.stderr}`).not.toMatch(/\n\s+at /u);
  });
});
