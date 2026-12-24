import path from "node:path";

import { PHIS_SITE_CREDENTIAL_FILE } from "@phis/contracts/site-host";

import type { PhisSiteCommand, PhisSiteInput } from "../command.mts";
import type { PhisSiteContext } from "../context.mts";
import { assertPhisSiteExists, assertPhisSiteRunner, resolvePhisCommandSite } from "../host.mts";
import { PhisHttpError } from "../http.mts";
import { PhisSiteRefusal } from "../refusal.mts";
import {
  assertPhiSiteInitFinished,
  reconcilePhiSiteScaffold,
  resolvePhiSiteInstallArgs,
  type PhiSiteScaffoldResult,
  type PhiSiteScaffoldRuntime,
} from "../scaffold.mts";
import { createPhisSiteCoreClient } from "../site-access.mts";
import { flattenPhiSiteVersions, resolvePhiSiteScaffoldVersions } from "../site-versions.mts";
import { packageOutput, printPhisJson, readPackageManagerFlag } from "./shared.mts";

/** Core's address as given, never assumed: it depends on the host the Site runs on and what lies between. */
function readApiBaseUrlFlag(input: PhisSiteInput) {
  const value = input.flag("api-base-url");
  if (!value) {
    throw new PhisSiteRefusal(
      "phis-site init needs --api-base-url, Core's address as seen from this host "
        + "(on the Core host itself, http://127.0.0.1:5301 for the Debian package).",
    );
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PhisSiteRefusal(`--api-base-url is not a URL: ${value}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PhisSiteRefusal(`--api-base-url must be an http or https URL: ${value}`);
  }
  return value.replace(/\/+$/u, "");
}

/** The Site as Core holds it, and Core's version. Asked with the Site's key, which must be there already. */
async function readRegisteredSite(ctx: PhisSiteContext, input: { key: string; root: string; apiBaseUrl: string }) {
  const client = createPhisSiteCoreClient(ctx, input);
  let answer;
  try {
    answer = await client.request<{ site?: { publicBaseUrl?: unknown; hostname?: unknown } }>("/api/v1/site");
  } catch (error) {
    if (error instanceof PhisHttpError && error.status === 404) {
      throw new PhisSiteRefusal(
        `Core knows no enabled Site "${input.key}". A disabled Site answers like this: the operator enables it `
          + `with phis site enable --key ${input.key} on the Core host.`,
      );
    }
    if (error instanceof PhisHttpError && (error.status === 401 || error.status === 403)) {
      throw new PhisSiteRefusal(
        `${error.message} Is the key in ${PHIS_SITE_CREDENTIAL_FILE} registered for "${input.key}" `
          + "(phis site credential add on the Core host)?",
      );
    }
    throw error;
  }
  const publicBaseUrl = answer.body?.site?.publicBaseUrl;
  if (typeof publicBaseUrl !== "string" || !publicBaseUrl) {
    throw new PhisSiteRefusal(`Core did not say the public address of "${input.key}".`);
  }
  const { body } = await client.request<{ coreVersion?: unknown }>("/api/v1/site/build-report");
  if (typeof body?.coreVersion !== "string") throw new PhisSiteRefusal("Core did not say its version; is it PhiS 0.18 or later?");
  return { publicBaseUrl, coreVersion: body.coreVersion };
}

async function runScaffoldCommand(ctx: PhisSiteContext, input: PhisSiteInput, mode: "init" | "reconcile") {
  const target = resolvePhisCommandSite(ctx, input);
  // Before anything is written: the install runs the scripts of packages the Site's account chooses.
  if (input.switch("install")) assertPhisSiteRunner(ctx, target.root, "phis-site --install");
  if (mode === "reconcile") {
    await assertPhiSiteInitFinished(target.root, target.key);
    assertPhisSiteExists(target);
  }
  let runtime: PhiSiteScaffoldRuntime | undefined;
  let lineVersion = ctx.version;
  if (mode === "init") {
    // Everything Core is asked comes before anything is written: a refusal leaves nothing behind.
    const apiBaseUrl = readApiBaseUrlFlag(input);
    const registered = await readRegisteredSite(ctx, { key: target.key, root: target.root, apiBaseUrl });
    runtime = { publicBaseUrl: registered.publicBaseUrl, apiBaseUrl };
    lineVersion = registered.coreVersion;
  }
  const versions = await resolvePhiSiteScaffoldVersions({
    lineVersion,
    siteRoot: path.resolve(target.root),
    mode,
    registry: ctx.registry(path.resolve(target.root)),
  });
  // Only `init` pins everything; a reconcile's versions reach a dependency the Site lacks, and none is usual.
  if (!input.json && mode === "init") {
    ctx.out(`Site versions: @phis/ui ${versions.uiVersion}, @phis/site-cli ${versions.siteCliVersion} and what @phis/ui was tested with, from the npm registry.`);
  }
  const result: PhiSiteScaffoldResult = await reconcilePhiSiteScaffold(target.root, {
    siteKey: target.key,
    packageManager: readPackageManagerFlag(input),
    packageVersions: flattenPhiSiteVersions(versions),
    runtime,
  }, mode);
  const install = input.switch("install");
  if (install) {
    await ctx.runPackage(result.root, result.packageManager, resolvePhiSiteInstallArgs(result.packageManager, false), {}, packageOutput(input));
  }
  if (input.json) {
    printPhisJson(ctx, { ok: true, action: mode, installed: install, siteVersions: versions, ...result });
    return;
  }
  const changed = result.changes.filter((entry) => entry.action !== "unchanged");
  ctx.out(`${mode === "init" ? "Initialized" : "Reconciled"} ${target.key} at ${result.root} with ${result.packageManager}; ${changed.length} file(s) changed.`);
  if (mode === "init") {
    ctx.out(install
      ? `  Next: phis-site update ${target.key}`
      : `  Next: phis-site reconcile ${target.key} --install, then phis-site update ${target.key}`);
  }
}

const COMMON_FLAGS = { "package-manager": "string", install: "boolean" } as const;

export const PHIS_SITE_SCAFFOLD_COMMANDS: readonly PhisSiteCommand[] = [
  {
    name: "init",
    usage: `phis-site init <key> --api-base-url <url> [--package-manager pnpm|npm|yarn|bun] [--install]
  Creates the Site's files for a Site the operator has added on the Core host, whose key this host holds
  (phis-site credential generate). The directory holds nothing else yet, or an init that was interrupted.`,
    flags: { "api-base-url": "string", ...COMMON_FLAGS },
    maxArguments: 1,
    keyArgument: true,
    copy: "host",
    run: (ctx, input) => runScaffoldCommand(ctx, input, "init"),
  },
  {
    name: "reconcile",
    usage: `phis-site reconcile [<key>] [--package-manager pnpm|npm|yarn|bun] [--install]
  Adds what the scaffold has and the Site lacks, and repairs the files the scaffold owns; the Site's own
  values stay. --install installs the dependencies, the Site's copy of phis-site among them.`,
    flags: COMMON_FLAGS,
    maxArguments: 1,
    keyArgument: true,
    copy: "host",
    run: (ctx, input) => runScaffoldCommand(ctx, input, "reconcile"),
  },
];
