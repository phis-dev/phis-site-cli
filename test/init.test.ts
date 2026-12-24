import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createTestHost, type TestHost } from "./harness.ts";

let host: TestHost;
afterEach(() => host.close());

/** A directory as the operator leaves it: only the Site's key. */
async function freshSite() {
  host = await createTestHost();
  rmSync(host.root, { recursive: true, force: true });
  mkdirSync(path.join(host.root, "config"), { recursive: true });
  writeFileSync(path.join(host.root, "config", "phis-site-credential"), "site-key-secret", { mode: 0o600 });
}

const init = () => host.run("init", "acme", "--api-base-url", host.core.url);

describe("init", () => {
  it("asks Core about the Site with its key and writes the scaffold of Core's line", async () => {
    await freshSite();
    expect(await init()).toBe(0);
    expect(host.core.requests.map((request) => `${request.method} ${request.url}`))
      .toEqual(["GET /api/v1/site", "GET /api/v1/site/build-report"]);
    expect(host.core.requests[0]!.headers).toMatchObject({ "x-phis-token": "site-key-secret", "x-phis-site-key": "acme" });
    const manifest = JSON.parse(readFileSync(path.join(host.root, "package.json"), "utf8"));
    expect(manifest.dependencies["@phis/ui"]).toBe("0.18.1");
    expect(manifest.devDependencies["@phis/site-cli"]).toBe("0.18.1");
    expect(JSON.parse(readFileSync(path.join(host.root, "config", "site-runtime.json"), "utf8")))
      .toMatchObject({ site: { key: "acme", publicUrl: "https://acme.test" }, phis: { apiBaseUrl: host.core.url } });
    expect(readFileSync(path.join(host.root, "config", "phis-site-credential"), "utf8")).toBe("site-key-secret");
    expect([...host.out, ...host.err].join("\n")).not.toContain("site-key-secret");
    expect(host.out.join("\n")).toContain("phis-site reconcile acme --install");
  });

  it("writes nothing where Core knows no enabled Site, and names the command that enables it", async () => {
    await freshSite();
    host.core.answers["GET /api/v1/site"] = () => ({ status: 404, body: { error: "Site not found." } });
    expect(await init()).toBe(1);
    expect(host.err.join("\n")).toContain("phis site enable --key acme");
    expect(readdirSync(host.root)).toEqual(["config"]);
  });

  it("writes nothing where Core refuses the key or is not reachable", async () => {
    await freshSite();
    host.core.answers["GET /api/v1/site"] = () => ({ status: 403, body: { error: "Forbidden." } });
    expect(await init()).toBe(1);
    expect(host.err.join("\n")).toContain("phis site credential add");
    expect(await host.run("init", "acme", "--api-base-url", "http://127.0.0.1:1")).toBe(1);
    expect(existsSync(path.join(host.root, "package.json"))).toBe(false);
  });

  it("needs the Site's key and a directory that holds nothing else", async () => {
    await freshSite();
    writeFileSync(path.join(host.root, "README"), "mine");
    expect(await init()).toBe(1);
    expect(host.err.join("\n")).toContain("already exists (README)");
    rmSync(path.join(host.root, "README"));
    rmSync(path.join(host.root, "config", "phis-site-credential"));
    expect(await init()).toBe(1);
    expect(host.err.join("\n")).toContain("phis-site credential generate");
  });

  it("installs with --install, and reconcile adds the missing devDependency", async () => {
    await freshSite();
    const installed: string[] = [];
    host.ctx.runPackage = async (_root, manager, args) => { installed.push(`${manager} ${args[0]}`); };
    expect(await host.run("init", "acme", "--api-base-url", host.core.url, "--install")).toBe(0);
    expect(installed).toEqual(["npm install"]);
    const file = path.join(host.root, "package.json");
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    delete manifest.devDependencies["@phis/site-cli"];
    writeFileSync(file, JSON.stringify(manifest));
    expect(await host.run("reconcile", "acme")).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8")).devDependencies["@phis/site-cli"]).toBe("0.18.1");
    expect(host.core.requests.filter((request) => request.url === "/api/v1/site")).toHaveLength(1);
  });
});

describe("credential generate", () => {
  it("writes a 0600 key and prints only its hash, never replacing one", async () => {
    host = await createTestHost();
    const out = path.join(host.dir, "key");
    expect(await host.run("credential", "generate", "--out", out)).toBe(0);
    const secret = readFileSync(out, "utf8");
    expect(secret).toMatch(/^phisk_[A-Za-z0-9_-]{43}$/u);
    expect(host.out.join("\n")).not.toContain(secret);
    expect(await host.run("credential", "generate", "--out", out)).toBe(1);
    expect(readFileSync(out, "utf8")).toBe(secret);
  });
});
