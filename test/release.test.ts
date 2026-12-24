import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { readPhisSiteBuildReport } from "@phis/contracts/site-host";

import { createTestHost, linkRelease, type TestHost } from "./harness.ts";
import { CAN_LINK_FILES } from "./symlinks.ts";

let host: TestHost;
afterEach(() => host.close());

const reports = () => host.core.requests.filter((request) => request.method === "POST").map((request) => readPhisSiteBuildReport(JSON.parse(request.body)));
const restarts = () => host.systemctl.map((args) => args.join(" "));

describe.runIf(CAN_LINK_FILES && process.platform !== "win32")("release use and rollback", () => {
  it("switches one instance after another, drains each first, fills the pool and reports", async () => {
    host = await createTestHost({ instances: 2 });
    host.release("2026-01-old");
    host.release("2026-02-new");
    linkRelease(host, "current@1", "2026-01-old");
    linkRelease(host, "current@2", "2026-01-old");
    const drained: boolean[] = [];
    host.systemctlCode = (args) => {
      const instance = args.at(-1)!.includes("@1") ? 1 : 2;
      drained.push(existsSync(path.join(host.dir, "run", `phis-site-acme@${instance}`, "drain")));
      return 0;
    };

    expect(await host.run("release", "use", "2026-02-new", "--site", "acme")).toBe(0);

    expect(restarts()).toEqual([
      "restart --no-ask-password phis-site-acme@1.service",
      "restart --no-ask-password phis-site-acme@2.service",
    ]);
    expect(drained).toEqual([true, true]);
    expect(host.linkOf("1")).toBe("2026-02-new");
    expect(host.linkOf("2")).toBe("2026-02-new");
    expect(existsSync(path.join(host.root, "static-pool", "_next", "static", "chunks", "2026-02-new.js"))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(host.root, ".phis", "release-history.json"), "utf8")).instances)
      .toEqual({ "1": "2026-01-old", "2": "2026-01-old" });
    const [report] = reports();
    expect(report).toMatchObject({ hostId: "test-host", development: false });
    expect(Object.fromEntries(report!.releases.map((entry) => [entry.releaseId, entry.instances])))
      .toEqual({ "2026-02-new": ["1", "2"], "2026-01-old": [] });

    host.systemctl.length = 0;
    host.systemctlCode = () => 0;
    expect(await host.run("release", "rollback", "--instance", "1", "--site", "acme")).toBe(0);
    expect(host.linkOf("1")).toBe("2026-01-old");
    expect(host.linkOf("2")).toBe("2026-02-new");
  });

  it("goes back and stops at an instance that does not become ready", async () => {
    host = await createTestHost({ instances: 2 });
    host.release("2026-01-old");
    host.release("2026-02-broken");
    linkRelease(host, "current@1", "2026-01-old");
    linkRelease(host, "current@2", "2026-01-old");
    host.ready[52001] = (release) => ({ ready: release === "2026-01-old", release });

    expect(await host.run("release", "use", "2026-02-broken", "--site", "acme")).toBe(1);

    expect(host.err.join("\n")).toMatch(/Instance 1 was not switched to 2026-02-broken: it did not become ready.*back on 2026-01-old and ready/u);
    expect(host.linkOf("1")).toBe("2026-01-old");
    expect(host.linkOf("2")).toBe("2026-01-old");
    expect(restarts()).toEqual(Array(2).fill("restart --no-ask-password phis-site-acme@1.service"));
    expect(existsSync(path.join(host.dir, "run", "phis-site-acme@1", "drain"))).toBe(false);
    // The way back was recorded before the first link changed.
    expect(JSON.parse(readFileSync(path.join(host.root, ".phis", "release-history.json"), "utf8")).instances)
      .toEqual({ "1": "2026-01-old", "2": "2026-01-old" });
  });

  it("counts an instance that answers ready on the old release as not switched", async () => {
    host = await createTestHost();
    host.release("2026-01-old");
    host.release("2026-02-new");
    linkRelease(host, "current", "2026-01-old");
    host.ready[52001] = () => ({ ready: true, release: "2026-01-old" });
    expect(await host.run("release", "use", "2026-02-new", "--site", "acme")).toBe(1);
    expect(host.linkOf("single")).toBe("2026-01-old");
  });

  it("goes back where systemd refuses the restart", async () => {
    host = await createTestHost();
    host.release("2026-01-old");
    host.release("2026-02-new");
    linkRelease(host, "current", "2026-01-old");
    host.systemctlCode = () => (host.systemctl.length === 1 ? 1 : 0);
    expect(await host.run("release", "use", "2026-02-new", "--site", "acme")).toBe(1);
    expect(host.err.join("\n")).toContain("Access denied");
    expect(host.linkOf("single")).toBe("2026-01-old");
  });

  it("exits 3 where the switch holds and only the report fails", async () => {
    host = await createTestHost();
    host.release("2026-01-new");
    host.core.answers["POST /api/v1/site/build-report"] = () => ({ status: 500, body: { error: "broken" } });
    expect(await host.run("release", "use", "2026-01-new", "--site", "acme")).toBe(3);
    expect(host.linkOf("single")).toBe("2026-01-new");
    expect(host.err.join("\n")).toMatch(/phis-site report --site acme/u);
  });

  it("refuses a release that is missing or incomplete before touching anything", async () => {
    host = await createTestHost();
    expect(await host.run("release", "use", "2026-09-none", "--site", "acme")).toBe(1);
    const directory = host.release("2026-01-new");
    writeFileSync(path.join(directory, "release.json"), "{}");
    expect(await host.run("release", "use", "2026-01-new", "--site", "acme")).toBe(1);
    expect(await host.run("release", "rollback", "--site", "acme")).toBe(1);
    expect(host.systemctl).toEqual([]);
  });

  it("prunes what neither runs, is pooled nor is among the newest", async () => {
    host = await createTestHost();
    for (const id of ["2026-01-a", "2026-02-b", "2026-03-c", "2026-04-d"]) host.release(id);
    linkRelease(host, "current", "2026-01-a");
    expect(await host.run("static", "sync", "--release", "2026-02-b", "--site", "acme")).toBe(0);
    expect(await host.run("release", "prune", "--keep", "1", "--site", "acme")).toBe(0);
    expect(readdirSync(path.join(host.root, ".phis", "releases")).sort()).toEqual(["2026-01-a", "2026-02-b", "2026-04-d"]);
  });

  it("restarts rolling and lists what runs", async () => {
    host = await createTestHost({ instances: 2 });
    host.release("2026-01-old");
    linkRelease(host, "current@1", "2026-01-old");
    linkRelease(host, "current@2", "2026-01-old");
    expect(await host.run("restart", "--site", "acme")).toBe(0);
    expect(restarts()).toHaveLength(2);
    host.out.length = 0;
    expect(await host.run("release", "list", "--json", "--site", "acme")).toBe(0);
    expect(JSON.parse(host.out.join("\n")).releases).toEqual([
      expect.objectContaining({ releaseId: "2026-01-old", instances: ["1", "2"], pooled: false }),
    ]);
  });

  it("reports a development server's installed Module packages", async () => {
    host = await createTestHost();
    writeFileSync(path.join(host.root, "config", "phis-modules.json"), JSON.stringify({ formatVersion: 1, modules: [{ packageName: "@acme/shop", origin: "local" }] }));
    const { installPackage } = await import("./harness.ts");
    installPackage(host.root, "@acme/shop", "2.0.0");
    expect(await host.run("report", "--development", "--site", "acme")).toBe(0);
    expect(reports()[0]).toMatchObject({ development: true, releases: [{ instances: [], packages: [{ name: "@acme/shop", version: "2.0.0" }] }] });
  });
});

describe("the version rule", () => {
  it("refuses before any Core write and names all three versions", async () => {
    host = await createTestHost();
    host.core.coreVersion = "0.19.0";
    expect(await host.run("report", "--development", "--site", "acme")).toBe(1);
    expect(host.err.join("\n")).toMatch(/@phis\/site-cli in the Site 0\.18\.0, @phis\/ui in the Site 0\.18\.0, Core 0\.19\.0/u);
    expect(reports()).toEqual([]);
  });
});
