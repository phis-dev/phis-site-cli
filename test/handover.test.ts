import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createTestHost, installPackage, type TestHost } from "./harness.ts";

let host: TestHost;
afterEach(() => host.close());

/** A Site's copy that writes what it was started with. */
function siteCopy(script?: string) {
  const directory = path.join(host.root, "node_modules", "@phis", "site-cli", "dist");
  mkdirSync(directory, { recursive: true });
  const record = path.join(host.dir, "handed.json");
  writeFileSync(path.join(directory, "phis-site.mjs"), script ?? `
    import { writeFileSync } from "node:fs";
    if (process.argv[2] === "--version") { console.log("0.18.0"); process.exit(0); }
    writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), handover: process.env.PHIS_SITE_CLI_HANDOVER }));
    process.exit(7);
  `);
  return () => JSON.parse(readFileSync(record, "utf8")) as { argv: string[]; handover: string };
}

/** The host copy: nothing handed it the command. */
async function asHostCopy() {
  host = await createTestHost();
  host.ctx.env = { PATH: process.env.PATH };
}

describe("the hand-over to the Site's copy", () => {
  it("runs a Site command with the Site's copy, which is told not to hand on, and takes its exit code", async () => {
    await asHostCopy();
    const handed = siteCopy();
    expect(await host.run("module", "list", "--site", "acme")).toBe(7);
    expect(handed()).toEqual({ argv: ["module", "list", "--site", "acme", "--path", host.root], handover: "1" });
  });

  it("finds the Site by the working directory and by the key word", async () => {
    await asHostCopy();
    const handed = siteCopy();
    host.ctx.cwd = path.join(host.root, "config");
    expect(await host.run("module", "list")).toBe(7);
    expect(handed().argv).toEqual(["module", "list", "--path", host.root]);
    host.ctx.cwd = host.dir;
    expect(await host.run("update", "acme")).toBe(7);
    expect(handed().argv).toEqual(["update", "acme", "--path", host.root]);
  });

  it("stops where the copy is missing, and runs nothing instead", async () => {
    await asHostCopy();
    rmSync(path.join(host.root, "node_modules", "@phis", "site-cli"), { recursive: true });
    expect(await host.run("module", "list", "--site", "acme")).toBe(1);
    expect(host.err.join("\n")).toMatch(/has no phis-site of its own .*phis-site reconcile acme --install/u);
    expect(host.out).toEqual([]);
  });

  it("stops where the copy does not start", async () => {
    await asHostCopy();
    siteCopy("this is not javascript (");
    expect(await host.run("module", "list", "--site", "acme")).toBe(1);
    expect(host.err.join("\n")).toMatch(/is broken: .*phis-site reconcile acme --install/u);
  });

  it("stops where the copy and its package disagree", async () => {
    await asHostCopy();
    siteCopy();
    installPackage(host.root, "@phis/site-cli", "0.18.9");
    expect(await host.run("module", "list", "--site", "acme")).toBe(1);
    expect(host.err.join("\n")).toContain("is broken");
  });

  it("runs a host command itself, with or without a copy", async () => {
    await asHostCopy();
    rmSync(path.join(host.root, "node_modules", "@phis", "site-cli"), { recursive: true });
    expect(await host.run("release", "list", "--site", "acme")).toBe(0);
  });

  it("does not hand on in the Site's copy", async () => {
    host = await createTestHost();
    siteCopy();
    expect(await host.run("module", "list", "--site", "acme")).toBe(0);
    expect(host.out.join("\n")).toContain("acme: none");
  });
});
