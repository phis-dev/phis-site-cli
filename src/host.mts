import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import {
  readPhisHostFile,
  readPhisSiteHostFile,
  type PhisHostFile,
  type PhisSiteHostFile,
} from "@phis/contracts/site-host";

import type { PhisSiteInput } from "./command.mts";
import type { PhisSiteContext } from "./context.mts";
import { readPhisSiteHostKey } from "./key.mts";
import { PhisSiteRefusal } from "./refusal.mts";

/** The Site a command acts on: its key, its directory, and what root wrote about this host for it. */
export type PhisSiteTarget = {
  key: string;
  root: string;
  /** Null on a machine without a host file (development, with `--path`): no units, instances or pool. */
  host: PhisSiteHostFile | null;
};

function readJsonFile<T>(file: string, read: (value: unknown) => T): T {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new PhisSiteRefusal(`${file} cannot be read: ${(error as Error).message}`);
  }
  try {
    return read(value);
  } catch (error) {
    throw new PhisSiteRefusal(`${file}: ${(error as Error).message}`);
  }
}

export function sitePhisHostFilePath(ctx: PhisSiteContext, key: string) {
  return path.join(ctx.paths.hostDirectory, `${key}.json`);
}

export function readPhisSiteHost(ctx: PhisSiteContext, key: string): PhisSiteHostFile | null {
  const file = sitePhisHostFilePath(ctx, key);
  if (!existsSync(file)) return null;
  const host = readJsonFile(file, readPhisSiteHostFile);
  if (host.siteKey !== key) throw new PhisSiteRefusal(`${file} is for the Site "${host.siteKey}", not "${key}".`);
  return host;
}

/** `/etc/phis/host.json`; absent: one build at a time, and the machine's name is the host id. */
export function readPhisHost(ctx: PhisSiteContext): PhisHostFile {
  return existsSync(ctx.paths.hostFile) ? readJsonFile(ctx.paths.hostFile, readPhisHostFile) : { formatVersion: 1 };
}

export function resolvePhisHostId(ctx: PhisSiteContext) {
  return readPhisHost(ctx).hostId ?? ctx.hostName();
}

function contains(directory: string, inside: string) {
  const relative = path.relative(directory, inside);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function realOrGiven(target: string) {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/** The key a Site's own directory states, written by the scaffold. */
function readScaffoldSiteKey(directory: string) {
  const file = path.join(directory, ".phis", "scaffold-manifest.json");
  if (!existsSync(file)) return null;
  try {
    const manifest = JSON.parse(readFileSync(file, "utf8")) as { siteKey?: unknown };
    return typeof manifest.siteKey === "string" ? manifest.siteKey : null;
  } catch {
    return null;
  }
}

/** The Site the working directory lies in: by the host files' source paths, else by the scaffold's manifest. */
function findSiteAround(ctx: PhisSiteContext, cwd: string): { key: string; root: string } | null {
  const here = realOrGiven(cwd);
  if (existsSync(ctx.paths.hostDirectory)) {
    let best: { key: string; root: string } | null = null;
    for (const name of readdirSync(ctx.paths.hostDirectory)) {
      if (!name.endsWith(".json")) continue;
      let host: PhisSiteHostFile;
      try {
        host = readPhisSiteHostFile(JSON.parse(readFileSync(path.join(ctx.paths.hostDirectory, name), "utf8")));
      } catch {
        // Another Site's broken file must not stop this one; naming that Site's key reads it strictly.
        continue;
      }
      const root = realOrGiven(host.sourcePath);
      if (contains(root, here) && (!best || root.length > best.root.length)) best = { key: host.siteKey, root: host.sourcePath };
    }
    if (best) return best;
  }
  for (let directory = here; ; directory = path.dirname(directory)) {
    const key = readScaffoldSiteKey(directory);
    if (key) return { key, root: directory };
    if (path.dirname(directory) === directory) return null;
  }
}

/**
 * The Site a command line means: `--site` (or the command's key word) or the Site the working directory lies
 * in, and `--path` or the host file's source path for its directory.
 */
export function resolvePhisSiteTarget(
  ctx: PhisSiteContext,
  input: { key?: string; path?: string },
): PhisSiteTarget {
  const explicitRoot = input.path ? path.resolve(ctx.cwd, input.path) : undefined;
  const around = input.key ? null : findSiteAround(ctx, explicitRoot ?? ctx.cwd);
  const given = input.key ?? around?.key;
  if (!given) {
    throw new PhisSiteRefusal("No Site named: pass --site <key>, or run inside the Site's directory.");
  }
  const key = readPhisSiteHostKey(given);
  const host = readPhisSiteHost(ctx, key);
  const root = explicitRoot ?? host?.sourcePath ?? around?.root;
  if (!root) {
    throw new PhisSiteRefusal(
      `${sitePhisHostFilePath(ctx, key)} does not exist. The operator writes it (phis site config host --key ${key}); `
        + "on a development machine pass --path <site directory>.",
    );
  }
  return { key, root: path.resolve(root), host };
}

/** The Site of a command line: `--site`, or the key word of a command that takes one, or the working directory. */
export function resolvePhisCommandSite(ctx: PhisSiteContext, input: PhisSiteInput): PhisSiteTarget {
  const flag = input.flag("site");
  const word = input.command.keyArgument ? input.args[0] : undefined;
  if (flag && word && flag.toLowerCase() !== word.toLowerCase()) {
    throw new PhisSiteRefusal(`Two Sites named: "${word}" and --site ${flag}.`);
  }
  return resolvePhisSiteTarget(ctx, { key: word ?? flag, path: input.flag("path") });
}

/** A command that needs units, instances or the pool cannot run without the host file. */
export function requirePhisSiteHost(ctx: PhisSiteContext, target: PhisSiteTarget): PhisSiteHostFile {
  if (target.host) return target.host;
  throw new PhisSiteRefusal(
    `${sitePhisHostFilePath(ctx, target.key)} does not exist; it names the Site's instances and static pool. `
      + `The operator writes it (phis site config host --key ${target.key}).`,
  );
}

export function phisAccountName(uid: number) {
  try {
    const line = readFileSync("/etc/passwd", "utf8").split("\n").find((entry) => entry.split(":")[2] === String(uid));
    if (line) return line.split(":")[0]!;
  } catch {
    // Without the file the number names the account as well.
  }
  return `'#${uid}'`;
}

/**
 * Refuses to run what the Site's account can change (its copy of `phis-site`, its packages' install scripts)
 * as anyone but that account: run by root it would hand the account root.
 */
export function assertPhisSiteRunner(ctx: PhisSiteContext, root: string, what: string) {
  const uid = ctx.uid();
  if (uid === undefined) return;
  // A directory `init` has yet to make will be the caller's.
  const owner = existsSync(root) ? statSync(root).uid : undefined;
  if (uid !== 0 && (owner === undefined || owner === uid)) return;
  const remedy = owner === undefined || owner === 0
    ? `Give ${root} to the account the Site runs as (chown -R <account> ${root}) and run this as it (sudo -u <account> phis-site ...).`
    : `Run it as the owner of ${root}: sudo -u ${phisAccountName(owner)} phis-site ...`;
  throw new PhisSiteRefusal(
    `${what} runs code the Site's account can change; it is not run as ${uid === 0 ? "root" : `uid ${uid}`}. ${remedy}`,
  );
}

/** A command on an existing Site: the directory holds one. */
export function assertPhisSiteExists(target: PhisSiteTarget) {
  if (!existsSync(path.join(target.root, "package.json"))) {
    throw new PhisSiteRefusal(`No Site at ${target.root} (no package.json). Pass --path if the Site lives elsewhere.`);
  }
}
