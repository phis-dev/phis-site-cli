import {
  PHIS_SITE_BUILD_RELEASES_MAX,
  PHIS_SITE_BUILD_REPORT_ROUTE,
  readPhisSiteBuildReport,
  type PhisSiteBuildRelease,
  type PhisSiteBuildReport,
  type PhisSiteBuildReportAnswer,
} from "@phis/contracts/site-host";

import type { PhisSiteContext } from "./context.mts";
import { requirePhisSiteHost, resolvePhisHostId, type PhisSiteTarget } from "./host.mts";
import { PhisSiteRefusal, PHIS_SITE_EXIT_REPORT_FAILED } from "./refusal.mts";
import { listPhisSiteReleases, readPhisInstanceLink } from "./releases.mts";
import { readSiteBuildPackages } from "./scaffold.mts";
import { openPhisSiteCore } from "./site-access.mts";
import { readInstalledPackageVersion } from "./version-line.mts";

/** The largest body Core's route takes (256 KiB). */
export const PHIS_SITE_REPORT_BYTES_MAX = 256 * 1024;

/**
 * An instance runs something a report cannot state. A report replaces what this host said before, so one
 * without it would tell Core that packages serving right now are not there: nothing is sent.
 */
export class PhisSiteReportWithheld extends PhisSiteRefusal {
  constructor(instance: string, releaseId: string | null) {
    super(
      `Nothing was reported to Core: instance ${instance} runs ${releaseId ?? "a release that cannot be read"}`
        + `${releaseId ? ", which names no packages (built before 0.18, or unreadable)" : ""}, so what it serves cannot be stated. `
        + "Core keeps what it knew. The report goes out once every instance runs a release built by this version "
        + "(phis-site release use).",
      PHIS_SITE_EXIT_REPORT_FAILED,
    );
    this.name = "PhisSiteReportWithheld";
  }
}

export function printPhisReportNotes(ctx: PhisSiteContext, notes: { skipped: readonly string[]; trimmed: readonly string[] }) {
  for (const name of notes.skipped) ctx.err(`  ${name} is not reported: built before 0.18, or unreadable.`);
  if (notes.trimmed.length > 0) {
    ctx.err(`  ${notes.trimmed.length} older release(s) that no instance runs are not reported: the report would be larger than Core takes.`);
  }
}

/**
 * What this host holds of the Site, for Core (`POST /api/v1/site/build-report`): which releases, built
 * from which packages, and which instance runs which. A report replaces what this host reported before.
 */
export async function buildPhisSiteBuildReport(
  ctx: PhisSiteContext,
  target: PhisSiteTarget,
  options: { development: boolean },
): Promise<{ report: PhisSiteBuildReport; skipped: string[]; trimmed: string[] }> {
  const hostId = resolvePhisHostId(ctx);
  if (options.development) {
    // A development server has no releases: what is installed is what it runs.
    const ui = readInstalledPackageVersion(target.root, "@phis/ui");
    if (!ui) throw new PhisSiteRefusal(`@phis/ui is not installed for ${target.root}; run the install first.`);
    const release: PhisSiteBuildRelease = {
      releaseId: "development",
      buildId: "development",
      uiVersion: ui,
      siteCliVersion: ctx.version,
      builtAt: new Date(ctx.now()).toISOString(),
      packages: await readSiteBuildPackages(target.root, target.key),
      instances: [],
    };
    return { report: readPhisSiteBuildReport({ hostId, development: true, releases: [release] }), skipped: [], trimmed: [] };
  }

  const host = requirePhisSiteHost(ctx, target);
  const { releases, unreadable } = listPhisSiteReleases(target.root);
  const stated = new Set(releases.filter((release) => release.siteCliVersion && release.packages).map((release) => release.releaseId));
  const runs = new Map<string, string[]>();
  for (const instance of host.instances) {
    const { target: linked, releaseId } = readPhisInstanceLink(instance.linkPath);
    if (linked !== null && (!releaseId || !stated.has(releaseId))) throw new PhisSiteReportWithheld(instance.id, releaseId);
    if (releaseId) runs.set(releaseId, [...(runs.get(releaseId) ?? []), instance.id]);
  }
  const skipped = [...unreadable];
  const described: PhisSiteBuildRelease[] = [];
  // What runs comes first, so the report's limit never drops it.
  const ordered = [...releases].sort((left, right) => Number(runs.has(right.releaseId)) - Number(runs.has(left.releaseId)));
  for (const release of ordered) {
    if (!release.siteCliVersion || !release.packages) {
      skipped.push(release.releaseId);
      continue;
    }
    if (described.length >= PHIS_SITE_BUILD_RELEASES_MAX) continue;
    described.push({
      releaseId: release.releaseId,
      buildId: release.buildId,
      uiVersion: release.uiVersion,
      siteCliVersion: release.siteCliVersion,
      builtAt: release.builtAt,
      packages: release.packages,
      instances: runs.get(release.releaseId) ?? [],
    });
  }
  // What runs is in front and stays; of the rest the oldest go first.
  const trimmed: string[] = [];
  const running = described.filter((release) => release.instances.length > 0).length;
  const bytes = () => Buffer.byteLength(JSON.stringify({ hostId, development: false, releases: described }));
  while (described.length > running && bytes() > PHIS_SITE_REPORT_BYTES_MAX) trimmed.push(described.pop()!.releaseId);
  return { report: readPhisSiteBuildReport({ hostId, development: false, releases: described }), skipped, trimmed };
}

export async function sendPhisSiteBuildReport(ctx: PhisSiteContext, target: PhisSiteTarget, options: { development: boolean }) {
  const { report, skipped, trimmed } = await buildPhisSiteBuildReport(ctx, target, options);
  const { client } = await openPhisSiteCore(ctx, target);
  const { body } = await client.request<PhisSiteBuildReportAnswer>(PHIS_SITE_BUILD_REPORT_ROUTE, { method: "POST", json: report });
  return { report, skipped, trimmed, answer: body };
}

/**
 * A report after something that already happened: where it fails, what happened holds, so the failure is
 * returned (exit code 3) rather than thrown.
 */
export async function reportPhisSiteAfterChange(ctx: PhisSiteContext, target: PhisSiteTarget): Promise<
  { ok: true; releases: number; skipped: string[]; trimmed: string[] } | { ok: false; error: string; exitCode: number }
> {
  try {
    const { report, skipped, trimmed } = await sendPhisSiteBuildReport(ctx, target, { development: false });
    return { ok: true, releases: report.releases.length, skipped, trimmed };
  } catch (error) {
    // Sending it again changes nothing, so its message is the whole answer.
    if (error instanceof PhisSiteReportWithheld) return { ok: false, exitCode: error.exitCode, error: error.message };
    return {
      ok: false,
      exitCode: PHIS_SITE_EXIT_REPORT_FAILED,
      error: `Core was not told what this host holds: ${(error as Error).message} `
        + `The change on this host holds. Send the report again with phis-site report --site ${target.key}.`,
    };
  }
}
