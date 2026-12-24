import { spawn } from "node:child_process";
import { hostname } from "node:os";

import { PHIS_HOST_FILE, PHIS_SITE_HOST_DIRECTORY } from "@phis/contracts/site-host";

import { runPhiSitePackageCommand } from "./scaffold.mts";
import { createPhiNpmViewRegistry, type PhiPackageRegistry } from "./site-versions.mts";
import { PHIS_SITE_CLI_VERSION } from "./version.mts";

export const PHIS_BUILD_LOCK_DIRECTORY = "/var/lib/phis-site/build-locks";

/**
 * Everything a command takes from the machine it runs on. A command reaches the host only through this, so
 * a test names its own directories and fakes Core, the Site, systemd, the registry and the clock.
 */
export type PhisSiteContext = {
  cwd: string;
  env: Record<string, string | undefined>;
  version: string;
  /** The running program, and the Node that runs it: what the hand-over starts beside it. */
  execPath: string;
  paths: { hostDirectory: string; hostFile: string; buildLockDirectory: string };
  hostName(): string;
  fetch: typeof fetch;
  systemctl(args: readonly string[]): Promise<{ code: number; output: string }>;
  registry(cwd: string): PhiPackageRegistry;
  /** The Site's package manager, in the Site's directory. */
  runPackage: typeof runPhiSitePackageCommand;
  /** Resolves early where `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /** Calls `handler` on SIGINT, SIGTERM and SIGHUP instead of ending the process, until the answer is called. */
  onInterrupt(handler: (signal: string) => void): () => void;
  /** The effective user; undefined where the platform has none (Windows). */
  uid(): number | undefined;
  platform: NodeJS.Platform;
  /** How long the Site's copy has to answer `--version` before the hand-over gives it up. */
  handoverProbeTimeoutMs: number;
  now(): number;
  out(line: string): void;
  err(line: string): void;
  /** Where a secret is typed or piped in (`token set`). */
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
};

function systemctl(args: readonly string[]) {
  return new Promise<{ code: number; output: string }>((resolve, reject) => {
    const child = spawn("systemctl", [...args], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, output: output.trim() }));
  });
}

const INTERRUPT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

const ignoreWriteError = () => undefined;

function onInterrupt(handler: (signal: string) => void) {
  // A dropped terminal must not end the put-back with a write error.
  for (const stream of [process.stdout, process.stderr]) {
    if (!stream.listeners("error").includes(ignoreWriteError)) stream.on("error", ignoreWriteError);
  }
  for (const signal of INTERRUPT_SIGNALS) process.on(signal, handler);
  return () => {
    for (const signal of INTERRUPT_SIGNALS) process.off(signal, handler);
  };
}

function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });
}

export function createPhisSiteContext(overrides: Partial<PhisSiteContext> = {}): PhisSiteContext {
  return {
    cwd: process.cwd(),
    env: process.env,
    version: PHIS_SITE_CLI_VERSION,
    execPath: process.execPath,
    paths: { hostDirectory: PHIS_SITE_HOST_DIRECTORY, hostFile: PHIS_HOST_FILE, buildLockDirectory: PHIS_BUILD_LOCK_DIRECTORY },
    hostName: () => hostname(),
    fetch: (input, init) => fetch(input, init),
    systemctl,
    registry: (cwd) => createPhiNpmViewRegistry({ cwd }),
    runPackage: runPhiSitePackageCommand,
    sleep,
    onInterrupt,
    uid: () => process.getuid?.(),
    platform: process.platform,
    handoverProbeTimeoutMs: 30_000,
    now: () => Date.now(),
    out: (line) => { process.stdout.write(`${line}\n`); },
    err: (line) => { process.stderr.write(`${line}\n`); },
    stdin: process.stdin,
    ...overrides,
  };
}
