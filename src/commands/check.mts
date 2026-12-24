import type { PhisSiteCommand, PhisSiteInput } from "../command.mts";
import type { PhisSiteContext } from "../context.mts";
import { assertPhisSiteExists, resolvePhisCommandSite, type PhisSiteTarget } from "../host.mts";
import { createPhisSiteClient } from "../http.mts";
import { findPhisSiteStaticPoolGaps } from "../instances.mts";
import { readPhisSiteKeyFile } from "../keys.mts";
import { checkModuleMedia } from "../module-media.mts";
import { readSiteModuleList } from "../modules.mts";
import { PhisSiteRefusal } from "../refusal.mts";
import { lazyPhisSiteCore, openPhisSiteCore } from "../site-access.mts";
import { readInstalledPackageVersion } from "../version-line.mts";
import { printPhisJson } from "./shared.mts";

type Diagnostics = {
  ok?: boolean;
  offeredCapabilities?: string[];
  unavailable?: { area: string; moduleId: string; diagnosticCode: string; missingCapabilities: string[] }[];
};

/** What the running Site lacks of its server: asked of the Site, which alone knows what it requires. */
async function askModuleDiagnostics(ctx: PhisSiteContext, target: PhisSiteTarget, url: string | undefined) {
  const port = target.host?.instances[0]?.port;
  if (!url && port === undefined) throw new PhisSiteRefusal("No instance to ask: there is no host file; pass --url.");
  const client = createPhisSiteClient({
    port: port ?? 0,
    origin: url,
    siteToken: readPhisSiteKeyFile(target.root),
    version: ctx.version,
    fetch: ctx.fetch,
  });
  const answer = await client.request<Diagnostics | null>("/module-diagnostics", { accept: [409] });
  if (!answer.body) throw new PhisSiteRefusal(`The Site answered ${answer.status} without a report.`);
  return answer.body;
}

/** The request carries the Site's key: over plain http it would cross the network readable. */
function assertSafeSiteUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PhisSiteRefusal(`--url is not a URL: ${value}`);
  }
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || /^127(\.\d{1,3}){3}$/u.test(url.hostname);
  if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) return;
  throw new PhisSiteRefusal(`--url takes an https address, or http on this host only: the Site's key is sent to it (${value}).`);
}

async function attempt<T>(work: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (!(error instanceof PhisSiteRefusal)) throw error;
    return { ok: false, error: error.message };
  }
}

async function runCheck(ctx: PhisSiteContext, input: PhisSiteInput) {
  const target = resolvePhisCommandSite(ctx, input);
  assertPhisSiteExists(target);
  const url = input.flag("url");
  if (url) assertSafeSiteUrl(url);
  const packageNames = readSiteModuleList(target.root, target.key).map((entry) => entry.packageName);
  const core = await attempt(async () => (await openPhisSiteCore(ctx, target)).state.coreVersion);
  const versions = {
    siteCli: readInstalledPackageVersion(target.root, "@phis/site-cli"),
    ui: readInstalledPackageVersion(target.root, "@phis/ui"),
    core: core.ok ? core.value : null,
  };
  const modules = await attempt(() => askModuleDiagnostics(ctx, target, url));
  const pool = target.host ? await attempt(() => findPhisSiteStaticPoolGaps(target.host!)) : null;
  if (core.ok) {
    await checkModuleMedia({
      siteKey: target.key,
      siteRoot: target.root,
      packageNames,
      core: lazyPhisSiteCore(ctx, target),
    }, ctx.err);
  }
  const ok = core.ok && modules.ok && modules.value.ok === true
    && (pool === null || (pool.ok && pool.value.missing.length === 0));

  if (input.json) {
    printPhisJson(ctx, { ok, site: target.key, versions, core, modules, staticPool: pool });
    return ok ? 0 : 1;
  }
  ctx.out(`${target.key}: @phis/site-cli ${versions.siteCli ?? "not installed"}, @phis/ui ${versions.ui ?? "not installed"}, `
    + `Core ${versions.core ?? "not asked"}.`);
  if (!core.ok) ctx.out(`Core: ${core.error}`);
  if (!modules.ok) {
    ctx.out(`Modules: ${modules.error}`);
  } else if (modules.value.ok) {
    ctx.out(`Modules: every Module has its server capabilities (${modules.value.offeredCapabilities?.length ?? 0} offered).`);
  } else {
    ctx.out(`Modules: ${modules.value.unavailable?.length ?? 0} deactivated.`);
    for (const entry of modules.value.unavailable ?? []) {
      ctx.out(`  ${entry.area}/${entry.moduleId}  ${entry.diagnosticCode}  missing: ${entry.missingCapabilities.join(", ") || "-"}`);
    }
    ctx.out(`  Offered: ${(modules.value.offeredCapabilities ?? []).join(", ") || "none"}`);
  }
  if (pool && !pool.ok) ctx.out(`Static pool: ${pool.error}`);
  if (pool?.ok && pool.value.missing.length > 0) {
    ctx.out(`Static pool ${pool.value.pool} lacks running release(s) ${pool.value.missing.join(", ")}: run phis-site static sync.`);
  }
  return ok ? 0 : 1;
}

export const PHIS_SITE_CHECK_COMMANDS: readonly PhisSiteCommand[] = [
  {
    name: "check",
    usage: `phis-site check [--url <base url>]
  --url takes https, or http on this host only: the Site's key is sent to it.
  The Site's versions and its connection to Core, the Modules the running Site had to deactivate, the Module
  pictures it lacks and the releases its static pool lacks. Exit code 1 where something is wrong.`,
    flags: { url: "string" },
    copy: "site",
    run: runCheck,
  },
];
