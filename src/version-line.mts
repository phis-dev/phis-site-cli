import { readFileSync } from "node:fs";
import path from "node:path";

import { PhisSiteRefusal } from "./refusal.mts";

export const PHIS_SITE_CLI_PACKAGE = "@phis/site-cli";
export const PHI_UI_PACKAGE_NAME = "@phis/ui";

/** The installed version of a package, from the Site's `node_modules` or one above it (a workspace hoists). */
export function readInstalledPackageVersion(siteRoot: string, packageName: string): string | null {
  for (let directory = path.resolve(siteRoot); ; directory = path.dirname(directory)) {
    const file = path.join(directory, "node_modules", ...packageName.split("/"), "package.json");
    try {
      const version = (JSON.parse(readFileSync(file, "utf8")) as { version?: unknown }).version;
      if (typeof version !== "string" || !version) throw new PhisSiteRefusal(`${file} names no version.`);
      return version;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw error instanceof PhisSiteRefusal ? error : new PhisSiteRefusal(`${file} cannot be read: ${(error as Error).message}`);
      }
    }
    if (path.dirname(directory) === directory) return null;
  }
}

export function readPhisMajorMinor(version: string) {
  const match = /^(\d+)\.(\d+)\.\d+/u.exec(version);
  if (!match) throw new PhisSiteRefusal(`"${version}" is not a version.`);
  return `${match[1]}.${match[2]}`;
}

/**
 * The rule before any call to Core: the Site's copy of `phis-site`, its `@phis/ui` and Core share
 * Major.Minor. A copy of another line would send shapes Core or the Site's build does not read.
 */
export function assertPhisSiteLine(input: { siteKey: string; siteRoot: string; coreVersion: string }) {
  const cli = readInstalledPackageVersion(input.siteRoot, PHIS_SITE_CLI_PACKAGE);
  const ui = readInstalledPackageVersion(input.siteRoot, PHI_UI_PACKAGE_NAME);
  const same = cli !== null && ui !== null
    && readPhisMajorMinor(cli) === readPhisMajorMinor(ui)
    && readPhisMajorMinor(ui) === readPhisMajorMinor(input.coreVersion);
  if (same) return;
  throw new PhisSiteRefusal(
    `The versions of ${input.siteKey} do not share Major.Minor: @phis/site-cli in the Site ${cli ?? "not installed"}, `
      + `@phis/ui in the Site ${ui ?? "not installed"}, Core ${input.coreVersion}. `
      + (cli === null || ui === null
        ? `Run phis-site reconcile ${input.siteKey} --install.`
        : `Set both packages in the Site's package.json to Core's line, then run phis-site reconcile ${input.siteKey} --install.`),
  );
}
