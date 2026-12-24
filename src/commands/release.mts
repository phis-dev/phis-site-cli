import { mkdirSync, readdirSync } from "node:fs";
import path from "node:path";

import type { PhisSiteHostFile } from "@phis/contracts/site-host";

import { phisSiteBuildHoldFile } from "../build.mts";
import { tryPhisLock } from "../build-lock.mts";
import type { PhisSiteCommand, PhisSiteInput } from "../command.mts";
import type { PhisSiteContext } from "../context.mts";
import { assertPhisSiteExists, requirePhisSiteHost, resolvePhisCommandSite, type PhisSiteTarget } from "../host.mts";
import { syncPhisSiteStaticPool } from "../instances.mts";
import { PhisSiteRefusal } from "../refusal.mts";
import {
  listPhisSiteReleases,
  PHIS_DRAIN_WAIT_SECONDS,
  prunePhisSiteReleases,
  readPhisInstanceLink,
  readPhisSiteRelease,
  readPhisSiteReleaseHistory,
  removePhisSiteStagingLeftovers,
  restartPhisSiteInstance,
  switchPhisSiteInstance,
  withPhisInterrupt,
  withPhisSiteSwitchLock,
  writePhisSiteReleaseSnapshot,
  type PhisSiteRelease,
  type PhisSiteReleaseHistory,
} from "../releases.mts";
import { printPhisReportNotes, reportPhisSiteAfterChange, sendPhisSiteBuildReport } from "../report.mts";
import { selectPhisSiteInstances } from "../site-access.mts";
import { readSiteStaticPoolManifests } from "../site-static-pool.mts";
import { printPhisJson, readWholeNumberFlag } from "./shared.mts";

const SWITCH_FLAGS = { instance: "string", "drain-wait": "string" } as const;

function readDrainWait(input: PhisSiteInput) {
  return readWholeNumberFlag(input, "drain-wait", { min: 0, max: 3600 }) ?? PHIS_DRAIN_WAIT_SECONDS;
}

/** The Site of a release command, with its host file: without one there are no instances to switch. */
function resolveSwitchSite(ctx: PhisSiteContext, input: PhisSiteInput) {
  const target = resolvePhisCommandSite(ctx, input);
  assertPhisSiteExists(target);
  return { target, host: requirePhisSiteHost(ctx, target) };
}

type SwitchPlan = { instance: PhisSiteHostFile["instances"][number]; release: PhisSiteRelease }[];

/** Links an instance left behind when the host file stopped naming it: said, and left to the operator. */
function namePhisLeftoverLinks(ctx: PhisSiteContext, target: PhisSiteTarget, host: PhisSiteHostFile) {
  const known = new Set(host.instances.map((instance) => path.resolve(instance.linkPath)));
  for (const entry of readdirSync(target.root, { withFileTypes: true })) {
    const full = path.resolve(target.root, entry.name);
    if (entry.isSymbolicLink() && /^current(@\d+)?$/u.test(entry.name) && !known.has(full)) {
      ctx.err(`${full} is the link of no instance in the host file; it is left alone.`);
    }
  }
}

/**
 * Instance after instance: the first that does not become ready goes back and ends it, so the rest keep
 * running what they ran. Core is told at the end, also after a refusal, since earlier instances did switch.
 * `plan` is made under the Site's lock, from the links as they are then.
 */
export async function runPhisReleaseSwitch(ctx: PhisSiteContext, input: {
  target: PhisSiteTarget;
  host: PhisSiteHostFile;
  plan: (history: PhisSiteReleaseHistory) => SwitchPlan;
  drainWaitSeconds: number;
  json: boolean;
}) {
  const { target, host, json } = input;
  return withPhisSiteSwitchLock(target.key, target.root, async () => {
    // Read before anything is touched: a history that cannot be read stops the run here, not halfway.
    const plan = input.plan(readPhisSiteReleaseHistory(target.root));
    const switched: { instance: string; releaseId: string }[] = [];
    if (plan.length === 0) return { switched, report: null };
    // The web server sends the build files from the pool: they are there before an instance serves them.
    await syncPhisSiteStaticPool(host, [...new Set(plan.map((entry) => entry.release.directory))], ctx.err);
    namePhisLeftoverLinks(ctx, target, host);
    try {
      await withPhisInterrupt(ctx, async (interrupt) => {
        writePhisSiteReleaseSnapshot(target.root, host);
        for (const { instance, release } of plan) {
          if (interrupt.aborted) {
            throw new PhisSiteRefusal(`Interrupted by ${String(interrupt.reason)}; instance ${instance.id} was not touched.`);
          }
          await switchPhisSiteInstance(ctx, { host, instance, release, drainWaitSeconds: input.drainWaitSeconds, interrupt });
          switched.push({ instance: instance.id, releaseId: release.releaseId });
          if (!json) ctx.out(`Instance ${instance.id} runs ${release.releaseId}.`);
        }
      });
    } catch (error) {
      if (switched.length > 0) {
        const report = await reportPhisSiteAfterChange(ctx, target);
        if (!report.ok) ctx.err(report.error);
      }
      throw error;
    }
    const report = await reportPhisSiteAfterChange(ctx, target);
    if (report.ok && !json) printPhisReportNotes(ctx, report);
    return { switched, report };
  });
}

function finishSwitch(ctx: PhisSiteContext, input: PhisSiteInput, action: string, target: PhisSiteTarget, outcome: Awaited<ReturnType<typeof runPhisReleaseSwitch>>) {
  const { report } = outcome;
  if (input.json) printPhisJson(ctx, { ok: report?.ok ?? true, action, site: target.key, ...outcome });
  if (report && !report.ok) {
    ctx.err(report.error);
    return report.exitCode;
  }
  return 0;
}

export const PHIS_SITE_RELEASE_COMMANDS: readonly PhisSiteCommand[] = [
  {
    name: "release list",
    usage: `phis-site release list
  The releases on this host, newest first, with the instances that run each and whether the static pool has it.`,
    linux: true,
    copy: "host",
    async run(ctx, input) {
      const target = resolvePhisCommandSite(ctx, input);
      assertPhisSiteExists(target);
      const { releases, unreadable } = listPhisSiteReleases(target.root);
      const links = target.host?.instances.map((instance) => ({ id: instance.id, ...readPhisInstanceLink(instance.linkPath) })) ?? [];
      const pooled = new Set(target.host
        ? (await readSiteStaticPoolManifests(target.host.staticPoolPath)).map((manifest) => manifest.releaseId)
        : []);
      const rows = releases.map((release) => ({
        releaseId: release.releaseId,
        uiVersion: release.uiVersion,
        siteCliVersion: release.siteCliVersion,
        builtAt: release.builtAt,
        instances: links.filter((link) => link.releaseId === release.releaseId).map((link) => link.id),
        pooled: pooled.has(release.releaseId),
      }));
      if (input.json) {
        printPhisJson(ctx, { ok: true, action: "release.list", site: target.key, releases: rows, unreadable });
        return;
      }
      if (rows.length === 0) ctx.out(`${target.key} has no release on this host; phis-site update builds one.`);
      for (const row of rows) {
        ctx.out(`  ${row.releaseId}  @phis/ui ${row.uiVersion}`
          + `${row.instances.length > 0 ? `  runs on ${row.instances.join(", ")}` : ""}`
          + `${target.host && !row.pooled ? "  not in the static pool" : ""}`);
      }
      for (const name of unreadable) ctx.err(`  ${name}: no readable release.json`);
    },
  },
  {
    name: "release use",
    usage: `phis-site release use <release id> [--instance <n>] [--drain-wait <seconds>]
  Switches the instances to a release, one after another: the link, a restart of its unit, and a wait of up to
  120 s until it is ready on the release. One that is not goes back and ends the command. With several
  instances each is drained first and given --drain-wait seconds (10). Exit code 3: switched, but Core was
  not told.`,
    flags: SWITCH_FLAGS,
    maxArguments: 1,
    linux: true,
    copy: "host",
    async run(ctx, input) {
      const releaseId = input.args[0];
      if (!releaseId) throw new PhisSiteRefusal("Name the release: phis-site release use <release id>.");
      const { target, host } = resolveSwitchSite(ctx, input);
      const release = readPhisSiteRelease(target.root, releaseId);
      const instances = selectPhisSiteInstances(ctx, target, input.flag("instance"));
      const plan = () => instances.map((instance) => ({ instance, release }));
      const outcome = await runPhisReleaseSwitch(ctx, {
        target, host, plan, drainWaitSeconds: readDrainWait(input), json: input.json,
      });
      return finishSwitch(ctx, input, "release.use", target, outcome);
    },
  },
  {
    name: "release rollback",
    usage: `phis-site release rollback [--instance <n>] [--drain-wait <seconds>]
  Puts every instance back to what it ran before the last release use or rollback, as release use does;
  a second rollback returns to the release just left.`,
    flags: SWITCH_FLAGS,
    linux: true,
    copy: "host",
    async run(ctx, input) {
      const { target, host } = resolveSwitchSite(ctx, input);
      const instances = selectPhisSiteInstances(ctx, target, input.flag("instance"));
      const note = input.json ? () => undefined : ctx.out;
      // Every instance's way back is checked before any is touched.
      const plan = (history: PhisSiteReleaseHistory) => {
        if (Object.keys(history.instances).length === 0) {
          throw new PhisSiteRefusal(`${target.key} has no release switch on record to go back from.`);
        }
        return instances.flatMap((instance) => {
          const previous = history.instances[instance.id];
          if (!previous) {
            note(`Instance ${instance.id} ran no release before the last switch: left as it is.`);
            return [];
          }
          if (readPhisInstanceLink(instance.linkPath).releaseId === previous) {
            note(`Instance ${instance.id} already runs ${previous}: nothing to switch.`);
            return [];
          }
          const release = readPhisSiteRelease(target.root, previous);
          note(`Instance ${instance.id} goes back to ${release.releaseId}.`);
          return [{ instance, release }];
        });
      };
      const outcome = await runPhisReleaseSwitch(ctx, {
        target, host, plan, drainWaitSeconds: readDrainWait(input), json: input.json,
      });
      return finishSwitch(ctx, input, "release.rollback", target, outcome);
    },
  },
  {
    name: "release prune",
    usage: `phis-site release prune --keep <n>
  Removes the releases on this host that are not among the newest n, run on no instance, are not what
  rollback leads to and are not in the static pool, and staging directories that cut-short builds left.`,
    flags: { keep: "string" },
    linux: true,
    copy: "host",
    async run(ctx, input) {
      const keep = readWholeNumberFlag(input, "keep", { min: 1, max: 1000 });
      if (keep === undefined) throw new PhisSiteRefusal("Missing --keep.");
      const { target, host } = resolveSwitchSite(ctx, input);
      const result = await withPhisSiteSwitchLock(target.key, target.root, async () => {
        const running = new Set(host.instances.flatMap((instance) => {
          const link = readPhisInstanceLink(instance.linkPath);
          // A link that leads to nothing readable could be to any release: nothing is removed then.
          if (link.target !== null && !link.releaseId) {
            throw new PhisSiteRefusal(`${instance.linkPath} leads to no readable release (${link.target}); put it right first.`);
          }
          return link.releaseId ? [link.releaseId] : [];
        }));
        const previous = new Set(Object.values(readPhisSiteReleaseHistory(target.root).instances));
        const pooled = new Set((await readSiteStaticPoolManifests(host.staticPoolPath)).map((manifest) => manifest.releaseId));
        const releases = prunePhisSiteReleases({ siteRoot: target.root, keep, running, pooled, previous });
        const hold = phisSiteBuildHoldFile(target.root);
        mkdirSync(path.dirname(hold), { recursive: true, mode: 0o750 });
        const held = await tryPhisLock(hold);
        let staging: string[] = [];
        if (held !== "busy") {
          try {
            staging = removePhisSiteStagingLeftovers(target.root, ctx.now());
          } finally {
            await held.release();
          }
        }
        return { ...releases, staging };
      });
      if (input.json) {
        printPhisJson(ctx, { ok: true, action: "release.prune", site: target.key, ...result });
        return;
      }
      ctx.out(`Removed ${result.removed.length} release(s), kept ${result.kept.length}.`);
      if (result.staging.length > 0) ctx.out(`Removed ${result.staging.length} leftover(s) of builds that were cut short.`);
      for (const name of result.unreadable) ctx.err(`  ${name}: no readable release.json, left alone.`);
    },
  },
  {
    name: "restart",
    usage: `phis-site restart [--instance <n>] [--drain-wait <seconds>]
  Restarts the Site's units, one after another, each drained first where there are several, and waits until
  it is ready again.`,
    flags: SWITCH_FLAGS,
    linux: true,
    copy: "host",
    async run(ctx, input) {
      const target = resolvePhisCommandSite(ctx, input);
      const host = requirePhisSiteHost(ctx, target);
      assertPhisSiteExists(target);
      const instances = selectPhisSiteInstances(ctx, target, input.flag("instance"));
      const drainWaitSeconds = readDrainWait(input);
      await withPhisSiteSwitchLock(target.key, target.root, () => withPhisInterrupt(ctx, async (interrupt) => {
        for (const instance of instances) {
          if (interrupt.aborted) {
            throw new PhisSiteRefusal(`Interrupted by ${String(interrupt.reason)}; instance ${instance.id} was not touched.`);
          }
          await restartPhisSiteInstance(ctx, { host, instance, drainWaitSeconds, interrupt });
          if (!input.json) ctx.out(`Instance ${instance.id} is restarted and ready.`);
        }
      }));
      if (input.json) printPhisJson(ctx, { ok: true, action: "restart", site: target.key, instances: instances.map((entry) => entry.id) });
    },
  },
  {
    name: "report",
    usage: `phis-site report [--development]
  Tells Core what this host holds: its releases, their Module packages and which instance runs which.
  --development reports the installed packages of a development server, which has no releases.`,
    flags: { development: "boolean" },
    copy: "host",
    async run(ctx, input) {
      const target = resolvePhisCommandSite(ctx, input);
      assertPhisSiteExists(target);
      const { report, skipped, trimmed, answer } = await sendPhisSiteBuildReport(ctx, target, { development: input.switch("development") });
      if (input.json) {
        printPhisJson(ctx, { ok: true, action: "report", site: target.key, report, skipped, trimmed, recordedAt: answer.recordedAt });
        return;
      }
      ctx.out(`Reported ${report.releases.length} release(s) of ${target.key} as host ${report.hostId}.`);
      printPhisReportNotes(ctx, { skipped, trimmed });
    },
  },
];
