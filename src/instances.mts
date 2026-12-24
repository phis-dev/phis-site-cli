import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fchmodSync, fchownSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import path from "node:path";

import type { PhisSiteHostFile } from "@phis/contracts/site-host";

import {
  addReleaseToSiteStaticPool,
  assertSiteStaticPoolWriter,
  pruneSiteStaticPool,
  readSiteRunningReleaseDirectories,
  readSiteRunningReleases,
  readSiteStaticPoolManifests,
  withSiteStaticPoolLock,
  type PhiSiteStaticPoolAddition,
  type PhiSiteStaticPoolPrune,
} from "./site-static-pool.mts";
import { assertPhisSecretMode } from "./keys.mts";
import { PhisSiteRefusal } from "./refusal.mts";

/**
 * A Site's instances on this host, as its host file names them: the static pool every release adds its
 * build files to, draining an instance before it stops, and the one Server Actions key all of a Site's
 * builds share. None of it needs Core.
 */

export type PhisSiteInstance = PhisSiteHostFile["instances"][number];

export function phisSiteLinkPaths(host: PhisSiteHostFile) {
  return host.instances.map((instance) => instance.linkPath);
}

export type PhisSiteStaticSync = {
  pool: string;
  keepReleases: number;
  added: PhiSiteStaticPoolAddition[];
  running: string[];
} & PhiSiteStaticPoolPrune;

/**
 * Adds the given releases' build files to the Site's static pool, then keeps the newest releases the host
 * file says and every release an instance on this host runs, and removes the rest, all under the pool's lock.
 */
export async function syncPhisSiteStaticPool(
  host: PhisSiteHostFile,
  releaseDirectories: readonly string[],
  /** A switch passes it: a broken instance link is what it is run to leave, so it is named and skipped. */
  onBrokenLink?: (message: string) => void,
): Promise<PhisSiteStaticSync> {
  const pool = host.staticPoolPath;
  const keepReleases = host.staticPoolReleases;
  return withSiteStaticPoolLock(pool, async () => {
    const added: PhiSiteStaticPoolAddition[] = [];
    for (const release of releaseDirectories) {
      added.push(await addReleaseToSiteStaticPool({ pool, release }));
    }
    const running = await readSiteRunningReleases(phisSiteLinkPaths(host), onBrokenLink);
    // What was just added stays: a release is put here to be switched to, though no instance runs it yet.
    const keep = [...running, ...added.map((entry) => entry.releaseId)];
    const pruned = await pruneSiteStaticPool({ pool, keepNewest: keepReleases, running: keep });
    return { pool, keepReleases, added, running, ...pruned };
  });
}

/**
 * What `update` checks before it installs and builds, so that nothing it can know beforehand stops it
 * after the build: that it may write the static pool (not as root, on a host with `flock`), and that every
 * instance link leads to a release, which the prune after the build reads.
 */
export async function checkPhisSiteStaticPoolBeforeBuild(host: PhisSiteHostFile) {
  if (process.platform === "win32") {
    throw new PhisSiteRefusal("The static pool is locked with flock(1), which Windows does not have.");
  }
  assertSiteStaticPoolWriter(host.staticPoolPath);
  await readSiteRunningReleaseDirectories(phisSiteLinkPaths(host));
}

/**
 * The releases the Site's instances on this host run that its static pool holds no manifest of: a web
 * server that serves the pool answers 404 for their build files until `static sync` adds them.
 */
export async function findPhisSiteStaticPoolGaps(host: PhisSiteHostFile) {
  const running = await readSiteRunningReleases(phisSiteLinkPaths(host));
  if (running.length === 0) return { pool: host.staticPoolPath, missing: [] as string[] };
  const pooled = new Set((await readSiteStaticPoolManifests(host.staticPoolPath)).map((manifest) => manifest.releaseId));
  return { pool: host.staticPoolPath, missing: running.filter((releaseId) => !pooled.has(releaseId)) };
}

/** The file a drained instance's readiness reads, in the runtime directory its unit has. */
export function phisSiteDrainFile(instance: PhisSiteInstance) {
  return path.join(instance.runtimeDirectory, "drain");
}

/**
 * Takes one instance out of rotation, or back. Its readiness (`GET /api/site/ready`, `@phis/ui`) answers 503
 * while the file exists; a balancer that probes it stops sending. systemd removes the directory when the
 * instance stops, so a restart brings it back by itself. Returns whether anything changed.
 */
export function setPhisSiteInstanceDrain(instance: PhisSiteInstance, drain: boolean) {
  const file = phisSiteDrainFile(instance);
  if (!existsSync(path.dirname(file))) {
    throw new PhisSiteRefusal(
      `${path.dirname(file)} does not exist: instance ${instance.id} is not running, or its unit has no RuntimeDirectory=`
        + " (the operator renders it with phis site config systemd).",
    );
  }
  if (drain) {
    if (existsSync(file)) return false;
    closeSync(openSync(file, "wx", 0o644));
    return true;
  }
  const changed = existsSync(file);
  rmSync(file, { force: true });
  return changed;
}

/**
 * Where a Site keeps the key Next encrypts Server Action arguments with, beside its transport key:
 * `config/next-server-actions-key`, mode 0600, ignored by git.
 */
export const PHIS_SITE_SERVER_ACTIONS_KEY_FILE = "config/next-server-actions-key";

const SERVER_ACTIONS_KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/u;

/** Writes a new key, 0600 from its creation, owned by `owner` when this runs as root. Never printed. */
function writeServerActionsKeyFile(file: string, owner: { uid: number; gid: number }) {
  const descriptor = openSync(file, "wx", 0o600);
  let written = false;
  try {
    fchmodSync(descriptor, 0o600);
    if (process.getuid?.() === 0) fchownSync(descriptor, owner.uid, owner.gid);
    writeSync(descriptor, randomBytes(32).toString("base64"));
    written = true;
  } finally {
    closeSync(descriptor);
    if (!written) rmSync(file, { force: true });
  }
}

/**
 * The Site's Server Actions key (`NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`, 32 random bytes in base64), made
 * once and read by every build after.
 *
 * Next salts every Server Action's id with it, and writes it into the build: the server's
 * `.next/server/server-reference-manifest.json` (`encryptionKey`), which a release carries, and the build
 * cache's `.next/cache/.rscinfo`. So the key file stays out of a release, but the key does not; a release's
 * directories are closed to everyone but the Site's account and group for that (scaffold.mts). Left to
 * Next, the key is regenerated every 14 days, and from then on two releases neither read each other's
 * encrypted arguments nor know each other's actions. With one key per Site, every release, and every
 * instance, shares both, so a page an instance on the previous release rendered still works against one on
 * the next while a rollout runs. The build reads it from its environment.
 */
export function ensurePhisSiteServerActionsKey(siteRoot: string): { file: string; created: boolean; key: string } {
  const file = path.join(siteRoot, PHIS_SITE_SERVER_ACTIONS_KEY_FILE);
  let created = false;
  if (!existsSync(file)) {
    writeServerActionsKeyFile(file, statSync(path.dirname(file)));
    created = true;
  }
  return { file, created, key: readServerActionsKey(file) };
}

function readServerActionsKey(file: string) {
  assertPhisSecretMode(file);
  const key = readFileSync(file, "utf8").trim();
  if (!SERVER_ACTIONS_KEY_PATTERN.test(key) || Buffer.from(key, "base64").length !== 32) {
    throw new PhisSiteRefusal(`${file} does not hold a Server Actions key (32 bytes in base64); remove it and run phis-site update again.`);
  }
  return key;
}

/**
 * Replaces the Site's Server Actions key, owned and moded as the one it replaces (written beside it and
 * renamed over it, so a build never reads half a key). Nothing running changes: every release carries the
 * key it was built with.
 */
export function rotatePhisSiteServerActionsKey(siteKey: string, siteRoot: string) {
  const file = path.join(siteRoot, PHIS_SITE_SERVER_ACTIONS_KEY_FILE);
  if (!existsSync(file)) {
    throw new PhisSiteRefusal(`${file} does not exist: ${siteKey} has no Server Actions key yet, which phis-site update makes.`);
  }
  readServerActionsKey(file);
  const current = statSync(file);
  const uid = process.getuid?.();
  if (uid !== undefined && uid !== 0 && uid !== current.uid) {
    throw new PhisSiteRefusal(`${file} belongs to uid ${current.uid}; rotate it as that account or as root, so the new key is owned as the old one.`);
  }
  const pending = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeServerActionsKeyFile(pending, current);
  try {
    readServerActionsKey(pending);
    renameSync(pending, file);
  } catch (error) {
    rmSync(pending, { force: true });
    throw error;
  }
  return file;
}
