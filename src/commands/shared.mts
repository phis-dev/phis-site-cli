import type { PhisSiteInput } from "../command.mts";
import type { PhisSiteContext } from "../context.mts";
import { PhisSiteRefusal } from "../refusal.mts";
import { PHI_SITE_SCAFFOLD_PACKAGE_MANAGERS, type PhiSiteScaffoldPackageManager } from "../scaffold.mts";

export function printPhisJson(ctx: PhisSiteContext, value: unknown) {
  // DEL and the C1 controls pass `JSON.stringify` raw; escaped they are the same JSON and no terminal acts on them.
  ctx.out(JSON.stringify(value, null, 2).replace(/[\u007f-\u009f\u2028\u2029]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`));
}

/** Core roles, or role tags, as one line prints them. */
export const namePhisRoleTags = (tags: readonly string[]) => (tags.length > 0 ? tags.join(", ") : "none");

/** The manager named, or undefined for the Site's own; see `resolvePhiSitePackageManager`. */
export function readPackageManagerFlag(input: PhisSiteInput): PhiSiteScaffoldPackageManager | undefined {
  const value = input.flag("package-manager");
  if (value === undefined) return undefined;
  if ((PHI_SITE_SCAFFOLD_PACKAGE_MANAGERS as readonly string[]).includes(value)) return value as PhiSiteScaffoldPackageManager;
  throw new PhisSiteRefusal(`Unsupported package manager: ${value}. Use ${PHI_SITE_SCAFFOLD_PACKAGE_MANAGERS.join(", ")}.`);
}

export function readWholeNumberFlag(input: PhisSiteInput, name: string, range: { min: number; max: number }) {
  const value = input.flag(name);
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(number) || number < range.min || number > range.max) {
    throw new PhisSiteRefusal(`--${name} takes a whole number from ${range.min} to ${range.max}, not "${value}".`);
  }
  return number;
}

/** Where a package manager's output goes: beside the answer of a `--json` command, never into it. */
export function packageOutput(input: PhisSiteInput) {
  return input.json ? (chunk: Buffer) => { process.stderr.write(chunk); } : undefined;
}
