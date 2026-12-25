import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, fchmodSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { runPhisSiteBuild, type PhisSiteBuildResult } from "../build.mts";
import { PHIS_LOCK_WAIT_MS, withPhisBuildLock, withPhisLock } from "../build-lock.mts";
import type { PhisSiteCommand, PhisSiteInput } from "../command.mts";
import type { PhisSiteContext } from "../context.mts";
import { assertPhisSiteExists, resolvePhisCommandSite, type PhisSiteTarget } from "../host.mts";
import { checkPhisSiteStaticPoolBeforeBuild } from "../instances.mts";
import { phisSiteBuildCredentials } from "../keys.mts";
import { readSiteModuleList } from "../modules.mts";
import { PhisSiteRefusal } from "../refusal.mts";
import { PHIS_DRAIN_WAIT_SECONDS, readPhisSiteRelease } from "../releases.mts";
import { printPhisReportNotes, reportPhisSiteAfterChange } from "../report.mts";
import type { PhiSiteScaffoldPackageManager } from "../scaffold.mts";
import { openPhisSiteCore, selectPhisSiteInstances } from "../site-access.mts";
import { packageOutput, printPhisJson, readPackageManagerFlag } from "./shared.mts";
import { runPhisReleaseSwitch } from "./release.mts";

/**
 * What the build unit is asked and what it answers, under `.phis/build/`: the unit takes no arguments beyond
 * the Site, and its output goes to `build.log`.
 */
type BuildRequest = { formatVersion: 1; id: string; packageManager?: PhiSiteScaffoldPackageManager };
type BuildAnswer =
  | { formatVersion: 1; id: string; ok: true; result: PhisSiteBuildResult }
  | { formatVersion: 1; id: string; ok: false; error: string };

export function phisSiteBuildFiles(siteRoot: string) {
  const directory = path.join(siteRoot, ".phis", "build");
  return {
    directory,
    request: path.join(directory, "request.json"),
    result: path.join(directory, "result.json"),
    log: path.join(directory, "build.log"),
    lock: path.join(directory, "caller.lock"),
  };
}

function writeJson(file: string, value: unknown) {
  const pending = `${file}.${process.pid}.tmp`;
  rmSync(pending, { force: true });
  writeFileSync(pending, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(pending, file);
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function logTail(file: string, lines = 40) {
  return existsSync(file) ? readFileSync(file, "utf8").trimEnd().split("\n").slice(-lines).join("\n") : "";
}

const BUILD_UNIT_POLL_MS = 2000;

/**
 * An interrupted `update` leaves its unit building. Starting it again would join that run, whose answer names
 * the earlier request, so it is waited for first and the new request written when the unit is free.
 */
async function waitForBuildUnit(ctx: PhisSiteContext, unit: string) {
  const deadline = ctx.now() + PHIS_LOCK_WAIT_MS;
  let announced = false;
  // A running oneshot unit is "activating"; the exit code says only that it is not "active".
  while (/^(activating|active|deactivating|reloading)$/mu.test((await ctx.systemctl(["is-active", unit])).output.trim())) {
    if (ctx.now() >= deadline) throw new PhisSiteRefusal(`${unit} is still building and does not end.`);
    if (!announced) ctx.err(`An earlier build is still running in ${unit}; waiting for it to end.`);
    announced = true;
    await ctx.sleep(BUILD_UNIT_POLL_MS);
  }
}

/**
 * Builds through the Site's build unit, which runs under the operator's limits. One caller of a Site at a
 * time: `systemctl start` of a running unit would join its run, and this request would never be built.
 */
async function buildInUnit(
  ctx: PhisSiteContext,
  target: PhisSiteTarget,
  unit: string,
  input: { packageManager?: PhiSiteScaffoldPackageManager; json: boolean },
): Promise<PhisSiteBuildResult> {
  const files = phisSiteBuildFiles(target.root);
  mkdirSync(files.directory, { recursive: true, mode: 0o750 });
  return withPhisLock(ctx, [files.lock], () => ctx.err("Waiting for the build of this Site that is running."), async () => {
    await waitForBuildUnit(ctx, unit);
    const id = randomBytes(8).toString("hex");
    rmSync(files.result, { force: true });
    writeJson(files.request, {
      formatVersion: 1, id, ...(input.packageManager ? { packageManager: input.packageManager } : {}),
    } satisfies BuildRequest);
    if (!input.json) ctx.out(`Building in ${unit}; its output is in ${files.log} and the journal.`);
    const started = await ctx.systemctl(["start", "--no-ask-password", unit]);
    const answer = readJson<BuildAnswer>(files.result);
    if (answer?.id === id && answer.ok) return answer.result;
    // Asked even where the build wrote an error itself: it may see its child die before systemd stops it.
    const killed = (await ctx.systemctl(["show", "-p", "Result", "--value", unit])).output.trim() === "oom-kill";
    const reason = killed
      ? `it was ended for lack of memory (${unit}: oom-kill). buildMemoryMaxMb is the build's memory limit `
        + "(phis site config set limits, then render and install the units again). The running Site was not touched."
      : answer?.id === id && !answer.ok
        ? answer.error
        : `${unit} gave no result (systemctl start exit ${started.code}: ${started.output || "no message"})`;
    throw new PhisSiteRefusal(`The build of ${target.key} failed: ${reason}\n${logTail(files.log)}`);
  });
}

async function buildHere(
  ctx: PhisSiteContext,
  target: PhisSiteTarget,
  input: { packageManager?: PhiSiteScaffoldPackageManager; command: PhisSiteInput; buildEnv: Record<string, string> },
) {
  return withPhisBuildLock(ctx, () => ctx.err("Waiting for another build on this host."), () => runPhisSiteBuild(ctx, target, {
    packageManager: input.packageManager,
    buildEnv: input.buildEnv,
    io: {
      // A --json answer is the only thing on stdout.
      out: input.command.json ? () => undefined : ctx.out,
      err: ctx.err,
      output: packageOutput(input.command),
    },
  }));
}

async function runUpdate(ctx: PhisSiteContext, input: PhisSiteInput) {
  const target = resolvePhisCommandSite(ctx, input);
  assertPhisSiteExists(target);
  const use = input.switch("use");
  if (use && !target.host) throw new PhisSiteRefusal("--use switches instances, which the Site's host file names; there is none here.");
  // Before anything is installed or built: what would otherwise stop it after the build.
  readSiteModuleList(target.root, target.key);
  if (target.host) await checkPhisSiteStaticPoolBeforeBuild(target.host);
  // The build unit loads the key itself; a build of this process has to be told where it is.
  const buildEnv = target.host?.buildUnit ? {} : phisSiteBuildCredentials(ctx.env, target.root);
  await openPhisSiteCore(ctx, target);
  const packageManager = readPackageManagerFlag(input);
  const built = target.host?.buildUnit
    ? await buildInUnit(ctx, target, target.host.buildUnit, { packageManager, json: input.json })
    : await buildHere(ctx, target, { packageManager, command: input, buildEnv });

  // Told right after the build, with no instance on it: until then its pictures would count as unused.
  let report = target.host ? await reportPhisSiteAfterChange(ctx, target) : null;
  if (!input.json) {
    // With --use the switch reports again and names them then.
    if (!use && report?.ok) printPhisReportNotes(ctx, report);
    ctx.out(`Built release ${built.release.releaseId} of ${target.key}.`);
    if (built.serverActionsKey.created) {
      ctx.out(`  Made the Site's Server Actions key in ${built.serverActionsKey.file}; every later build uses it.`);
    }
    if (built.staticPool) {
      ctx.out(`  Static pool ${built.staticPool.pool}: ${built.staticPool.kept.length} release(s) kept, `
        + `${built.staticPool.removedFiles} file(s) of ${built.staticPool.removedReleases.length} older release(s) removed.`);
    }
    if (built.runtimeConfigMissing) {
      ctx.out(`  note: ${path.join(target.root, "config", "site-runtime.json")} does not exist. The release reads it from `
        + "there; create it from config/site-runtime.example.json before starting the release.");
    }
    if (!use) ctx.out(`  Nothing runs it yet: phis-site release use ${built.release.releaseId}`);
  }
  let switched = null;
  if (use && target.host) {
    const release = readPhisSiteRelease(target.root, built.release.releaseId);
    const outcome = await runPhisReleaseSwitch(ctx, {
      target,
      host: target.host,
      plan: () => selectPhisSiteInstances(ctx, target).map((instance) => ({ instance, release })),
      drainWaitSeconds: PHIS_DRAIN_WAIT_SECONDS,
      json: input.json,
    });
    switched = outcome.switched;
    // The switch's report states more than the build's; its outcome is the one that counts.
    report = outcome.report;
  }
  if (input.json) {
    printPhisJson(ctx, { ok: report?.ok ?? true, action: "update", site: target.key, build: built, switched, report });
  }
  if (report && !report.ok) {
    ctx.err(report.error);
    return report.exitCode;
  }
  return 0;
}

/** `build-run`: the build unit's `ExecStart`. Waits for a free build slot and builds what the request says. */
async function runBuildRun(ctx: PhisSiteContext, input: PhisSiteInput) {
  const target = resolvePhisCommandSite(ctx, input);
  assertPhisSiteExists(target);
  const files = phisSiteBuildFiles(target.root);
  const request = readJson<BuildRequest>(files.request);
  if (request?.formatVersion !== 1 || typeof request.id !== "string") {
    throw new PhisSiteRefusal(`${files.request} holds no build request; phis-site update writes it.`);
  }
  const log = openSync(files.log, "w", 0o600);
  fchmodSync(log, 0o600);
  const record = (chunk: string | Buffer) => { appendFileSync(log, chunk); };
  const io = {
    out: (line: string) => { record(`${line}\n`); ctx.out(line); },
    err: (line: string) => { record(`${line}\n`); ctx.err(line); },
    output: (chunk: Buffer) => { record(chunk); process.stdout.write(chunk); },
  };
  try {
    const result = await withPhisBuildLock(ctx, () => io.out("Waiting for another build on this host."), () =>
      runPhisSiteBuild(ctx, target, { packageManager: request.packageManager, io }));
    writeJson(files.result, { formatVersion: 1, id: request.id, ok: true, result } satisfies BuildAnswer);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    record(`${message}\n`);
    writeJson(files.result, { formatVersion: 1, id: request.id, ok: false, error: message } satisfies BuildAnswer);
    throw error;
  } finally {
    closeSync(log);
  }
}

export const PHIS_SITE_UPDATE_COMMANDS: readonly PhisSiteCommand[] = [
  {
    name: "update",
    usage: `phis-site update [<key>] [--use] [--package-manager pnpm|npm|yarn|bun]
  Reconciles the Site, installs, hands the Modules' pictures and product proposals to Core and builds a new
  release, in the Site's build unit where the host file names one. One build at a time on a host. Nothing is
  switched without --use (release use). Exit code 3: built, but Core was not told.`,
    flags: { use: "boolean", "package-manager": "string" },
    maxArguments: 1,
    keyArgument: true,
    linux: true,
    copy: "site",
    run: runUpdate,
  },
  {
    name: "build-run",
    usage: `phis-site build-run <key>
  What the Site's build unit runs: builds what phis-site update asked for.`,
    maxArguments: 1,
    keyArgument: true,
    linux: true,
    internal: true,
    copy: "site",
    run: runBuildRun,
  },
];
