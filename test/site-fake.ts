import { writeFileSync } from "node:fs";
import path from "node:path";

import { PhiMemberTokenScope } from "@phis/contracts/member-token";
import {
  computePhisSiteTransferOrigin,
  buildPhisModulePackages,
  type PhisSiteImportPlanReport,
  type PhisSiteImportResult,
  type PhisSiteTransferFile,
  type PhisSiteTransferParts,
} from "@phis/contracts/site-transfer";

import type { TestHost } from "./harness.ts";

/** The running Site of the test host, and the storage behind a signed address, both in place of `fetch`. */
export const TOKEN = `phismt_${"ab".repeat(16)}_${"cd".repeat(32)}`;
export const SITE_ORIGIN = "http://127.0.0.1:52001";

export type SiteRequest = {
  method: string;
  /** Path below `/api/site`, without the query. */
  route: string;
  query: string;
  url: string;
  headers: Record<string, string>;
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- tests read what was sent
  blob: Buffer | null;
  form: Record<string, string> | null;
};

type Answer = { status?: number; body?: unknown; headers?: Record<string, string> };

export type FakeSite = {
  requests: SiteRequest[];
  /** `"METHOD /route"` below `/api/site`, or `"METHOD https://..."` for anything else. */
  answers: Record<string, (request: SiteRequest) => Answer>;
  /** `METHOD /route` of every request, for the order. */
  calls(): string[];
  /** Where set, the token's scopes: a route of the table below that asks more is refused as Core refuses it. */
  scopes?: number;
};

const { Read, Content, Structure, Publish, Settings, Media } = PhiMemberTokenScope;

/** The rows of Core's `member-token/routes.ts` that the tests of `scopes` pass through. */
const ROUTE_SCOPES: readonly [RegExp, number][] = [
  [/^POST \/cms\/export$/u, Read],
  [/^POST \/cms\/(page|area)\/publish$/u, Content | Structure | Publish],
  [/^POST \/cms\/(area\/modules|navigation|theme)\/publish$/u, Structure | Publish],
  [/^POST \/cms\/revisions\/restore$/u, Structure],
  [/^DELETE \/admin\/addon-requests$/u, Settings],
  [/^GET \/admin\/cdn$/u, Read],
  [/^(POST|GET|PUT) \/admin\/cdn\/uploads/u, Media | Publish],
];

/** What the Site's door answers where Core did not (phis-ui `phi-next-proxy.ts`): no `error`, no code. */
export const doorTimeout = () => ({ status: 504, body: { message: "Upstream request failed." } });

/** The connection breaks after the request was sent, as Node's fetch reports it. */
export function drop(cause = "other side closed"): never {
  throw new TypeError("fetch failed", { cause: new Error(cause) });
}

export type FakeText = { contentId: number; versionId: number; preview?: string; name?: string };

/** Core's 409 of a Page or Area publish (`site-cms-revision-route.ts`). */
export function textsByOthers(texts: readonly FakeText[]) {
  return {
    status: 409,
    body: {
      error: `${texts.length === 1 ? "1 text was" : `${texts.length} texts were`} last changed by others.`,
      code: "texts_by_others",
      texts: texts.map((text) => ({
        contentId: text.contentId,
        instanceId: `w${text.contentId}`,
        versionId: text.versionId,
        preview: text.preview ?? "Hello",
        writtenBy: { name: text.name ?? "Bo", email: "bo@acme.test" },
        writtenAt: "2026-12-20T10:00:00.000Z",
      })),
    },
  };
}

export function createFakeSite(host: TestHost, options: { token?: boolean } = {}): FakeSite {
  if (options.token !== false) writeFileSync(path.join(host.root, "config", "phis-member-token"), TOKEN, { mode: 0o600 });
  const site: FakeSite = {
    requests: [],
    answers: {},
    calls: () => site.requests.map((request) => `${request.method} ${request.route}`),
  };
  const fallback = host.ctx.fetch;
  host.ctx.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    if (url.endsWith("/api/site/ready")) return fallback(input, init);
    const inside = url.startsWith(`${SITE_ORIGIN}/api/site`);
    const [address, query = ""] = url.split("?");
    const route = inside ? address!.slice(`${SITE_ORIGIN}/api/site`.length) : address!;
    const body = init.body;
    const form = body instanceof FormData ? Object.fromEntries([...body.entries()].map(([key, value]) => [key, String(value)])) : null;
    const request: SiteRequest = {
      method: init.method ?? "GET",
      route,
      query,
      url,
      headers: init.headers as Record<string, string>,
      json: typeof body === "string" ? JSON.parse(body) : undefined,
      blob: body instanceof Blob ? Buffer.from(await body.arrayBuffer()) : null,
      form,
    };
    site.requests.push(request);
    const needed = ROUTE_SCOPES.find(([pattern]) => pattern.test(`${request.method} ${route}`))?.[1] ?? 0;
    if (site.scopes !== undefined && (needed & ~site.scopes) !== 0) {
      return Response.json(
        { error: "The member token's scope does not cover this.", code: "member_token_scope", neededScopeFlags: needed },
        { status: 403 },
      );
    }
    if (site.scopes !== undefined && `${request.method} ${route}` === "GET /token") {
      return Response.json({ view: { scopeFlags: site.scopes } });
    }
    const answer = site.answers[`${request.method} ${route}`]?.(request);
    if (!answer) return Response.json({ error: `unexpected ${request.method} ${route}` }, { status: 500 });
    const status = answer.status ?? 200;
    return new Response(status === 204 ? null : JSON.stringify(answer.body ?? {}), {
      status,
      headers: { "content-type": "application/json", ...answer.headers },
    });
  }) as typeof fetch;
  return site;
}

/** What Core answers where the token lacks a scope. */
export function refuseScope(site: FakeSite, key: string, needed: number, held: number = PhiMemberTokenScope.Read) {
  site.answers[key] = () => ({
    status: 403,
    body: { error: "The member token's scope does not cover this.", code: "member_token_scope", neededScopeFlags: needed },
  });
  site.answers["GET /token"] = () => ({ body: { view: { scopeFlags: held } } });
}

export function transferFile(parts: PhisSiteTransferParts): PhisSiteTransferFile {
  return {
    format: "phis-site-transfer",
    version: 2,
    origin: computePhisSiteTransferOrigin({ id: 1, key: "acme", createdAt: "2026-01-01T00:00:00Z" }),
    sourceLocale: "en",
    modulePackages: buildPhisModulePackages([{ name: "@phis/shop", version: "0.18.0" }]),
    references: { assets: {}, pages: {} },
    parts,
  };
}

export function plan(request: SiteRequest, extra: Partial<PhisSiteImportPlanReport> = {}): PhisSiteImportPlanReport {
  return {
    site: "acme",
    parts: request.json.parts,
    dryRun: request.json.dryRun,
    publish: request.route.endsWith("/publish"),
    force: request.json.force,
    ignoreModuleFingerprint: request.json.ignoreModuleFingerprint,
    modulePackages: { file: "a", target: "a", matches: true },
    missingModules: [],
    unresolved: [],
    invalid: [],
    openDrafts: [],
    scopes: request.json.parts.map((part: string) => ({ part, scope: null, action: "update" })),
    contents: [],
    translations: null,
    blockers: [],
    ready: true,
    ...extra,
  };
}

export function result(request: SiteRequest): PhisSiteImportResult {
  return {
    ...plan(request),
    applied: request.json.parts.map((part: string) => ({ part, scope: null, revisionId: 7, published: false })),
    contentsApplied: [],
    translationsWritten: request.json.parts.includes("translations") ? 3 : 0,
  };
}

/** Every import route answering as Core would: the plan for a dry run, the result for a write. */
export function answerImports(site: FakeSite) {
  for (const route of ["/cms/import", "/cms/import/publish", "/cms/import/translations", "/cms/import/settings"]) {
    site.answers[`POST ${route}`] = (request) => ({ body: request.json.dryRun ? plan(request) : result(request) });
  }
}

export const THEME = { version: 1 as const, themes: { main: { label: "Main", theme: {} } }, live: "main" };
export const PAGES = {
  version: 2 as const,
  contents: [],
  pages: [{
    area: "public", path: "/about", ownerModuleId: null, presetKey: null,
    meta: { title: "About", description: null }, tree: {}, content: {},
  }],
};
export const MODULES = {
  version: 1 as const,
  areas: { public: { config: { modules: { runtimeModules: ["@phis/shop/modules/orders"] } } } },
};
export const STRUCTURE = {
  version: 2 as const,
  contents: [],
  areas: {
    public: {
      tree: {
        sourcePreset: { ownerModuleId: "@phis/ui/modules/core", presetKey: "shell" },
        layoutNodes: [{ id: "n1", config: { a: 1, b: 2 } }],
        contentWidgets: [],
        overlays: [],
        regions: [],
      },
      content: {},
    },
  },
};
export const SETTINGS = {
  version: 1 as const, name: "Acme", supportEmail: "a@acme.test", timeZone: "UTC", defaultLocale: "en", availableLocales: ["en", "de"],
};
export const TRANSLATIONS = { version: 1 as const, entries: [{ ctx: "", msg: "Hello", translations: { de: "Hallo" } }] };
