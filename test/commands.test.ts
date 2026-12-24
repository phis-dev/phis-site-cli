import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createTestHost, installPackage, linkRelease, writeJson, type TestHost } from "./harness.ts";
import { CAN_LINK_FILES } from "./symlinks.ts";

let host: TestHost;
afterEach(() => host.close());

const modulesFile = () => JSON.parse(readFileSync(path.join(host.root, "config", "phis-modules.json"), "utf8"));
const usage = (blocks: number) => ({
  body: { packageName: "@acme/status", blocks, areas: blocks ? [{ area: "app", blocks, entries: [{ kind: "area", path: null, ownerModuleId: null, presetKey: null, blocks }] }] : [] },
});

describe("module add and del", () => {
  async function withModule() {
    host = await createTestHost();
    expect(await host.run("module", "add", "--package", "@acme/status", "--spec", "^1.0.0", "--site", "acme")).toBe(0);
  }

  it("records the Module in the Site's own list and its dependency", async () => {
    await withModule();
    expect(modulesFile()).toEqual({ formatVersion: 1, modules: [{ packageName: "@acme/status", origin: "resolved", spec: "^1.0.0" }] });
    expect(JSON.parse(readFileSync(path.join(host.root, "package.json"), "utf8")).dependencies["@acme/status"]).toBe("^1.0.0");
    expect(existsSync(path.join(host.root, "src", "generated", "site-modules.ts"))).toBe(true);
    expect(await host.run("module", "list", "--site", "acme")).toBe(0);
    expect(host.out.join("\n")).toContain("@acme/status  origin=resolved  spec=^1.0.0");
  });

  it("asks Core where the blocks stand and refuses to remove a drawn Module without --force", async () => {
    await withModule();
    host.core.answers["GET /api/v1/site/module-usage"] = () => usage(2);
    expect(await host.run("module", "del", "--package", "@acme/status", "--site", "acme")).toBe(1);
    expect(host.core.requests.at(-1)!.url).toBe("/api/v1/site/module-usage?package=%40acme%2Fstatus");
    expect(modulesFile().modules).toHaveLength(1);
    expect(await host.run("module", "del", "--package", "@acme/status", "--force", "--site", "acme")).toBe(0);
    expect(modulesFile().modules).toEqual([]);
  });

  it("does not remove where Core cannot be asked, unless --force", async () => {
    await withModule();
    writeJson(path.join(host.root, "config", "site-runtime.json"), { phis: { apiBaseUrl: "http://127.0.0.1:1" } });
    expect(await host.run("module", "del", "--package", "@acme/status", "--site", "acme")).toBe(1);
    expect(host.err.join("\n")).toMatch(/not reachable.*--force/u);
    expect(await host.run("module", "del", "--package", "@acme/status", "--force", "--site", "acme")).toBe(0);
    expect(modulesFile().modules).toEqual([]);
  });

  it("refuses a Module list of another shape", async () => {
    host = await createTestHost();
    writeJson(path.join(host.root, "config", "phis-modules.json"), { formatVersion: 1, sites: {} });
    expect(await host.run("module", "list", "--site", "acme")).toBe(1);
    expect(host.err.join("\n")).toContain("phis-modules.json");
  });
});

describe("the Site's key file", () => {
  it.runIf(process.platform !== "win32")("is refused when others may read it, without printing it", async () => {
    host = await createTestHost();
    chmodSync(path.join(host.root, "config", "phis-site-credential"), 0o644);
    expect(await host.run("report", "--development", "--site", "acme")).toBe(1);
    expect(host.err.join("\n")).toContain("make it 0600");
    expect(host.err.join("\n")).not.toContain("site-key-secret");
    expect(host.core.requests).toEqual([]);
  });
});

describe.runIf(CAN_LINK_FILES && process.platform === "linux")("check, drain, static and the Server Actions key", () => {
  it("asks the running Site with its key and reports the pool and the versions", async () => {
    host = await createTestHost();
    host.release("2026-01-a");
    linkRelease(host, "current", "2026-01-a");
    const asked: { url: string; token: string | null }[] = [];
    const fetchCore = host.ctx.fetch;
    let diagnostics = { ok: true, offeredCapabilities: ["a"], unavailable: [] as unknown[] };
    host.ctx.fetch = async (input, init) => {
      if (!String(input).endsWith("/api/site/module-diagnostics")) return fetchCore(input, init);
      asked.push({ url: String(input), token: new Headers(init?.headers).get("x-phis-token") });
      return Response.json(diagnostics, { status: diagnostics.ok ? 200 : 409 });
    };
    // The pool lacks the running release.
    expect(await host.run("check", "--site", "acme")).toBe(1);
    expect(host.out.join("\n")).toContain("phis-site static sync");
    expect(asked[0]).toEqual({ url: "http://127.0.0.1:52001/api/site/module-diagnostics", token: "site-key-secret" });
    expect(await host.run("static", "sync", "--site", "acme")).toBe(0);
    expect(await host.run("check", "--site", "acme")).toBe(0);
    diagnostics = { ok: false, offeredCapabilities: [], unavailable: [{ area: "app", moduleId: "m", diagnosticCode: "c", missingCapabilities: ["x"] }] };
    expect(await host.run("check", "--site", "acme")).toBe(1);
    expect(await host.run("static", "list", "--site", "acme")).toBe(0);
  });

  it("drains and undrains through the runtime directory the host file names", async () => {
    host = await createTestHost({ instances: 2 });
    const file = path.join(host.dir, "run", "phis-site-acme@2", "drain");
    expect(await host.run("drain", "--instance", "2", "--site", "acme")).toBe(0);
    expect(existsSync(file)).toBe(true);
    expect(await host.run("undrain", "--site", "acme")).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(await host.run("drain", "--instance", "3", "--site", "acme")).toBe(1);
  });

  it("rotates the Server Actions key without printing it", async () => {
    host = await createTestHost();
    const file = path.join(host.root, "config", "next-server-actions-key");
    expect(await host.run("actions-key", "rotate", "--site", "acme")).toBe(1);
    writeFileSync(file, `${"A".repeat(43)}=`, { mode: 0o600 });
    expect(await host.run("actions-key", "rotate", "--site", "acme")).toBe(0);
    const key = readFileSync(file, "utf8");
    expect(key).not.toBe(`${"A".repeat(43)}=`);
    expect(host.out.join("\n")).not.toContain(key);
  });

  it("needs the host file for instance commands", async () => {
    host = await createTestHost();
    installPackage(host.root, "@phis/ui", "0.18.0");
    expect(await host.run("drain", "--site", "other", "--path", host.root)).toBe(1);
    expect(host.err.join("\n")).toContain("phis site config host --key other");
  });
});
