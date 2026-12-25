import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";

import { withPhisLock } from "./build-lock.mts";

import type { PhisSiteContext } from "./context.mts";
import type { PhisSiteTarget } from "./host.mts";
import { ensurePhisSiteServerActionsKey, syncPhisSiteStaticPool, type PhisSiteStaticSync } from "./instances.mts";
import { phisSiteSwitchLockFile } from "./releases.mts";
import { readSiteModuleList, writeSiteModuleProjection } from "./modules.mts";
import { reconcilePhiSiteScaffold, resolvePhiSiteInstallArgs, type PhiSiteScaffoldPackageManager } from "./scaffold.mts";
import { runSiteUpdateAfterInstall } from "./site-update.mts";
import { flattenPhiSiteVersions, resolvePhiSiteScaffoldVersions } from "./site-versions.mts";
import { lazyPhisSiteCore } from "./site-access.mts";

/** Where a build's lines go: the terminal, or the build unit's log. */
export type PhisSiteBuildIo = {
  out(line: string): void;
  err(line: string): void;
  /** Takes the package manager's output; absent, it shares this process's. */
  output?: (chunk: Buffer) => void;
};

/** Held while a build of the Site runs, so `release prune` leaves its staging directory alone. */
export function phisSiteBuildHoldFile(siteRoot: string) {
  return path.join(siteRoot, ".phis", "build", "site.lock");
}

/** How long a finished build waits for a switch of the Site to end: several instances, each drained and awaited. */
const SWITCH_WAIT_MS = 15 * 60_000;

/**
 * The sync prunes the pool, so it takes the switch's lock: run beside a switch it could remove the release
 * that one is about to use. Where the lock does not come free the build holds, and `release use` adds the
 * release's files itself.
 */
function syncPoolBesideSwitches(
  ctx: PhisSiteContext,
  siteRoot: string,
  host: NonNullable<PhisSiteTarget["host"]>,
  release: string,
  io: PhisSiteBuildIo,
) {
  return withPhisLock<PhisSiteStaticSync | null>(
    ctx,
    [phisSiteSwitchLockFile(siteRoot)],
    () => io.out("Waiting for the switch, restart or prune of this Site that is running."),
    () => syncPhisSiteStaticPool(host, [release]),
    {
      waitMs: SWITCH_WAIT_MS,
      onTimeout: () => {
        io.err("Warning: a switch, restart or prune of this Site did not end; the static pool was not updated. "
          + "release use adds the new release's files before it switches.");
        return null;
      },
    },
  );
}

/**
 * One build of a Site: reconcile the scaffold, install, hand the Modules' pictures and product proposals to
 * Core, typecheck, build, and keep the result as a release with its files in the static pool. It switches
 * nothing: the instances run what they ran.
 */
export async function runPhisSiteBuild(
  ctx: PhisSiteContext,
  target: PhisSiteTarget,
  options: { packageManager?: PhiSiteScaffoldPackageManager; io: PhisSiteBuildIo; buildEnv?: Record<string, string> },
) {
  const hold = phisSiteBuildHoldFile(target.root);
  mkdirSync(path.dirname(hold), { recursive: true, mode: 0o750 });
  return withPhisLock(ctx, [hold], () => options.io.out("Waiting for the build of this Site that is running."), () =>
    buildHeld(ctx, target, options));
}

async function buildHeld(
  ctx: PhisSiteContext,
  target: PhisSiteTarget,
  options: { packageManager?: PhiSiteScaffoldPackageManager; io: PhisSiteBuildIo; buildEnv?: Record<string, string> },
) {
  const { io } = options;
  // Before anything is written: without the list the Site would be built as one with no Modules.
  const modules = readSiteModuleList(target.root, target.key);
  const versions = await resolvePhiSiteScaffoldVersions({
    lineVersion: ctx.version,
    siteRoot: target.root,
    mode: "reconcile",
    registry: ctx.registry(target.root),
  });
  const reconciled = await reconcilePhiSiteScaffold(target.root, {
    siteKey: target.key,
    packageManager: options.packageManager,
    packageVersions: flattenPhiSiteVersions(versions),
  }, "reconcile");
  const manager = reconciled.packageManager;
  await ctx.runPackage(target.root, manager, resolvePhiSiteInstallArgs(manager, false), {}, io.output);
  // `src/generated/` is not in the Site's git, and only here are the packages certainly installed: a fresh
  // clone, or a Module added with --spec, would otherwise be built without it or not at all.
  for (const packageName of writeSiteModuleProjection(target.root, modules).unplacedPackages) {
    io.err(`Warning: ${packageName} declares no Module in package.json#phis, so no Area holds it.`);
  }
  // One key for every build of the Site, so its releases share Server Action ids and encrypted arguments.
  const serverActionsKey = ensurePhisSiteServerActionsKey(target.root);
  const built = await runSiteUpdateAfterInstall({
    siteKey: target.key,
    siteRoot: target.root,
    packageNames: modules.map((entry) => entry.packageName),
    manager,
    core: lazyPhisSiteCore(ctx, target),
    siteCliVersion: ctx.version,
    serverActionsKey: serverActionsKey.key,
    buildEnv: options.buildEnv,
    runPackage: ctx.runPackage,
    out: io.out,
    warn: io.err,
    output: io.output,
  });
  // The web server sends /_next/static/ from the pool, so the release's files are there before it runs.
  const staticPool = target.host ? await syncPoolBesideSwitches(ctx, target.root, target.host, built.release.path, io) : null;
  return {
    root: target.root,
    packageManager: manager,
    changes: reconciled.changes,
    release: built.release,
    moduleMedia: built.moduleMedia,
    moduleProducts: built.moduleProducts,
    staticPool,
    serverActionsKey: { file: serverActionsKey.file, created: serverActionsKey.created },
    // The release links to this file rather than carrying it, so a release built without it starts and fails.
    runtimeConfigMissing: !existsSync(path.join(target.root, "config", "site-runtime.json")),
  };
}

export type PhisSiteBuildResult = Awaited<ReturnType<typeof runPhisSiteBuild>>;
