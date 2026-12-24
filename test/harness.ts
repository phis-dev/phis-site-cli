import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createPhisSiteContext, type PhisSiteContext } from "../src/context.mts";
import { runPhisSite } from "../src/main.mts";
import type { PhiPackageRegistry } from "../src/site-versions.mts";

/**
 * A Site host in a temp directory: host files, one Site's tree, a fake Core over loopback, and a context
 * whose systemd, readiness, clock and registry are fakes.
 */
export type CoreRequest = { method: string; url: string; headers: Record<string, unknown>; body: string };

export type FakeCore = {
  url: string;
  requests: CoreRequest[];
  coreVersion: string;
  /** Answers for a route, before the defaults below. */
  answers: Record<string, (request: CoreRequest) => { status?: number; body: unknown }>;
  close(): Promise<void>;
};

export async function startFakeCore(): Promise<FakeCore> {
  const fake: FakeCore = { url: "", requests: [], coreVersion: "0.18.0", answers: {}, close: async () => undefined };
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const seen = { method: request.method!, url: request.url!, headers: request.headers, body: Buffer.concat(chunks).toString("utf8") };
      fake.requests.push(seen);
      const key = `${seen.method} ${seen.url.split("?")[0]}`;
      const answer = fake.answers[key]?.(seen) ?? (
        key === "GET /api/v1/site/build-report" ? { body: { coreVersion: fake.coreVersion, hosts: [] } }
          : key === "POST /api/v1/site/build-report" ? { body: { ok: true, recordedAt: "2026-12-23T00:00:00Z", coreVersion: fake.coreVersion } }
            : key === "GET /api/v1/site" ? { body: { site: { id: 1, publicBaseUrl: "https://acme.test", hostname: "acme.test" } } }
              : key === "GET /api/v1/module-products" ? { body: { rows: [], proposals: [] } }
              : key === "GET /api/v1/module-media" ? { body: { folders: [], files: [] } }
              : { status: 404, body: { error: "not found" } });
      response.statusCode = answer.status ?? 200;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fake.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  fake.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return fake;
}

export type TestHost = {
  dir: string;
  root: string;
  instanceIds: string[];
  ctx: PhisSiteContext;
  core: FakeCore;
  out: string[];
  err: string[];
  systemctl: string[][];
  /** What `ready` answers per port; the default is ready on the release the link leads to. */
  ready: Record<number, (release: string | null) => { ready: boolean; release: string | null } | null>;
  /** Overrides what a `systemctl` call prints. */
  systemctlOutput: (args: readonly string[]) => string | undefined;
  /** Overrides the exit code of a `systemctl` call. */
  systemctlCode: (args: readonly string[]) => number | Promise<number>;
  run(...argv: string[]): Promise<number>;
  release(id: string, extra?: Record<string, unknown>): string;
  linkOf(instance: string): string;
  close(): Promise<void>;
};

export function writeJson(file: string, value: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}

export function installPackage(root: string, name: string, version: string) {
  writeJson(path.join(root, "node_modules", ...name.split("/"), "package.json"), { name, version });
}

export const registry: PhiPackageRegistry = {
  async listVersions() {
    return ["0.17.4", "0.18.0", "0.18.1", "0.19.0"];
  },
  async readField() {
    return { next: "9.4.1", react: "9.5.0", "react-dom": "9.5.0", typescript: "9.6.0" };
  },
};

export async function createTestHost(options: { instances?: number; buildUnit?: boolean } = {}): Promise<TestHost> {
  const dir = mkdtempSync(path.join(tmpdir(), "phis-site-test-"));
  const root = path.join(dir, "sites", "acme");
  const etc = path.join(dir, "etc");
  const core = await startFakeCore();
  const count = options.instances ?? 1;
  const instanceIds = count === 1 ? ["single"] : Array.from({ length: count }, (_, index) => String(index + 1));
  const instances = instanceIds.map((id, index) => ({
    id,
    port: 52001 + index * 100,
    linkPath: path.join(root, id === "single" ? "current" : `current@${id}`),
    unit: id === "single" ? "phis-site-acme.service" : `phis-site-acme@${id}.service`,
    runtimeDirectory: path.join(dir, "run", `phis-site-acme${id === "single" ? "" : `@${id}`}`),
  }));
  for (const instance of instances) mkdirSync(instance.runtimeDirectory, { recursive: true });
  writeJson(path.join(etc, "sites", "acme.json"), {
    formatVersion: 1,
    siteKey: "acme",
    sourcePath: root,
    staticPoolPath: path.join(root, "static-pool"),
    staticPoolReleases: 2,
    ...(options.buildUnit ? { buildUnit: "phis-site-acme@build.service" } : {}),
    instances,
  });
  mkdirSync(path.join(dir, "locks"), { recursive: true });
  writeJson(path.join(root, "package.json"), { name: "acme", packageManager: "npm@11.0.0", dependencies: { "@phis/ui": "0.18.0" } });
  writeJson(path.join(root, ".phis", "scaffold-manifest.json"), { version: 3, siteKey: "acme", files: {} });
  writeJson(path.join(root, "config", "site-runtime.json"), { phis: { apiBaseUrl: core.url } });
  writeFileSync(path.join(root, "config", "phis-site-credential"), "site-key-secret", { mode: 0o600 });
  writeJson(path.join(root, "config", "phis-modules.json"), { formatVersion: 1, modules: [] });
  installPackage(root, "@phis/ui", "0.18.0");
  installPackage(root, "@phis/site-cli", "0.18.0");

  let clock = 1_000_000;
  const host: TestHost = {
    dir,
    root,
    instanceIds,
    core,
    out: [],
    err: [],
    systemctl: [],
    ready: {},
    systemctlCode: () => 0,
    systemctlOutput: () => undefined,
    ctx: undefined as unknown as PhisSiteContext,
    async run(...argv) {
      return runPhisSite(argv, host.ctx);
    },
    release(id, extra = {}) {
      const directory = path.join(root, ".phis", "releases", id);
      mkdirSync(path.join(directory, ".next", "static", "chunks"), { recursive: true });
      writeFileSync(path.join(directory, ".next", "static", "chunks", `${id}.js`), id);
      writeFileSync(path.join(directory, "server.js"), "");
      writeJson(path.join(directory, "release.json"), {
        releaseId: id, buildId: `build-${id}`, uiVersion: "0.18.0", siteCliVersion: "0.18.0", packages: [],
        appDirectory: "", createdAt: "2026-12-23T10:00:00.000Z", ...extra,
      });
      return directory;
    },
    linkOf(instance) {
      const entry = instances.find((candidate) => candidate.id === instance)!;
      return existsSync(entry.linkPath) ? path.basename(readlinkSync(entry.linkPath)) : "";
    },
    async close() {
      await core.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };

  const releaseOf = (port: number) => {
    const instance = instances.find((entry) => entry.port === port)!;
    try {
      return path.basename(readlinkSync(instance.linkPath));
    } catch {
      return null;
    }
  };
  host.ctx = createPhisSiteContext({
    cwd: dir,
    env: { PHIS_SITE_CLI_HANDOVER: "1" },
    version: "0.18.0",
    paths: { hostDirectory: path.join(etc, "sites"), hostFile: path.join(etc, "host.json"), buildLockDirectory: path.join(dir, "locks") },
    hostName: () => "test-host",
    fetch: async (input, init) => {
      const ready = /^http:\/\/127\.0\.0\.1:(52\d01)\/api\/site\/ready$/u.exec(String(input));
      if (!ready) return fetch(input, init);
      const port = Number(ready[1]);
      const current = releaseOf(port);
      const answer = host.ready[port] ? host.ready[port]!(current) : { ready: true, release: current };
      if (!answer) throw new Error("connection refused");
      return Response.json(answer, { status: answer.ready ? 200 : 503 });
    },
    systemctl: async (args) => {
      host.systemctl.push([...args]);
      const code = await host.systemctlCode(args);
      return { code, output: host.systemctlOutput(args) ?? (code === 0 ? "" : "Access denied") };
    },
    registry: () => registry,
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    out: (line) => { host.out.push(line); },
    err: (line) => { host.err.push(line); },
  });
  return host;
}

/** A link from an instance to a release, as `release use` leaves it. */
export function linkRelease(host: TestHost, name: string, releaseId: string) {
  symlinkSync(path.join(".phis", "releases", releaseId), path.join(host.root, name));
}
