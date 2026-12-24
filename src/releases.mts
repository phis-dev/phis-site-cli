import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { PhisSiteBuildPackage, PhisSiteHostFile } from "@phis/contracts/site-host";

import { tryPhisLock } from "./build-lock.mts";
import type { PhisSiteContext } from "./context.mts";
import { setPhisSiteInstanceDrain, phisSiteDrainFile, type PhisSiteInstance } from "./instances.mts";
import { PhisSiteRefusal } from "./refusal.mts";
import { readReleaseAppDirectory } from "./site-static-pool.mts";

/**
 * The releases of a Site on this host (`.phis/releases/<id>`), which of them each instance runs (its
 * `current` link), and switching an instance from one to another.
 */

export const PHIS_SITE_RELEASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
export const PHIS_READY_TIMEOUT_MS = 120_000;
export const PHIS_DRAIN_WAIT_SECONDS = 10;
const READY_POLL_MS = 1000;

export type PhisSiteRelease = {
  releaseId: string;
  directory: string;
  buildId: string;
  uiVersion: string;
  /** Null for a release built before 0.18, which names neither. */
  siteCliVersion: string | null;
  packages: readonly PhisSiteBuildPackage[] | null;
  builtAt: string;
};

export function phisSiteReleasesDirectory(siteRoot: string) {
  return path.join(siteRoot, ".phis", "releases");
}

function readReleaseFile(directory: string): PhisSiteRelease {
  const file = path.join(directory, "release.json");
  const record = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const text = (name: string) => {
    const value = record[name];
    if (typeof value !== "string" || !value) throw new Error(`${file} names no ${name}.`);
    return value;
  };
  const packages = record.packages;
  return {
    releaseId: text("releaseId"),
    directory,
    buildId: text("buildId"),
    uiVersion: text("uiVersion"),
    siteCliVersion: typeof record.siteCliVersion === "string" && record.siteCliVersion ? record.siteCliVersion : null,
    packages: Array.isArray(packages) ? packages as PhisSiteBuildPackage[] : null,
    builtAt: text("createdAt"),
  };
}

/** A release that can be run: its file, its server and its build files are all there. */
export function readPhisSiteRelease(siteRoot: string, releaseId: string): PhisSiteRelease {
  if (!PHIS_SITE_RELEASE_ID_PATTERN.test(releaseId)) throw new PhisSiteRefusal(`Not a release id: ${releaseId}.`);
  const directory = path.join(phisSiteReleasesDirectory(siteRoot), releaseId);
  if (!existsSync(directory)) {
    throw new PhisSiteRefusal(`Release ${releaseId} is not in ${phisSiteReleasesDirectory(siteRoot)}; phis-site release list shows what is.`);
  }
  try {
    const release = readReleaseFile(directory);
    if (release.releaseId !== releaseId) throw new Error(`its release.json names ${release.releaseId}`);
    const file = path.join(directory, "release.json");
    const appDirectory = readReleaseAppDirectory((JSON.parse(readFileSync(file, "utf8")) as { appDirectory?: unknown }).appDirectory, file);
    for (const needed of ["server.js", path.join(appDirectory, ".next", "static")]) {
      if (!existsSync(path.join(directory, needed))) throw new Error(`${needed} is missing`);
    }
    return release;
  } catch (error) {
    throw new PhisSiteRefusal(`Release ${releaseId} is not complete: ${(error as Error).message}.`);
  }
}

/** Every release on this host, newest first; a directory without a readable release is named, not guessed at. */
export function listPhisSiteReleases(siteRoot: string): { releases: PhisSiteRelease[]; unreadable: string[] } {
  const root = phisSiteReleasesDirectory(siteRoot);
  const releases: PhisSiteRelease[] = [];
  const unreadable: string[] = [];
  const names = existsSync(root) ? readdirSync(root, { withFileTypes: true }) : [];
  for (const entry of names) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    try {
      const release = readReleaseFile(path.join(root, entry.name));
      if (release.releaseId !== entry.name) throw new Error("other id");
      releases.push(release);
    } catch {
      unreadable.push(entry.name);
    }
  }
  // Release ids begin with their time.
  releases.sort((left, right) => (left.releaseId < right.releaseId ? 1 : -1));
  return { releases, unreadable };
}

/** Where a link leads and which release is there; `target` null where there is no link. */
export function readPhisInstanceLink(linkPath: string): { target: string | null; releaseId: string | null } {
  let target: string;
  try {
    target = readlinkSync(linkPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { target: null, releaseId: null };
    throw new PhisSiteRefusal(`${linkPath} is not a link to a release: ${(error as Error).message}`);
  }
  try {
    return { target, releaseId: readReleaseFile(linkPath).releaseId };
  } catch {
    return { target, releaseId: null };
  }
}

/** Sets a link in one step: written beside it and renamed over it. */
function setLink(linkPath: string, target: string) {
  const next = `${linkPath}.next`;
  rmSync(next, { force: true });
  symlinkSync(target, next);
  renameSync(next, linkPath);
}

export type PhisSiteReleaseHistory = { formatVersion: 1; instances: Record<string, string> };

function historyFile(siteRoot: string) {
  return path.join(siteRoot, ".phis", "release-history.json");
}

/** The last `release use` or `rollback`: the release each instance ran before it. */
export function readPhisSiteReleaseHistory(siteRoot: string): PhisSiteReleaseHistory {
  const file = historyFile(siteRoot);
  if (!existsSync(file)) return { formatVersion: 1, instances: {} };
  let parsed: Partial<PhisSiteReleaseHistory>;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<PhisSiteReleaseHistory>;
  } catch (error) {
    throw new PhisSiteRefusal(`${file} cannot be read: ${(error as Error).message}`);
  }
  if (parsed.formatVersion !== 1 || !parsed.instances || typeof parsed.instances !== "object"
    || Object.values(parsed.instances).some((value) => typeof value !== "string")) {
    throw new PhisSiteRefusal(`${file} is not a release history of version 1.`);
  }
  return parsed as PhisSiteReleaseHistory;
}

/** Written before the first link of a run changes, so an interrupted or failed run leaves the way back on record. */
export function writePhisSiteReleaseSnapshot(siteRoot: string, host: PhisSiteHostFile) {
  const history: PhisSiteReleaseHistory = { formatVersion: 1, instances: {} };
  for (const instance of host.instances) {
    const { releaseId } = readPhisInstanceLink(instance.linkPath);
    if (releaseId) history.instances[instance.id] = releaseId;
  }
  const file = historyFile(siteRoot);
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const pending = `${file}.${process.pid}.tmp`;
    writeFileSync(pending, `${JSON.stringify(history, null, 2)}\n`, { mode: 0o644 });
    renameSync(pending, file);
  } catch (error) {
    throw new PhisSiteRefusal(`${file} cannot be written; nothing was switched: ${(error as Error).message}`);
  }
}

export function phisSiteSwitchLockFile(siteRoot: string) {
  return path.join(siteRoot, ".phis", "switch.lock");
}

/**
 * One switch, rollback, restart or prune of a Site at a time on this host: two would move each other's links.
 * The second is refused rather than queued, so the operator sees that somebody else is at work.
 */
export async function withPhisSiteSwitchLock<T>(siteKey: string, siteRoot: string, work: () => Promise<T>): Promise<T> {
  const file = phisSiteSwitchLockFile(siteRoot);
  mkdirSync(path.dirname(file), { recursive: true });
  const held = await tryPhisLock(file);
  if (held === "busy") {
    throw new PhisSiteRefusal(
      `Another phis-site release, rollback, restart or prune works on ${siteKey} right now; nothing was switched, `
        + "restarted or removed. Run this again when that one has ended.",
    );
  }
  try {
    return await work();
  } finally {
    await held.release();
  }
}

/**
 * Runs `work` with SIGINT, SIGTERM and SIGHUP turned into an abort: a switch or restart cut short puts its
 * instance back instead of leaving it half done. Signals that follow are ignored while it does.
 */
export async function withPhisInterrupt<T>(ctx: PhisSiteContext, work: (interrupt: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const dispose = ctx.onInterrupt((signal) => {
    if (controller.signal.aborted) return;
    ctx.err(`Received ${signal}; leaving the instance in order before ending.`);
    controller.abort(signal);
  });
  try {
    return await work(controller.signal);
  } finally {
    dispose();
  }
}

/** `GET /api/site/ready` of one instance; null where it does not answer. */
export async function probePhisSiteReady(ctx: PhisSiteContext, port: number) {
  try {
    const response = await ctx.fetch(`http://127.0.0.1:${port}/api/site/ready`, {
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    const body = await response.json() as { ready?: unknown; release?: unknown };
    return { ready: body.ready === true, release: typeof body.release === "string" ? body.release : null };
  } catch {
    return null;
  }
}

/** Waits until the instance is ready and runs `releaseId` (any release where null), or the deadline passes. */
export async function waitForPhisSiteReady(ctx: PhisSiteContext, port: number, releaseId: string | null, interrupt?: AbortSignal) {
  const deadline = ctx.now() + PHIS_READY_TIMEOUT_MS;
  for (;;) {
    if (interrupt?.aborted) return false;
    const state = await probePhisSiteReady(ctx, port);
    if (state?.ready && (releaseId === null || state.release === releaseId)) return true;
    if (ctx.now() >= deadline) return false;
    await ctx.sleep(READY_POLL_MS, interrupt);
  }
}

/** Null where the unit was restarted, else why not; a `systemctl` that cannot be run is a reason, not a crash. */
export async function restartPhisSiteUnit(ctx: PhisSiteContext, unit: string) {
  try {
    const result = await ctx.systemctl(["restart", "--no-ask-password", unit]);
    return result.code === 0 ? null : `systemctl restart ${unit} failed (exit ${result.code}): ${result.output || "no message"}`;
  } catch (error) {
    return `systemctl restart ${unit} failed: ${(error as Error).message}`;
  }
}

/** With several instances, one is taken out of rotation and given time to finish before it is restarted. */
async function drainBeforeRestart(
  ctx: PhisSiteContext,
  host: PhisSiteHostFile,
  instance: PhisSiteInstance,
  waitSeconds: number,
  interrupt: AbortSignal,
) {
  // An instance that does not run has no runtime directory and nothing to finish.
  if (host.instances.length < 2 || !existsSync(path.dirname(phisSiteDrainFile(instance)))) return;
  setPhisSiteInstanceDrain(instance, true);
  await ctx.sleep(waitSeconds * 1000, interrupt);
}

/** After a restart that did not happen, the instance must not stay out of rotation. */
function undrain(instance: PhisSiteInstance) {
  try {
    rmSync(phisSiteDrainFile(instance), { force: true });
    return "";
  } catch (error) {
    return ` It is still drained (${(error as Error).message}): remove ${phisSiteDrainFile(instance)}.`;
  }
}

/**
 * Keeps an instance that was not verified out of rotation where there are others to serve: its restart took
 * the drain file with the runtime directory, so it is set again.
 */
function keepDrained(host: PhisSiteHostFile, instance: PhisSiteInstance) {
  if (host.instances.length < 2) return "";
  try {
    setPhisSiteInstanceDrain(instance, true);
  } catch {
    // No runtime directory: it does not run, so it is in no rotation.
    return "";
  }
  return ` It stays drained; once it is in order: phis-site undrain --instance ${instance.id}.`;
}

/** Brings an instance back to what it ran and says what state it is left in, with what is left to do by hand. */
async function putPhisSiteInstanceBack(ctx: PhisSiteContext, input: {
  host: PhisSiteHostFile;
  instance: PhisSiteInstance;
  previous: { target: string | null; releaseId: string | null };
  release: PhisSiteRelease;
}) {
  const { host, instance, previous, release } = input;
  const relink = () => {
    if (previous.target === null) rmSync(instance.linkPath, { force: true });
    else setLink(instance.linkPath, previous.target);
  };
  try {
    relink();
  } catch (error) {
    const hand = previous.target === null
      ? `rm ${instance.linkPath} && systemctl stop ${instance.unit} (as root)`
      : `ln -sfn ${previous.target} ${instance.linkPath} && systemctl restart ${instance.unit}`;
    return `Its link could not be put back (${(error as Error).message}) and still leads to ${release.releaseId}. `
      + `By hand: ${hand}.${keepDrained(host, instance)}`;
  }
  // Nothing to go back to, so a restart would only fail or start the same again. Only root may stop a unit.
  if (previous.releaseId === null) {
    return (previous.target === null
      ? "It had no release before: its link is removed, "
      : `Its link led to no readable release before and is back as it was (${previous.target}), `)
      + `and the unit was not restarted again, so it still runs what did not come up. As root: systemctl stop ${instance.unit}.`
      + keepDrained(host, instance);
  }
  const again = await restartPhisSiteUnit(ctx, instance.unit);
  if (!again && await waitForPhisSiteReady(ctx, instance.port, previous.releaseId)) {
    const stuck = undrain(instance);
    return `It is back on ${previous.releaseId} and ready.${stuck}`;
  }
  return `Its link is back on ${previous.releaseId}, but it is not ready: ${again ?? "no answer in time"}. `
    + `By hand: see journalctl -u ${instance.unit}, then systemctl restart ${instance.unit}.${keepDrained(host, instance)}`;
}

/**
 * Switches one instance to a release: link, restart, wait. Where it does not become ready on it, or a signal
 * cuts the switch short, the link goes back, the instance is restarted on what it ran, and the switch is refused.
 */
export async function switchPhisSiteInstance(ctx: PhisSiteContext, input: {
  host: PhisSiteHostFile;
  instance: PhisSiteInstance;
  release: PhisSiteRelease;
  drainWaitSeconds: number;
  interrupt: AbortSignal;
}) {
  const { host, instance, release, interrupt } = input;
  const previous = readPhisInstanceLink(instance.linkPath);
  const refuse = (failure: string, state: string) =>
    new PhisSiteRefusal(`Instance ${instance.id} was not switched to ${release.releaseId}: ${failure}. ${state}`);
  const interrupted = () => `interrupted by ${String(interrupt.reason)}`;
  await drainBeforeRestart(ctx, host, instance, input.drainWaitSeconds, interrupt);
  if (interrupt.aborted) throw refuse(interrupted(), `Nothing about it was changed; it is in rotation.${undrain(instance)}`);
  try {
    setLink(instance.linkPath, path.relative(path.dirname(instance.linkPath), release.directory));
  } catch (error) {
    throw refuse((error as Error).message, `Its link is unchanged and it was not restarted.${undrain(instance)}`);
  }
  let failure: string | null;
  try {
    failure = await restartPhisSiteUnit(ctx, instance.unit);
    if (!failure && !await waitForPhisSiteReady(ctx, instance.port, release.releaseId, interrupt)) {
      failure = `it did not become ready on ${release.releaseId} within ${PHIS_READY_TIMEOUT_MS / 1000} s`;
    }
  } catch (error) {
    failure = (error as Error).message;
  }
  if (interrupt.aborted) failure = interrupted();
  if (!failure) return;
  throw refuse(failure, await putPhisSiteInstanceBack(ctx, { host, instance, previous, release }));
}

/** Restarts one instance on what it runs, and waits for it. */
export async function restartPhisSiteInstance(ctx: PhisSiteContext, input: {
  host: PhisSiteHostFile;
  instance: PhisSiteInstance;
  drainWaitSeconds: number;
  interrupt: AbortSignal;
}) {
  const { host, instance, interrupt } = input;
  const running = readPhisInstanceLink(instance.linkPath);
  await drainBeforeRestart(ctx, host, instance, input.drainWaitSeconds, interrupt);
  if (interrupt.aborted) {
    throw new PhisSiteRefusal(
      `Instance ${instance.id} was not restarted: interrupted by ${String(interrupt.reason)}. It is in rotation.${undrain(instance)}`,
    );
  }
  const failure = await restartPhisSiteUnit(ctx, instance.unit)
    ?? (await waitForPhisSiteReady(ctx, instance.port, running.releaseId, interrupt)
      ? null
      : `it did not become ready within ${PHIS_READY_TIMEOUT_MS / 1000} s`);
  if (interrupt.aborted) {
    throw new PhisSiteRefusal(
      `Interrupted by ${String(interrupt.reason)} while instance ${instance.id} was restarting; the restart was issued `
        + `and it was not seen ready (systemctl status ${instance.unit}).${undrain(instance)}`,
    );
  }
  if (failure) {
    throw new PhisSiteRefusal(`Instance ${instance.id} was not restarted: ${failure}.${undrain(instance)}`);
  }
}

/** A staging directory this old belongs to no build: the build unit ends one long before. */
const STAGING_LEFTOVER_MS = 24 * 60 * 60 * 1000;

/** What builds that were cut short left behind; the caller holds the Site's build. */
export function removePhisSiteStagingLeftovers(siteRoot: string, now: number) {
  const root = phisSiteReleasesDirectory(siteRoot);
  const removed: string[] = [];
  for (const entry of existsSync(root) ? readdirSync(root, { withFileTypes: true }) : []) {
    if (!entry.isDirectory() || !entry.name.startsWith(".staging-")) continue;
    const directory = path.join(root, entry.name);
    if (now - statSync(directory).mtimeMs < STAGING_LEFTOVER_MS) continue;
    rmSync(directory, { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed;
}

/**
 * Removes releases that no instance runs, the pool does not name, `release rollback` does not lead to and that
 * are not among the newest `keep`.
 */
export function prunePhisSiteReleases(input: {
  siteRoot: string;
  keep: number;
  running: ReadonlySet<string>;
  pooled: ReadonlySet<string>;
  previous: ReadonlySet<string>;
}) {
  const { releases, unreadable } = listPhisSiteReleases(input.siteRoot);
  const removed: string[] = [];
  const kept: string[] = [];
  releases.forEach((release, index) => {
    if (index < input.keep || input.running.has(release.releaseId) || input.pooled.has(release.releaseId)
      || input.previous.has(release.releaseId)) {
      kept.push(release.releaseId);
      return;
    }
    rmSync(release.directory, { recursive: true, force: true });
    removed.push(release.releaseId);
  });
  return { kept, removed, unreadable };
}
