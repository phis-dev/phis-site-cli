import path from "node:path";
import { existsSync } from "node:fs";

import type { PhisSiteCommand, PhisSiteInput } from "../command.mts";
import type { PhisSiteContext } from "../context.mts";
import { assertPhisSiteExists, requirePhisSiteHost, resolvePhisCommandSite } from "../host.mts";
import {
  phisSiteDrainFile,
  phisSiteLinkPaths,
  rotatePhisSiteServerActionsKey,
  setPhisSiteInstanceDrain,
  syncPhisSiteStaticPool,
} from "../instances.mts";
import { PhisSiteRefusal } from "../refusal.mts";
import { PHIS_SITE_RELEASE_ID_PATTERN, phisSiteReleasesDirectory } from "../releases.mts";
import { selectPhisSiteInstances } from "../site-access.mts";
import { readSiteRunningReleaseDirectories, readSiteRunningReleases, readSiteStaticPoolManifests } from "../site-static-pool.mts";
import { printPhisJson } from "./shared.mts";

function drainCommand(ctx: PhisSiteContext, input: PhisSiteInput, drain: boolean) {
  const target = resolvePhisCommandSite(ctx, input);
  const results = selectPhisSiteInstances(ctx, target, input.flag("instance")).map((instance) => ({
    instance: instance.id,
    file: phisSiteDrainFile(instance),
    changed: setPhisSiteInstanceDrain(instance, drain),
  }));
  if (input.json) {
    printPhisJson(ctx, { ok: true, action: drain ? "drain" : "undrain", site: target.key, instances: results });
    return;
  }
  for (const result of results) {
    const name = `${target.key} instance ${result.instance}`;
    ctx.out(drain
      ? `${result.changed ? "Drained" : "Already drained:"} ${name}; GET /api/site/ready answers 503 until it restarts or is undrained.`
      : `${result.changed ? "Undrained" : "Not drained:"} ${name}; GET /api/site/ready answers 200 again.`);
  }
}

export const PHIS_SITE_INSTANCE_COMMANDS: readonly PhisSiteCommand[] = [
  {
    name: "drain",
    usage: `phis-site drain [--instance <n>]
  Takes instances out of rotation (their readiness answers 503) before they are stopped; all without --instance.`,
    flags: { instance: "string" },
    copy: "host",
    linux: true,
    run: async (ctx, input) => drainCommand(ctx, input, true),
  },
  {
    name: "undrain",
    usage: `phis-site undrain [--instance <n>]
  Puts drained instances back.`,
    flags: { instance: "string" },
    copy: "host",
    linux: true,
    run: async (ctx, input) => drainCommand(ctx, input, false),
  },
  {
    name: "static sync",
    usage: `phis-site static sync [--release <id>]...
  Adds the build files of the named releases, or of those the instances run, to the Site's static pool, and
  removes those of releases it no longer keeps.`,
    flags: { release: "list" },
    copy: "host",
    linux: true,
    async run(ctx, input) {
      const target = resolvePhisCommandSite(ctx, input);
      const host = requirePhisSiteHost(ctx, target);
      const named = input.list("release");
      let directories: string[];
      if (named.length > 0) {
        const root = phisSiteReleasesDirectory(target.root);
        directories = named.map((releaseId) => {
          if (!PHIS_SITE_RELEASE_ID_PATTERN.test(releaseId)) throw new PhisSiteRefusal(`Not a release id: ${releaseId}.`);
          const directory = path.join(root, releaseId);
          if (!existsSync(path.join(directory, "release.json"))) throw new PhisSiteRefusal(`No release ${releaseId} in ${root}.`);
          return directory;
        });
      } else {
        const running = await readSiteRunningReleaseDirectories(phisSiteLinkPaths(host));
        if (running.length === 0) {
          throw new PhisSiteRefusal(`No instance of ${target.key} on this host links a release; name one with --release <id>.`);
        }
        directories = running.map((release) => release.directory);
      }
      const result = await syncPhisSiteStaticPool(host, directories);
      if (input.json) {
        printPhisJson(ctx, { ok: true, action: "static.sync", site: target.key, ...result });
        return;
      }
      for (const entry of result.added) {
        ctx.out(`Added release ${entry.releaseId} to ${result.pool}: ${entry.files} files, ${entry.copied} new.`);
      }
      ctx.out(`  Kept ${result.kept.length} release(s) (${result.kept.join(", ") || "none"}); removed `
        + `${result.removedReleases.length} release(s) and ${result.removedFiles} file(s).`);
    },
  },
  {
    name: "static list",
    usage: `phis-site static list
  The releases in the Site's static pool.`,
    copy: "host",
    linux: true,
    async run(ctx, input) {
      const target = resolvePhisCommandSite(ctx, input);
      const host = requirePhisSiteHost(ctx, target);
      const running = new Set(await readSiteRunningReleases(phisSiteLinkPaths(host)));
      const releases = (await readSiteStaticPoolManifests(host.staticPoolPath)).map((manifest) => ({
        releaseId: manifest.releaseId,
        buildId: manifest.buildId,
        files: manifest.files.length,
        running: running.has(manifest.releaseId),
      }));
      if (input.json) {
        printPhisJson(ctx, { ok: true, action: "static.list", site: target.key, pool: host.staticPoolPath, keepReleases: host.staticPoolReleases, releases });
        return;
      }
      ctx.out(`Static pool of ${target.key}: ${host.staticPoolPath} (keeps the newest ${host.staticPoolReleases} and every running release)`);
      if (releases.length === 0) ctx.out("  empty; phis-site update or phis-site static sync fills it.");
      for (const release of releases) {
        ctx.out(`  ${release.releaseId}  ${release.files} files${release.running ? "  running" : ""}`);
      }
    },
  },
  {
    name: "actions-key rotate",
    usage: `phis-site actions-key rotate
  A new Server Actions key in config/next-server-actions-key, never printed. The next build uses it; it takes
  effect once every instance runs a release built with it.`,
    copy: "host",
    async run(ctx, input) {
      const target = resolvePhisCommandSite(ctx, input);
      assertPhisSiteExists(target);
      const file = rotatePhisSiteServerActionsKey(target.key, target.root);
      if (input.json) {
        printPhisJson(ctx, { ok: true, action: "actions-key.rotate", site: target.key, file });
        return;
      }
      ctx.out(`Wrote a new Server Actions key for ${target.key} to ${file}.`);
      ctx.out("  Running instances keep the key their release was built with. The next phis-site update builds with the");
      ctx.out("  new one; it takes effect once every instance runs a release built after this.");
    },
  },
];
