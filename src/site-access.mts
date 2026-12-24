import { readFileSync } from "node:fs";
import path from "node:path";

import { PHIS_MEMBER_TOKEN_HEADER } from "@phis/contracts/http";
import { PHIS_SITE_BUILD_REPORT_ROUTE, type PhisSiteBuildState } from "@phis/contracts/site-host";

import type { PhisSiteContext } from "./context.mts";
import { requirePhisSiteHost, sitePhisHostFilePath, type PhisSiteTarget } from "./host.mts";
import { createPhisCoreClient, createPhisSiteClient, type PhisHttpClient } from "./http.mts";
import { readPhisMemberTokenFile, readPhisSiteKeyFile } from "./keys.mts";
import { PhisSiteRefusal } from "./refusal.mts";
import { assertPhisSiteLine } from "./version-line.mts";

/** Core's address as the Site holds it, `config/site-runtime.json`. */
export function readPhisSiteApiBaseUrl(siteRoot: string) {
  const file = path.join(siteRoot, "config", "site-runtime.json");
  let parsed: { phis?: { apiBaseUrl?: unknown } };
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as typeof parsed;
  } catch (error) {
    throw new PhisSiteRefusal(`${file} cannot be read; the Site's Core address is in it: ${(error as Error).message}`);
  }
  const apiBaseUrl = typeof parsed.phis?.apiBaseUrl === "string" ? parsed.phis.apiBaseUrl.trim() : "";
  if (!apiBaseUrl) throw new PhisSiteRefusal(`${file} needs phis.apiBaseUrl.`);
  return apiBaseUrl;
}

/** A Core client with the Site's key, without the version rule (`init`, which has no Site yet). */
export function createPhisSiteCoreClient(ctx: PhisSiteContext, input: { key: string; root: string; apiBaseUrl?: string }) {
  return createPhisCoreClient({
    apiBaseUrl: input.apiBaseUrl ?? readPhisSiteApiBaseUrl(input.root),
    siteKey: input.key,
    siteToken: readPhisSiteKeyFile(input.root),
    version: ctx.version,
    fetch: ctx.fetch,
  });
}

export type PhisSiteCore = { client: PhisHttpClient; state: PhisSiteBuildState };

/**
 * Core for an existing Site: asked first for its version and what it knows of the Site's hosts, and refused
 * unless the Site's copy, its `@phis/ui` and Core share Major.Minor. Every command that talks to Core
 * starts here.
 */
export async function openPhisSiteCore(ctx: PhisSiteContext, target: PhisSiteTarget): Promise<PhisSiteCore> {
  const client = createPhisSiteCoreClient(ctx, target);
  const { body } = await client.request<PhisSiteBuildState>(PHIS_SITE_BUILD_REPORT_ROUTE);
  if (typeof body?.coreVersion !== "string") {
    throw new PhisSiteRefusal(`Core at ${client.baseUrl} did not say its version; is it PhiS 0.18 or later?`);
  }
  assertPhisSiteLine({ siteKey: target.key, siteRoot: target.root, coreVersion: body.coreVersion });
  return { client, state: body };
}

/** `openPhisSiteCore` once, and only if something asks: a command that finds nothing to send asks nothing. */
export function lazyPhisSiteCore(ctx: PhisSiteContext, target: PhisSiteTarget) {
  let opened: Promise<PhisSiteCore> | null = null;
  return async () => (await (opened ??= openPhisSiteCore(ctx, target))).client;
}

/** The instance of a Site on this host that a command reaches: `--instance`, else the first. */
export function selectPhisSiteInstances(ctx: PhisSiteContext, target: PhisSiteTarget, instance?: string) {
  const host = requirePhisSiteHost(ctx, target);
  if (instance === undefined) return host.instances;
  const selected = host.instances.filter((entry) => entry.id === instance);
  if (selected.length === 0) {
    throw new PhisSiteRefusal(
      `${target.key} has no instance ${instance} here; it has ${host.instances.map((entry) => entry.id).join(", ")}.`,
    );
  }
  return selected;
}

/** The rule of `check --url`: the Site's key and the member's token travel in the request. */
function assertSafeMemberUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PhisSiteRefusal(`--url is not a URL: ${value}`);
  }
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || /^127(\.\d{1,3}){3}$/u.test(url.hostname);
  if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) return;
  throw new PhisSiteRefusal(
    `--url takes an https address, or http on this host only: the Site's key and your member token are sent to it (${value}).`,
  );
}

/**
 * The running Site as the member whose token is in `config/phis-member-token` (or `tokenFile`): the client the
 * member commands use. It is at `url` where one is given, else on this host at the port the host file names.
 */
export function openPhisSiteLocal(
  ctx: PhisSiteContext,
  target: PhisSiteTarget,
  options: { instance?: string; tokenFile?: string; url?: string } = {},
) {
  const { url } = options;
  let port = 0;
  if (url) {
    assertSafeMemberUrl(url);
  } else {
    if (!target.host) {
      throw new PhisSiteRefusal(
        `${sitePhisHostFilePath(ctx, target.key)} does not exist, so the address of the running Site is not known. `
          + `On a Site host the operator writes it (phis site config host --key ${target.key}); `
          + "on a development machine pass --url http://127.0.0.1:<port>.",
      );
    }
    const [instance] = selectPhisSiteInstances(ctx, target, options.instance);
    if (!instance) throw new PhisSiteRefusal(`${target.key} has no instance on this host.`);
    port = instance.port;
  }
  const siteToken = readPhisSiteKeyFile(target.root);
  const memberToken = readPhisMemberTokenFile(target.root, options.tokenFile);
  return createPhisSiteClient({
    port,
    siteToken,
    version: ctx.version,
    // The client takes another origin only without a member token, so for `url` the token is added here.
    ...(url
      ? {
        origin: url,
        fetch: ((input, init) => ctx.fetch(input, {
          ...init,
          headers: { ...(init?.headers as Record<string, string>), [PHIS_MEMBER_TOKEN_HEADER]: memberToken },
        })) as typeof fetch,
      }
      : { memberToken, fetch: ctx.fetch }),
  });
}
