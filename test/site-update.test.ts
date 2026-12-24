import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const steps = vi.hoisted(() => ({ command: vi.fn(), release: vi.fn(), products: vi.fn() }));
vi.mock("../src/scaffold.mts", () => ({
  buildPhiSiteReleaseArtifact: steps.release,
}));
vi.mock("../src/module-products.mts", () => ({
  syncModuleProducts: steps.products,
  describeModuleProductOutcome: () => "",
}));
import { runSiteUpdateAfterInstall } from "../src/site-update.mts";
import { coreOf, writeSiteAccess } from "./core-fake.ts";

const PKG = "@acme/pictures";
const PNG = Buffer.from("package-picture");
const sha = createHash("sha256").update(PNG).digest("hex");

describe("the update sequence after package installation", () => {
  let root: string;
  let server: Server;
  let seen: string[];
  let refused: boolean;
  let present: boolean;
  const warn = vi.fn();

  function packageMedia(media: unknown) {
    writeFileSync(path.join(root, "node_modules/@acme/pictures/package.json"), JSON.stringify({ name: PKG, phis: { media } }));
  }
  const run = () => runSiteUpdateAfterInstall({
    siteKey: "acme", siteRoot: root, packageNames: [PKG], manager: "npm", serverActionsKey: "actions-key",
    siteCliVersion: "0.18.0", core: coreOf(root), runPackage: steps.command, out: () => undefined, warn,
  });

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "phis-update-media-"));
    mkdirSync(path.join(root, "node_modules/@acme/pictures"), { recursive: true });
    writeFileSync(path.join(root, "node_modules/@acme/pictures/icon.png"), PNG);
    packageMedia({ files: [{ key: "icon", file: "icon.png", alt: "Icon" }] });
    seen = [];
    refused = false;
    present = false;
    for (const mock of Object.values(steps)) mock.mockReset();
    steps.products.mockResolvedValue({ site: "acme", proposed: 0, items: [], refused: [] });
    steps.release.mockResolvedValue({ releaseId: "test-release" });
    warn.mockReset();
    server = createServer((request, response) => {
      seen.push(`${request.method} ${request.url}`);
      request.resume();
      request.on("end", () => {
        response.setHeader("content-type", "application/json");
        if (request.method === "GET") {
          response.end(JSON.stringify({ folders: [], files: present ? [{ packageName: PKG, key: "icon", assetId: 7, sourceChecksum: sha, bound: false }] : [] }));
        } else {
          if (!refused) present = true;
          response.end(JSON.stringify({ result: { kind: "file", packageName: PKG, key: "icon", status: refused ? "refused" : "created", ...(refused ? { reason: "media_quota_exceeded", detail: "The Site Space quota is used up." } : { assetId: 7 }) } }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    mkdirSync(path.join(root, "config"));
    writeSiteAccess(root, `http://127.0.0.1:${port}`);
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });

  function expectBuilt() {
    // The build, and only the build, gets the Site's Server Actions key.
    expect(steps.command.mock.calls).toEqual([
      [root, "npm", ["run", "typecheck"], {}, undefined],
      [root, "npm", ["run", "build"], { NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: "actions-key" }, undefined],
    ]);
    expect(steps.release).toHaveBeenCalledWith(root, { siteCliVersion: "0.18.0" });
  }

  it("warns on unreachable Core, defers products and completes the build quietly otherwise", async () => {
    writeSiteAccess(root, "http://127.0.0.1:1");
    expect(await run()).toMatchObject({ moduleMedia: null, moduleProducts: null, release: { releaseId: "test-release" } });
    expect(warn.mock.calls[0]![0]).toMatch(/@acme\/pictures.*not reachable.*Continuing.*phis-site module media sync --site acme/);
    expect(warn.mock.calls[1]![0]).toMatch(/proposals deferred.*phis-site module products sync --site acme/);
    expect(steps.products).not.toHaveBeenCalled();
    expectBuilt();
  });

  it("warns with package/key/reason for refused media, defers products and completes the build", async () => {
    refused = true;
    expect(await run()).toMatchObject({ moduleMedia: { refused: [{ key: "icon" }] }, moduleProducts: null });
    expect(warn.mock.calls[0]![0]).toMatch(/@acme\/pictures.*icon.*media_quota_exceeded.*phis-site module media sync --site acme/);
    expect(steps.products).not.toHaveBeenCalled();
    expectBuilt();
  });

  it("warns for invalid declarations and builds without contacting Core or changing proposals", async () => {
    packageMedia({ files: [{ key: "BAD", file: "icon.png", alt: "Icon" }] });
    await run();
    expect(warn.mock.calls[0]![0]).toMatch(/invalid.*|invalid[\s\S]*BAD/);
    expect(warn.mock.calls[0]![0]).toContain(PKG);
    expect(seen).toEqual([]);
    expect(steps.products).not.toHaveBeenCalled();
    expectBuilt();
  });

  it("uses the shared idempotent sync and does not upload an already-present picture", async () => {
    await run();
    await run();
    expect(seen).toEqual(["GET /api/v1/module-media", "POST /api/v1/module-media/file", "GET /api/v1/module-media"]);
    expect(steps.products).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it("skips media Core requests when no media are declared, then builds", async () => {
    packageMedia(undefined);
    expect(await run()).toMatchObject({ moduleMedia: { declared: 0 } });
    expect(seen).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    expect(steps.products).toHaveBeenCalledTimes(1);
    expectBuilt();
  });

  it("retains product failures after successful media and stops before the build", async () => {
    steps.products.mockRejectedValue(new Error("product failure"));
    await expect(run()).rejects.toThrow("product failure");
    expect(steps.command).not.toHaveBeenCalled();
    expect(steps.release).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});

