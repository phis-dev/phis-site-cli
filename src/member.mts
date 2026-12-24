import { PhiMemberTokenScope, type PhiMemberTokenSelf } from "@phis/contracts/member-token";

import type { PhisSiteCommand, PhisSiteInput } from "./command.mts";
import type { PhisSiteContext } from "./context.mts";
import { assertPhisSiteExists, resolvePhisCommandSite, type PhisSiteTarget } from "./host.mts";
import {
  PhisHttpError,
  PhisUnreachableError,
  type PhisHttpAnswer,
  type PhisHttpClient,
  type PhisHttpRequest,
} from "./http.mts";
import { closePhisSentence, PhisSiteRefusal } from "./refusal.mts";
import { openPhisSiteLocal } from "./site-access.mts";
import { PHI_UI_PACKAGE_NAME, readInstalledPackageVersion, readPhisMajorMinor } from "./version-line.mts";

/**
 * What every member command shares: the running Site as the member whose token is in the Site's directory,
 * the version rule, refusals a person can act on, and output that cannot drive the terminal.
 */

/** C0, DEL, C1 and the marks that reorder text: what a server's text must not carry to a terminal. */
const UNSAFE = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;

export function cleanPhisText(text: unknown) {
  return String(text ?? "").replace(UNSAFE, " ");
}

/** One line of text output; whatever it quotes from a server stays one line. */
export function say(ctx: PhisSiteContext, line: string) {
  ctx.out(cleanPhisText(line));
}

/** JSON for stdout: the same values, with what a terminal would obey written as `\uXXXX`. */
export function stringifyPhisSafeJson(value: unknown) {
  return JSON.stringify(value, null, 2).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function printSafeJson(ctx: PhisSiteContext, value: unknown) {
  ctx.out(stringifyPhisSafeJson(value));
}

export function namePhiScopes(flags: number) {
  const names = Object.entries(PhiMemberTokenScope).filter(([, bit]) => (flags & bit) !== 0).map(([name]) => name);
  return names.length > 0 ? names.join(", ") : "none";
}

/**
 * A member command: run by the Site's copy, and able to name another token file and, unless it never asks the
 * Site, the Site's address.
 */
export function memberCommand(command: Omit<PhisSiteCommand, "copy">, options: { offline?: true } = {}): PhisSiteCommand {
  const usage = `${command.usage}\n  --token-file <file> reads another token file than config/phis-member-token.`;
  return {
    ...command,
    copy: "site",
    flags: { ...command.flags, "token-file": "string", ...(options.offline ? {} : { url: "string" as const }) },
    usage: options.offline ? usage : `${usage}
  --url <address> names the running Site (https, or http on this host only) instead of the host file's port;
  needed where there is no host file, as on a development machine: --url http://127.0.0.1:<port>.`,
  };
}

export function resolvePhisMemberSite(ctx: PhisSiteContext, input: PhisSiteInput) {
  const target = resolvePhisCommandSite(ctx, input);
  assertPhisSiteExists(target);
  return target;
}

export function resolvePhisTokenFile(ctx: PhisSiteContext, input: PhisSiteInput) {
  const given = input.flag("token-file");
  return given === undefined ? undefined : resolveFromCwd(ctx, given);
}

export function resolveFromCwd(ctx: PhisSiteContext, file: string) {
  return file.startsWith("/") ? file : `${ctx.cwd.replace(/\/+$/u, "")}/${file}`;
}

/**
 * This copy and the Site's `@phis/ui` share Major.Minor, read locally: the Site process answers for its
 * Core, so no call to Core is made for its version.
 */
function assertPhisMemberLine(ctx: PhisSiteContext, target: PhisSiteTarget) {
  const ui = readInstalledPackageVersion(target.root, PHI_UI_PACKAGE_NAME);
  if (ui !== null && readPhisMajorMinor(ui) === readPhisMajorMinor(ctx.version)) return;
  throw new PhisSiteRefusal(
    `The versions of ${target.key} do not share Major.Minor: @phis/site-cli ${ctx.version}, `
      + `@phis/ui in the Site ${ui ?? "not installed"}. Run phis-site reconcile ${target.key} --install.`,
  );
}

/** Node's fetch gives up on answer headers after 300 s by itself, and could then not be told from a lost line. */
export const PHIS_SITE_ANSWER_TIMEOUT_MS = 290_000;
/** What `createPhisSiteClient` waits where a request names no time of its own. */
const DEFAULT_TIMEOUT_MS = 120_000;

export type PhisMemberRequest = PhisHttpRequest & {
  /** Not a GET, but sending it again or not at all changes nothing lasting: a plan, a dry run, a part of an upload. */
  repeatable?: true;
  /** Where to see what a write did, when its answer is lost. */
  look?: string;
};

/**
 * A write whose outcome nobody here knows: Core did not say that it wrote and did not say that it refused.
 * It may still be writing, so nothing may claim either, and restarting the Site would cut it off.
 */
export class PhisWriteUnknownError extends PhisSiteRefusal {
  readonly route: string;

  constructor(route: string, why: string, look: string) {
    super(`Outcome unknown for ${route}: ${why}. Core may have written it, and may still be writing. `
      + `Look with ${look} before running this again.`);
    this.name = "PhisWriteUnknownError";
    this.route = route;
  }
}

export type PhisSiteMember = {
  target: PhisSiteTarget;
  /** `route` below `/api/site`; a refusal reads as what the person can do about it. */
  request<T = unknown>(route: string, request?: PhisMemberRequest): Promise<PhisHttpAnswer<T>>;
};

type RefusalBody = { error?: unknown; message?: unknown; code?: unknown; neededScopeFlags?: unknown; issues?: unknown; details?: unknown; plan?: unknown };

function reasonOf(body: RefusalBody | null) {
  const parts = [body?.error, body?.message].filter((part): part is string => typeof part === "string" && part.length > 0);
  if (Array.isArray(body?.issues)) parts.push(body.issues.map(String).join("; "));
  if (typeof body?.details === "string") parts.push(body.details);
  return parts.length > 0 ? cleanPhisText(parts.join(": ")) : "no reason given";
}

async function explainScope(client: PhisHttpClient, needed: number) {
  // The token route opens to any live token, so it can say what this one lacks.
  const self = await client.request<PhiMemberTokenSelf>("/token").catch(() => null);
  const held = self?.body?.view?.scopeFlags;
  if (typeof held !== "number") return `This needs the scope(s) ${namePhiScopes(needed)}.`;
  return `The member token lacks the scope(s) ${namePhiScopes(needed & ~held)} (it has ${namePhiScopes(held)}). `
    + "Make a token with them in your account and store it with phis-site token set.";
}

/**
 * The running Site as the token's member. `route` errors are translated here, so that every command says the
 * same about a Site that does not run, a token that is over and a scope that is missing.
 */
export function openPhisSiteMember(ctx: PhisSiteContext, input: PhisSiteInput): PhisSiteMember {
  const target = resolvePhisMemberSite(ctx, input);
  assertPhisMemberLine(ctx, target);
  const url = input.flag("url");
  const client = openPhisSiteLocal(ctx, target, { tokenFile: resolvePhisTokenFile(ctx, input), url });
  return {
    target,
    async request<T>(route: string, options: PhisMemberRequest = {}) {
      const { repeatable, look = "phis-site export, phis-site translations status or the Builder", ...request } = options;
      const method = request.method ?? "GET";
      const path = `${method} /api/site${route.split("?")[0]}`;
      const writes = method !== "GET" && method !== "HEAD" && !repeatable;
      try {
        const answer = await client.request<T>(route, request);
        // A success whose body broke off: written, and nothing says what.
        if (writes && answer.body === null && answer.status !== 204) {
          throw new PhisWriteUnknownError(path, `the answer (${answer.status}) was cut off`, look);
        }
        return answer;
      } catch (error) {
        if (error instanceof PhisUnreachableError) {
          const seconds = Math.round((request.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000);
          // The HTTP client says both: its own clock ended the request, and whether the request had left.
          const { timedOut: gaveUp, sent } = error;
          if (writes && sent) {
            throw new PhisWriteUnknownError(path, gaveUp
              ? `phis-site itself stopped waiting for the answer after ${seconds} s`
              : `the connection to the Site was lost (${cleanPhisText(error.message)})`, look);
          }
          if (gaveUp) {
            throw new PhisUnreachableError(
              `phis-site itself stopped waiting after ${seconds} s for the answer to ${path}.`,
              { sent, timedOut: true },
            );
          }
          // A restart is a unit's: at an address the person named there may be none.
          const where = url
            ? `at ${url} (${cleanPhisText(error.message)}). Is it running there?`
            : `on 127.0.0.1:${target.host!.instances[0]!.port} (${cleanPhisText(error.message)}). `
              + `Start it with phis-site restart --site ${target.key}.`;
          throw new PhisUnreachableError(
            `The Site of ${target.key} does not answer ${where}`,
            { sent, timedOut: false },
          );
        }
        if (!(error instanceof PhisHttpError)) throw error;
        const body = error.body as (RefusalBody & { applied?: unknown }) | null;
        // The door's own 504 says nothing about Core; a 5xx without Core's shape says nothing either.
        if (writes && (error.status === 504
          || (error.status >= 500 && typeof body?.error !== "string" && !Array.isArray(body?.applied)))) {
          throw new PhisWriteUnknownError(path, `the Site answered ${error.status}: ${reasonOf(body).replace(/\.$/u, "")}`, look);
        }
        const hint = error.code === "member_token_scope" && typeof body?.neededScopeFlags === "number"
          ? ` ${await explainScope(client, body.neededScopeFlags)}`
          : error.code === "member_token_expired" || error.code === "member_token_invalid"
            ? " Make a new token in your account and store it with phis-site token set."
            : "";
        throw new PhisHttpError(
          `The Site answered ${error.status} on ${path}: ${closePhisSentence(reasonOf(body))}${hint}`,
          error.status,
          error.body,
        );
      }
    },
  };
}

/** Everything on standard input, as text. */
export async function readPhisStdin(ctx: PhisSiteContext) {
  const chunks: Buffer[] = [];
  for await (const chunk of ctx.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}
