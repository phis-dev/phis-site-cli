import { existsSync } from "node:fs";
import path from "node:path";

import { PHIS_SITE_MODULE_USAGE_ROUTE, readPhisSiteModulesFile, type PhisSiteModuleUsage } from "@phis/contracts/site-host";
import { PHIS_SITE_PACKAGE_PRODUCT_SUPPLIER } from "@phis/contracts/products";

import type { PhisSiteCommand, PhisSiteInput } from "../command.mts";
import type { PhisSiteContext } from "../context.mts";
import { assertPhisSiteExists, resolvePhisCommandSite, type PhisSiteTarget } from "../host.mts";
import { PhisHttpError, PhisUnreachableError } from "../http.mts";
import {
  bindModuleMedia,
  describeModuleMediaOutcome,
  listModuleMedia,
  syncModuleMedia,
  syncModuleMediaWithWarnings,
} from "../module-media.mts";
import { inspectSiteModulePackage, type PhiSiteModulePackageReport } from "../module-package.mts";
import {
  describeModuleProductOutcome,
  listModuleProducts,
  readModuleProductPackages,
  syncModuleProducts,
  type ModuleProductListRow,
} from "../module-products.mts";
import {
  addSiteModuleDependency,
  buildSiteModuleProjection,
  readSiteModuleList,
  removeSiteModuleDependency,
  writeSiteModuleList,
  writeSiteModuleProjection,
  type PhiSiteModuleEntry,
} from "../modules.mts";
import { PhisSiteRefusal } from "../refusal.mts";
import { lazyPhisSiteCore, openPhisSiteCore } from "../site-access.mts";
import { printPhisJson } from "./shared.mts";

/** The Site of a `module` command, which reads or writes its files: a directory that is none is refused. */
function resolveModuleSite(ctx: PhisSiteContext, input: PhisSiteInput) {
  const target = resolvePhisCommandSite(ctx, input);
  assertPhisSiteExists(target);
  const modules = readSiteModuleList(target.root, target.key);
  return { target, modules, packageNames: modules.map((entry) => entry.packageName) };
}

/** What the media and product steps take: the Site, its packages and Core, opened only when needed. */
function packageStep(ctx: PhisSiteContext, target: PhisSiteTarget, packageNames: readonly string[]) {
  return { siteKey: target.key, siteRoot: target.root, packageNames, core: lazyPhisSiteCore(ctx, target) };
}

/** Installed packages the projection could place in no Area: the Site refuses to build on them. */
function reportUnplacedPackages(ctx: PhisSiteContext, siteKey: string, packageNames: readonly string[]) {
  for (const packageName of packageNames) {
    ctx.out(`  ${packageName} declares no Module in package.json#phis, so no Area holds it. Install it, or `
      + `fix its declaration, then run phis-site module sync --site ${siteKey}.`);
  }
}

function reportPackages(ctx: PhisSiteContext, siteKey: string, reports: readonly PhiSiteModulePackageReport[]) {
  if (reports.length === 0) {
    ctx.out(`${siteKey}: no Site Modules installed.`);
    return;
  }
  for (const report of reports) {
    if (report.root === null) {
      ctx.out(`  ${report.packageName}  not installed yet -- run this again after installing.`);
      continue;
    }
    ctx.out(`  ${report.packageName}  ${report.issues.length === 0 ? "ok" : `${report.issues.length} issue(s)`}`);
    for (const issue of report.issues) ctx.out(`    ${issue.code}  ${issue.message}`);
  }
}

function reportUsage(ctx: PhisSiteContext, usage: PhisSiteModuleUsage) {
  for (const area of usage.areas) {
    for (const entry of area.entries) {
      const where = entry.kind === "area" ? "Area shell" : entry.path ?? `${entry.ownerModuleId ?? "?"}:${entry.presetKey ?? "?"}`;
      ctx.out(`  ${area.area}  ${where}  ${entry.blocks}`);
    }
  }
}

function describeProductRow(row: ModuleProductListRow) {
  return `${row.state.padEnd(18)} ${row.packageName} ${row.key}  ${PHIS_SITE_PACKAGE_PRODUCT_SUPPLIER.addonId}:${row.productKey}`
    + `${row.why ? ` -- ${row.why}` : ""}`;
}

async function moduleList(ctx: PhisSiteContext, input: PhisSiteInput) {
  const { target, modules } = resolveModuleSite(ctx, input);
  if (input.json) {
    printPhisJson(ctx, { site: target.key, modules });
    return;
  }
  ctx.out(`${target.key}: ${modules.length === 0 ? "none" : ""}`);
  for (const entry of modules) {
    ctx.out(`  ${entry.packageName}  origin=${entry.origin}${entry.spec ? `  spec=${entry.spec}` : ""}`);
  }
}

async function moduleSync(ctx: PhisSiteContext, input: PhisSiteInput) {
  const { target, modules } = resolveModuleSite(ctx, input);
  const result = writeSiteModuleProjection(target.root, modules);
  if (input.json) {
    printPhisJson(ctx, { site: target.key, root: target.root, ...result });
    return;
  }
  ctx.out(`Wrote the projection for ${target.key} (${result.moduleCount} Module(s), `
    + `${result.fontPackages.length} with typefaces); rebuild the Site.`);
  reportUnplacedPackages(ctx, target.key, result.unplacedPackages);
}

async function moduleAdd(ctx: PhisSiteContext, input: PhisSiteInput) {
  const { target, modules } = resolveModuleSite(ctx, input);
  const packageName = input.requireFlag("package");
  const spec = input.flag("spec");
  if (modules.some((entry) => entry.packageName === packageName)) {
    throw new PhisSiteRefusal(`${packageName} is already installed for site ${target.key}.`);
  }
  // A spec means the package is written into the Site's dependencies; without one it has to be resolvable
  // already. Nothing is fetched here either way.
  const entry: PhiSiteModuleEntry = { packageName, origin: spec ? "resolved" : "local", ...(spec ? { spec } : {}) };
  const next = [...modules, entry];
  // Everything that could refuse the new list is asked before the first write: a name the list cannot hold
  // would otherwise stop every later command until the file is edited by hand.
  try {
    readPhisSiteModulesFile({ formatVersion: 1, modules: next });
    buildSiteModuleProjection(next, [], new Map());
  } catch (error) {
    throw new PhisSiteRefusal(`${packageName}${spec ? ` (--spec ${spec})` : ""} cannot be added: ${(error as Error).message}`);
  }
  if (spec) addSiteModuleDependency(target.root, packageName, spec);
  writeSiteModuleList(target.root, next);
  const result = writeSiteModuleProjection(target.root, next);
  const report = inspectSiteModulePackage(target.root, packageName);
  if (report.root !== null) {
    await syncModuleMediaWithWarnings(packageStep(ctx, target, [packageName]), ctx.err);
  }
  if (input.json) {
    printPhisJson(ctx, { site: target.key, root: target.root, added: entry, report, ...result });
  } else {
    ctx.out(`Installed ${packageName} for ${target.key}. Install dependencies and rebuild the Site; then activate the Module for an Area in the Builder.`);
    if (report.root === null) {
      // Which Areas the package serves and whether it ships typefaces is read from the package, which is
      // not there yet. Projected without either, the Site refuses to build; the remedy belongs here.
      ctx.out(`  Then run phis-site module sync --site ${target.key}, so the package's Areas and a ./fonts `
        + "boundary reach the projection.");
    } else {
      reportUnplacedPackages(ctx, target.key, result.unplacedPackages);
    }
    reportPackages(ctx, target.key, [report]);
  }
  return report.issues.length > 0 ? 1 : 0;
}

/** Where the package's blocks stand, or why that could not be asked. */
async function askUsage(ctx: PhisSiteContext, target: PhisSiteTarget, packageName: string, force: boolean) {
  try {
    const { client } = await openPhisSiteCore(ctx, target);
    const route = `${PHIS_SITE_MODULE_USAGE_ROUTE}?package=${encodeURIComponent(packageName)}`;
    return (await client.request<PhisSiteModuleUsage>(route)).body;
  } catch (error) {
    if (!force) {
      throw new PhisSiteRefusal(
        `Core could not be asked where ${packageName} is used: ${(error as Error).message} Pass --force to remove it anyway.`,
      );
    }
    ctx.err(`Warning: Core could not be asked where ${packageName} is used: ${(error as Error).message}`);
    return null;
  }
}

async function moduleDel(ctx: PhisSiteContext, input: PhisSiteInput) {
  const { target, modules } = resolveModuleSite(ctx, input);
  const packageName = input.requireFlag("package");
  if (!modules.some((entry) => entry.packageName === packageName)) {
    throw new PhisSiteRefusal(`${packageName} is not installed for site ${target.key}.`);
  }
  // The same question the Builder asks before switching a Module off, and the harsher half of it: a package
  // taken out of the build cannot be switched back on until it is put back.
  const force = input.switch("force");
  const usage = await askUsage(ctx, target, packageName, force);
  if (usage && usage.blocks > 0 && !force) {
    if (input.json) {
      printPhisJson(ctx, {
        site: target.key, package: packageName, removed: null, blocks: usage.blocks, usage: usage.areas,
        error: "Module blocks are in use on published pages.",
      });
      return 1;
    }
    ctx.out(`${packageName} draws ${usage.blocks} block(s) on published pages of ${target.key}:`);
    reportUsage(ctx, usage);
    throw new PhisSiteRefusal(
      "Removing the package stops all of them being drawn. Switch the Module off in the Builder first, "
        + "or pass --force to carry it out.",
    );
  }
  const next = modules.filter((entry) => entry.packageName !== packageName);
  const removedDependency = removeSiteModuleDependency(target.root, packageName);
  writeSiteModuleList(target.root, next);
  const result = writeSiteModuleProjection(target.root, next);
  if (input.json) {
    printPhisJson(ctx, {
      site: target.key, root: target.root, removed: packageName, removedDependency,
      blocks: usage?.blocks ?? null, usage: usage?.areas ?? null, ...result,
    });
    return 0;
  }
  ctx.out(`Removed ${packageName} from ${target.key}; rebuild the Site.`);
  if (usage && usage.blocks > 0) {
    ctx.out(`  ${usage.blocks} block(s) stop being drawn:`);
    reportUsage(ctx, usage);
  }
  return 0;
}

async function moduleCheck(ctx: PhisSiteContext, input: PhisSiteInput) {
  const { target, modules } = resolveModuleSite(ctx, input);
  const only = input.flag("package");
  const targets = only ? modules.filter((entry) => entry.packageName === only) : modules;
  if (only && targets.length === 0) throw new PhisSiteRefusal(`${only} is not installed for site ${target.key}.`);
  const reports = targets.map((entry) => inspectSiteModulePackage(target.root, entry.packageName));
  const packageNames = targets.map((entry) => entry.packageName);
  const proposing = readModuleProductPackages(target.root, packageNames).some((entry) => entry.proposals.length > 0);
  let products: ModuleProductListRow[] = [];
  // Core is asked only where a package proposes something and the Site knows Core's address.
  if (proposing && existsSync(path.join(target.root, "config", "site-runtime.json"))) {
    try {
      products = (await listModuleProducts(packageStep(ctx, target, packageNames))).rows;
    } catch (error) {
      if (!(error instanceof PhisUnreachableError || error instanceof PhisHttpError)) throw error;
      ctx.err(`Warning: The proposed products could not be checked: ${error.message}`);
    }
  }
  if (input.json) {
    printPhisJson(ctx, { site: target.key, root: target.root, reports, products });
  } else {
    reportPackages(ctx, target.key, reports);
    if (products.length > 0) {
      ctx.out("  proposed products:");
      for (const row of products) ctx.out(`    ${describeProductRow(row)}`);
    }
  }
  return reports.some((report) => report.issues.length > 0) ? 1 : 0;
}

async function mediaSync(ctx: PhisSiteContext, input: PhisSiteInput) {
  const { target, packageNames } = resolveModuleSite(ctx, input);
  const report = await syncModuleMedia(packageStep(ctx, target, packageNames));
  if (input.json) {
    printPhisJson(ctx, { ok: report.refused.length === 0, action: "module.media.sync", ...report });
  } else if (report.declared === 0) {
    ctx.out(`No installed package of ${target.key} declares media.`);
  } else {
    for (const item of report.items) ctx.out(`  ${describeModuleMediaOutcome(item)}`);
  }
  if (report.refused.length > 0) throw new PhisSiteRefusal(`${report.refused.length} Module media item(s) were refused by Core.`);
}

async function mediaList(ctx: PhisSiteContext, input: PhisSiteInput) {
  const { target, packageNames } = resolveModuleSite(ctx, input);
  const { rows, issues } = await listModuleMedia(packageStep(ctx, target, packageNames));
  if (input.json) {
    printPhisJson(ctx, { ok: issues.length === 0, action: "module.media.list", site: target.key, rows, issues });
  } else {
    if (rows.length === 0) ctx.out(`No Module media declared or stored for ${target.key}.`);
    for (const row of rows) ctx.out(`  ${row.kind.padEnd(6)} ${row.packageName} ${row.key}  ${row.id ?? "-"}  ${row.state}`);
    for (const issue of issues) ctx.err(`  invalid: ${issue}`);
  }
  return issues.length > 0 ? 1 : 0;
}

function readId(value: string, name: string) {
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
    throw new PhisSiteRefusal(`--${name} must be an id.`);
  }
  return Number(value);
}

async function mediaBind(ctx: PhisSiteContext, input: PhisSiteInput) {
  const { target, packageNames } = resolveModuleSite(ctx, input);
  const packageName = input.requireFlag("package");
  const key = input.requireFlag("key");
  const asset = input.flag("asset");
  const folder = input.flag("folder");
  const reset = input.switch("reset");
  if ([asset, folder, reset ? "reset" : undefined].filter((value) => value !== undefined).length !== 1) {
    throw new PhisSiteRefusal("Give exactly one of --asset <id>, --folder <id> or --reset.");
  }
  const result = await bindModuleMedia({
    ...packageStep(ctx, target, packageNames),
    request: asset !== undefined
      ? { packageName, key, asset: readId(asset, "asset") }
      : folder !== undefined
        ? { packageName, key, folder: readId(folder, "folder") }
        : { packageName, key, reset: true },
  });
  if (input.json) {
    printPhisJson(ctx, { ...result, action: "module.media.bind", site: target.key, packageName, key });
  } else if (result.ok) {
    ctx.out(`${result.action === "bound" ? "Bound" : "Reset"} ${result.kind} ${key} of ${packageName} for ${target.key}.`);
  }
  if (!result.ok) throw new PhisSiteRefusal(result.detail);
}

async function productsSync(ctx: PhisSiteContext, input: PhisSiteInput) {
  const { target, packageNames } = resolveModuleSite(ctx, input);
  const report = await syncModuleProducts(packageStep(ctx, target, packageNames));
  if (input.json) {
    printPhisJson(ctx, { ok: report.refused.length === 0, action: "module.products.sync", ...report });
  } else if (report.proposed === 0) {
    ctx.out(`No installed package of ${target.key} proposes products.`);
  } else {
    for (const item of report.items) ctx.out(`  ${describeModuleProductOutcome(item)}`);
  }
  if (report.refused.length > 0) {
    throw new PhisSiteRefusal(`${PHIS_SITE_PACKAGE_PRODUCT_SUPPLIER.addonId} refused ${report.refused.length} proposed product(s).`);
  }
}

async function productsList(ctx: PhisSiteContext, input: PhisSiteInput) {
  const { target, packageNames } = resolveModuleSite(ctx, input);
  const { rows, issues } = await listModuleProducts(packageStep(ctx, target, packageNames));
  if (input.json) {
    printPhisJson(ctx, { ok: issues.length === 0, action: "module.products.list", site: target.key, rows, issues });
  } else {
    if (rows.length === 0) ctx.out(`No product proposed or taken for ${target.key}.`);
    for (const row of rows) ctx.out(`  ${describeProductRow(row)}`);
    for (const issue of issues) ctx.err(`  invalid: ${issue}`);
  }
  return issues.length > 0 ? 1 : 0;
}

export const PHIS_SITE_MODULE_COMMANDS: readonly PhisSiteCommand[] = [
  { name: "module list", usage: `phis-site module list
  The Module packages of the Site (config/phis-modules.json).`, copy: "site", run: moduleList },
  { name: "module add", usage: `phis-site module add --package <@scope/name> [--spec <spec>]
  Adds a Module package to the Site's list and writes the projection; with --spec also the dependency.`,
    flags: { package: "string", spec: "string" }, copy: "site", run: moduleAdd },
  { name: "module del", usage: `phis-site module del --package <@scope/name> [--force]
  Removes it. Refused while its blocks stand on published pages, or while Core cannot be asked, unless --force.`,
    flags: { package: "string", force: "boolean" }, copy: "site", run: moduleDel },
  { name: "module sync", usage: `phis-site module sync
  Writes the projection again from the list and the installed packages.`, copy: "site", run: moduleSync },
  { name: "module check", usage: `phis-site module check [--package <@scope/name>]
  Looks at the installed packages and what became of the products they propose.`,
    flags: { package: "string" }, copy: "site", run: moduleCheck },
  { name: "module media sync", usage: `phis-site module media sync
  Hands the pictures the packages declare to the Site's Media library.`, copy: "site", run: mediaSync },
  { name: "module media list", usage: `phis-site module media list
  Every declared name and stored binding, with what each stands for.`, copy: "site", run: mediaList },
  { name: "module media bind", usage: `phis-site module media bind --package <@scope/name> --key <name> (--asset <id> | --folder <id> | --reset)
  Binds a declared name to an Asset or Folder of the Site, or resets it.`,
    flags: { package: "string", key: "string", asset: "string", folder: "string", reset: "boolean" }, copy: "site", run: mediaBind },
  { name: "module products sync", usage: `phis-site module products sync
  Hands the packages' product proposals to Core; they are taken when a Site Admin activates the package.`,
    copy: "site", run: productsSync },
  { name: "module products list", usage: `phis-site module products list
  Every proposed product and what became of it.`, copy: "site", run: productsList },
];
