import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

import { PHI_MEMBER_TOKEN_PATTERN, type PhiMemberTokenSelf } from "@phis/contracts/member-token";
import { PHIS_SITE_MEMBER_TOKEN_FILE } from "@phis/contracts/site-host";

import type { PhisSiteCommand, PhisSiteInput } from "../command.mts";
import type { PhisSiteContext } from "../context.mts";
import { writePhisSecretFile } from "../keys.mts";
import {
  memberCommand,
  namePhiScopes,
  openPhisSiteMember,
  printSafeJson,
  readPhisStdin,
  resolveFromCwd,
  resolvePhisMemberSite,
  resolvePhisTokenFile,
  say,
} from "../member.mts";
import { PhisSiteRefusal } from "../refusal.mts";

function tokenFileOf(ctx: PhisSiteContext, input: PhisSiteInput) {
  const target = resolvePhisMemberSite(ctx, input);
  return { target, file: resolvePhisTokenFile(ctx, input) ?? path.join(target.root, PHIS_SITE_MEMBER_TOKEN_FILE) };
}

type RawStdin = NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown };

/** A line typed at a terminal, shown nowhere. */
function readHiddenLine(ctx: PhisSiteContext, stdin: RawStdin) {
  ctx.err("Paste the member token and press Enter (it is not shown):");
  stdin.setRawMode!(true);
  return new Promise<string>((resolve, reject) => {
    let line = "";
    const finish = (error: Error | null) => {
      stdin.setRawMode!(false);
      stdin.removeListener("data", onData);
      stdin.pause();
      if (error) reject(error);
      else resolve(line);
    };
    const onData = (chunk: Buffer | string) => {
      for (const character of String(chunk)) {
        if (character === "\r" || character === "\n" || character === "\u0004") return finish(null);
        if (character === "\u0003") return finish(new PhisSiteRefusal("Cancelled."));
        if (character === "\u007f" || character === "\b") line = line.slice(0, -1);
        else line += character;
      }
    };
    stdin.on("data", onData);
    stdin.resume();
  });
}

async function readTokenInput(ctx: PhisSiteContext, input: PhisSiteInput) {
  const file = input.flag("file");
  if (file !== undefined) {
    try {
      return readFileSync(resolveFromCwd(ctx, file), "utf8");
    } catch (error) {
      throw new PhisSiteRefusal(`${file} cannot be read: ${(error as Error).message}`);
    }
  }
  const stdin = ctx.stdin as RawStdin;
  return stdin.isTTY && stdin.setRawMode ? readHiddenLine(ctx, stdin) : readPhisStdin(ctx);
}

export const PHIS_SITE_TOKEN_COMMANDS: readonly PhisSiteCommand[] = [
  memberCommand({
    name: "token set",
    usage: `phis-site token set [--file <file>]
  Stores your member token (made in your account) in config/phis-member-token, 0600. It is read from standard
  input, hidden at a terminal, or from --file; never from an argument.`,
    flags: { file: "string" },
    async run(ctx, input) {
      const { target, file } = tokenFileOf(ctx, input);
      const token = (await readTokenInput(ctx, input)).trim();
      // Said without quoting it: whatever was pasted may be a secret.
      if (!PHI_MEMBER_TOKEN_PATTERN.test(token)) throw new PhisSiteRefusal("That is not a member token (phismt_...).");
      writePhisSecretFile(file, token, { exclusive: false });
      if (input.json) return void printSafeJson(ctx, { ok: true, action: "token.set", site: target.key, file });
      say(ctx, `Stored the member token in ${file} (0600). phis-site token show says whose it is.`);
    },
  }, { offline: true }),
  memberCommand({
    name: "token show",
    usage: `phis-site token show
  Who the stored member token belongs to, its scopes and when it expires. The token is never shown.`,
    async run(ctx, input) {
      const member = openPhisSiteMember(ctx, input);
      const { body } = await member.request<PhiMemberTokenSelf>("/token");
      if (input.json) return void printSafeJson(ctx, body);
      say(ctx, `Token "${body.view.label}" of ${body.email} (user ${body.userId}) on ${body.site}`);
      say(ctx, `  roles    ${body.roleTags.join(", ") || "none"}`);
      say(ctx, `  scopes   ${namePhiScopes(body.view.scopeFlags)}`);
      say(ctx, `  expires  ${body.view.expiresAt}`);
      say(ctx, `  created  ${body.view.createdAt}${body.view.lastUsedAt ? `, last used ${body.view.lastUsedAt}` : ""}`);
    },
  }),
  memberCommand({
    name: "token remove",
    usage: `phis-site token remove [--revoke]
  Deletes the stored member token. --revoke asks Core first, so that the token stops working everywhere; where
  that fails the file is kept.`,
    flags: { revoke: "boolean" },
    async run(ctx, input) {
      const { target, file } = tokenFileOf(ctx, input);
      if (!existsSync(file)) throw new PhisSiteRefusal(`${file} does not exist; there is no token to remove.`);
      const revoke = input.switch("revoke");
      if (revoke) await openPhisSiteMember(ctx, input).request("/token", { method: "DELETE", look: "phis-site token show" });
      rmSync(file);
      if (input.json) return void printSafeJson(ctx, { ok: true, action: "token.remove", site: target.key, file, revoked: revoke });
      say(ctx, `${revoke ? "Revoked the member token and removed" : "Removed"} ${file}.`
        + (revoke ? "" : " The token still works until it expires; revoke it in your account or with --revoke."));
    },
  }),
];
