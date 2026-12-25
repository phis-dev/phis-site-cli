import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { readPhisSiteBuildReport } from "@phis/contracts/site-host";

import { createTestHost, installPackage, type TestHost } from "./harness.ts";
import { CAN_LINK_FILES } from "./symlinks.ts";

let host: TestHost;
afterEach(() => host.close());

/** Stands in for the package manager: the build writes what `next build` would leave. */
function fakePackageManager(host: TestHost, commands: string[], failBuild = false) {
  host.ctx.runPackage = async (root, _manager, args) => {
    commands.push(args.join(" "));
    if (args.join(" ") !== "run build") return;
    if (failBuild) throw new Error("npm run build failed with exit code 1.");
    mkdirSync(path.join(root, ".next", "standalone", ".next"), { recursive: true });
    mkdirSync(path.join(root, ".next", "static"), { recursive: true });
    writeFileSync(path.join(root, ".next", "standalone", "server.js"), "");
    writeFileSync(path.join(root, ".next", "static", "main.js"), "built");
    writeFileSync(path.join(root, ".next", "BUILD_ID"), "build-1");
  };
}

describe.runIf(CAN_LINK_FILES && process.platform === "linux")("update", () => {
  it("builds in its own process where the host file names no build unit, and switches only with --use", async () => {
    host = await createTestHost();
    const commands: string[] = [];
    fakePackageManager(host, commands);
    installPackage(host.root, "@acme/shop", "2.1.0");
    writeFileSync(path.join(host.root, "config", "phis-modules.json"), JSON.stringify({ formatVersion: 1, modules: [{ packageName: "@acme/shop", origin: "local" }] }));

    expect(await host.run("update", "acme")).toBe(0);
    expect(commands.slice(-2)).toEqual(["run typecheck", "run build"]);
    expect(host.systemctl).toEqual([]);
    const report = readPhisSiteBuildReport(JSON.parse(host.core.requests.filter((request) => request.method === "POST").at(-1)!.body));
    expect(report.releases).toHaveLength(1);
    expect(report.releases[0]).toMatchObject({ instances: [], packages: [{ name: "@acme/shop", version: "2.1.0" }], siteCliVersion: "0.18.0" });
    const release = report.releases[0]!.releaseId;
    const json = JSON.parse(readFileSync(path.join(host.root, ".phis", "releases", release, "release.json"), "utf8"));
    expect(json).toMatchObject({ siteCliVersion: "0.18.0", packages: [{ name: "@acme/shop", version: "2.1.0" }] });
    expect(host.linkOf("single")).toBe("");

    expect(await host.run("update", "acme", "--use")).toBe(0);
    expect(host.systemctl).toEqual([["restart", "--no-ask-password", "phis-site-acme.service"]]);
    expect(host.linkOf("single")).not.toBe("");
  });

  /** What `update` adds to the environment of `next build`. */
  async function buildEnvironment(options: { buildUnit?: boolean; env?: Record<string, string> } = {}) {
    host = await createTestHost({ buildUnit: options.buildUnit });
    host.ctx.env = { ...host.ctx.env, ...options.env };
    fakePackageManager(host, []);
    const fake = host.ctx.runPackage;
    let seen: Record<string, string> | undefined;
    host.ctx.runPackage = async (...call) => {
      if (call[2].join(" ") === "run build") seen = call[3];
      await fake(...call);
    };
    if (options.buildUnit) host.systemctlCode = async (args) => (args[0] === "start" ? host.run("build-run", "acme") : 0);
    expect(await host.run("update", "acme")).toBe(0);
    return seen!;
  }

  it("tells a build of its own where the Site's key is", async () => {
    const env = await buildEnvironment();
    expect(env.CREDENTIALS_DIRECTORY).toBe(path.join(host.root, "config"));
  });

  it("leaves a CREDENTIALS_DIRECTORY that is set as it is", async () => {
    const env = await buildEnvironment({ env: { CREDENTIALS_DIRECTORY: "/run/credentials/acme" } });
    expect(env).not.toHaveProperty("CREDENTIALS_DIRECTORY");
  });

  it("adds none in the build unit, where systemd has set it", async () => {
    const env = await buildEnvironment({ buildUnit: true });
    expect(env).not.toHaveProperty("CREDENTIALS_DIRECTORY");
  });

  it("is refused before anything is installed where the Site has no key", async () => {
    host = await createTestHost();
    const commands: string[] = [];
    fakePackageManager(host, commands);
    const key = path.join(host.root, "config", "phis-site-credential");
    rmSync(key);
    expect(await host.run("update", "acme")).toBe(1);
    expect(host.err.join("\n")).toContain(`${key} does not exist;`);
    expect(host.err.join("\n")).toContain("phis-site credential generate");
    expect(commands).toEqual([]);
  });

  it("asks the build unit, which builds under the lock and answers through .phis/build", async () => {
    host = await createTestHost({ buildUnit: true });
    const commands: string[] = [];
    fakePackageManager(host, commands);
    let ran: number | null = null;
    host.systemctlCode = async (args) => {
      if (args[0] !== "start") return 0;
      expect(args).toEqual(["start", "--no-ask-password", "phis-site-acme@build.service"]);
      ran = await host.run("build-run", "acme");
      return ran;
    };
    expect(await host.run("update", "acme")).toBe(0);
    expect(ran).toBe(0);
    for (const file of ["request.json", "result.json", "build.log"]) {
      expect(statSync(path.join(host.root, ".phis", "build", file)).mode & 0o777).toBe(0o600);
    }
    expect(host.out.join("\n")).toContain("Built release");
  });

  it("says why the unit's build failed, and frees the lock for the next", async () => {
    host = await createTestHost({ buildUnit: true });
    fakePackageManager(host, [], true);
    host.systemctlCode = async (args) => (args[0] === "start" ? host.run("build-run", "acme") : 0);
    expect(await host.run("update", "acme")).toBe(1);
    expect(host.err.join("\n")).toMatch(/The build of acme failed: npm run build failed/u);
    fakePackageManager(host, []);
    expect(await host.run("update", "acme")).toBe(0);
  });

  it("does not take a result of an earlier run for its own", async () => {
    host = await createTestHost({ buildUnit: true });
    fakePackageManager(host, []);
    host.systemctlCode = () => 1;
    expect(await host.run("update", "acme")).toBe(1);
    expect(host.err.join("\n")).toContain("gave no result (systemctl start exit 1: Access denied)");
    expect(existsSync(path.join(host.root, ".phis", "build", "result.json"))).toBe(false);
  });

  it.each([false, true])("says a build ended for lack of memory, where it wrote an answer: %s", async (wrote) => {
    host = await createTestHost({ buildUnit: true });
    fakePackageManager(host, [], true);
    host.systemctlCode = async (args) => {
      if (args[0] !== "start") return 0;
      if (wrote) await host.run("build-run", "acme");
      return 1;
    };
    host.systemctlOutput = (args) => (args[0] === "show" ? "oom-kill" : undefined);
    expect(await host.run("update", "acme")).toBe(1);
    expect(host.systemctl).toContainEqual(["show", "-p", "Result", "--value", "phis-site-acme@build.service"]);
    const said = host.err.join("\n");
    expect(said).toMatch(/The build of acme failed: it was ended for lack of memory/u);
    expect(said).toContain("buildMemoryMaxMb");
    expect(said).toContain("The running Site was not touched.");
    expect(host.linkOf("single")).toBe("");
  });

  it("stops before installing anything where the versions do not share Major.Minor", async () => {
    host = await createTestHost();
    const commands: string[] = [];
    fakePackageManager(host, commands);
    host.core.coreVersion = "0.19.0";
    expect(await host.run("update", "acme")).toBe(1);
    expect(commands).toEqual([]);
  });
});
