import { closeSync, existsSync, fchmodSync, fchownSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import path from "node:path";

import { PHI_MEMBER_TOKEN_PATTERN } from "@phis/contracts/member-token";
import { PHIS_SITE_CREDENTIAL_FILE, PHIS_SITE_MEMBER_TOKEN_FILE } from "@phis/contracts/site-host";

import { PhisSiteRefusal } from "./refusal.mts";

/**
 * The files that hold a Site's secrets. Read only when 0600, never printed, never put into a message or a
 * process argument; written with their mode from the start.
 */

/** Nothing for the group or others; 0400 is as good as 0600, nothing writes through the reading path. */
export function assertPhisSecretMode(file: string, mode = statSync(file).mode) {
  if (process.platform === "win32" || (mode & 0o077) === 0) return;
  throw new PhisSiteRefusal(
    `${file} holds a secret and has mode ${(mode & 0o777).toString(8).padStart(4, "0")}; make it 0600 (chmod 600 ${file}).`,
  );
}

export function readPhisSecretFile(file: string, missing: string): string {
  if (!existsSync(file)) throw new PhisSiteRefusal(`${file} does not exist; ${missing}`);
  const mode = statSync(file).mode & 0o777;
  assertPhisSecretMode(file, mode);
  const value = readFileSync(file, "utf8").trim();
  if (!value) throw new PhisSiteRefusal(`${file} is empty; ${missing}`);
  return value;
}

/** The Site's own key (T1), `config/phis-site-credential`. */
export function readPhisSiteKeyFile(siteRoot: string) {
  return readPhisSecretFile(
    path.join(siteRoot, PHIS_SITE_CREDENTIAL_FILE),
    "the Site's key is read from it (phis-site credential generate, then phis site credential add on the Core host).",
  );
}

/**
 * What a build started outside the Site's build unit adds to its environment: `next build` runs the Site's code,
 * which reads the key from `$CREDENTIALS_DIRECTORY/phis-site-credential`. The key file is named like the
 * credential, so its directory serves. A variable that is set already stays.
 */
export function phisSiteBuildCredentials(env: Record<string, string | undefined>, siteRoot: string): Record<string, string> {
  if (env.CREDENTIALS_DIRECTORY?.trim()) return {};
  readPhisSiteKeyFile(siteRoot);
  return { CREDENTIALS_DIRECTORY: path.dirname(path.join(siteRoot, PHIS_SITE_CREDENTIAL_FILE)) };
}

/** The member's token (T2), `config/phis-member-token` unless `--token-file` names another file. */
export function readPhisMemberTokenFile(siteRoot: string, tokenFile?: string) {
  const file = tokenFile ?? path.join(siteRoot, PHIS_SITE_MEMBER_TOKEN_FILE);
  const token = readPhisSecretFile(file, "store your token with phis-site token set.");
  if (!PHI_MEMBER_TOKEN_PATTERN.test(token)) throw new PhisSiteRefusal(`${file} does not hold a member token.`);
  return token;
}

/**
 * Writes a secret, 0600 from its creation. `exclusive` refuses a file that is there; otherwise the file is
 * written beside it and renamed over it, so a reader never sees half of one. As root it goes to `owner`.
 */
export function writePhisSecretFile(
  file: string,
  content: string,
  options: { exclusive: boolean; owner?: { uid: number; gid: number } } = { exclusive: true },
) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o750 });
  const owner = options.owner ?? statSync(path.dirname(file));
  const target = options.exclusive ? file : `${file}.${process.pid}.tmp`;
  if (!options.exclusive) rmSync(target, { force: true });
  let descriptor: number;
  try {
    descriptor = openSync(target, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new PhisSiteRefusal(`${target} exists already; it is not replaced.`);
    throw error;
  }
  let written = false;
  try {
    // The umask may have taken bits away from the mode the file was created with.
    fchmodSync(descriptor, 0o600);
    if (process.getuid?.() === 0) fchownSync(descriptor, owner.uid, owner.gid);
    writeSync(descriptor, content);
    written = true;
  } finally {
    closeSync(descriptor);
    if (!written) rmSync(target, { force: true });
  }
  if (!options.exclusive) renameSync(target, file);
}
