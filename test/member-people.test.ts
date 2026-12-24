import { writeFileSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTestHost, type TestHost } from "./harness.ts";
import { createFakeSite, TOKEN, type FakeSite } from "./site-fake.ts";

let host: TestHost;
let site: FakeSite;
beforeEach(async () => {
  host = await createTestHost();
  host.ctx.cwd = host.dir;
  site = createFakeSite(host);
});
afterEach(async () => { await host.close(); });

const out = () => host.out.join("\n");
const run = (...argv: string[]) => host.run(...argv, "--site", "acme");
const sent = () => site.requests.map((request) => [request.method, request.route, request.query, request.json]);

describe("translations", () => {
  const entry = (index: number, translation: string | null) => ({ hash: `h${index}`, ctx: "", msg: `m${index}`, translation });
  const answer = (dryRun: boolean, written: number) => ({
    store: "acme", locale: "de", dryRun,
    counts: { created: 0, written, replaced: 0, sourceReplaced: 0, unchanged: 0, kept: 0, refused: 0 },
    created: [], refused: [], kept: [], sourceReplaced: [],
  });

  it("asks for the status and narrows it here", async () => {
    site.answers["GET /editor/translations"] = () => ({ body: { store: "acme", messages: 4, locales: [{ locale: "de", translated: 1, missing: 3 }] } });
    expect(await run("translations", "status", "--locale", "de,fr")).toBe(0);
    expect(sent()).toEqual([["GET", "/editor/translations", "view=status", undefined]]);
    expect(out()).toContain("fr: 0 translated, 4 missing.");
  });

  it("exports to stdout or a new file", async () => {
    const file = { version: 1, store: "acme", locale: "de", exportedAt: "-", entries: [entry(1, null)] };
    site.answers["GET /editor/translations"] = () => ({ body: file });
    expect(await run("translations", "export", "--locale", "de", "--missing")).toBe(0);
    expect(site.requests[0]!.query).toBe("view=exchange&locale=de&missingOnly=1");
    expect(JSON.parse(out())).toEqual(file);
    expect(await run("translations", "export", "--locale", "de", "--out", "t.json")).toBe(0);
    expect(await run("translations", "export", "--locale", "de", "--out", "t.json")).toBe(1);
  });

  it("sends a long file in slices, all checked first", async () => {
    const entries = [...Array.from({ length: 201 }, (_, index) => entry(index, "x")), entry(500, null), entry(0, "x")];
    writeFileSync(path.join(host.dir, "t.json"), JSON.stringify({ version: 1, store: "acme", locale: "de", exportedAt: "-", entries }));
    site.answers["PATCH /editor/translations"] = (request) => ({ body: answer(request.json.dryRun, request.json.file.entries.length) });
    expect(await run("translations", "import", "--file", "t.json", "--overwrite")).toBe(0);
    expect(site.requests.map((request) => [request.json.dryRun, request.json.file.entries.length]))
      .toEqual([[true, 200], [true, 1], [false, 200], [false, 1]]);
    expect(site.requests[0]!.json).toMatchObject({ action: "exchange", overwrite: true, add: false, replaceSource: false });
    expect(out()).toContain("201 new");
  });

  it("refuses two answers for one message before anything is sent", async () => {
    writeFileSync(path.join(host.dir, "t.json"), JSON.stringify({ version: 1, store: "acme", locale: "de", entries: [entry(1, "a"), entry(1, "b")] }));
    expect(await run("translations", "import", "--file", "t.json")).toBe(1);
    expect(site.requests).toEqual([]);
  });
});

describe("members and grants", () => {
  const user = { id: 7, email: "a@acme.test", firstName: "A", lastName: "B", companyName: "", roleTags: ["author", "staff"] };
  const users = () => ({
    body: { rows: [{ ...user, name: "A B", accountType: "staff", enabled: true, effectiveRoleTags: ["author"] }], total: 1, siteTotal: 1, page: 1, pageSize: 50 },
  });

  it("lists and adds members", async () => {
    site.answers["GET /admin/users"] = users;
    site.answers["POST /admin/users"] = () => ({ body: { userId: 9, email: "n@acme.test" } });
    expect(await run("member", "list", "--search", "a", "--type", "staff")).toBe(0);
    expect(site.requests[0]!.query).toBe("page=1&pageSize=50&search=a&accountType=staff");
    expect(await run("member", "add", "--email", "n@acme.test", "--first-name", "N", "--last-name", "M")).toBe(0);
    expect(sent()[1]).toEqual(["POST", "/admin/users", "", { email: "n@acme.test", firstName: "N", lastName: "M" }]);
    expect(site.requests[1]!.headers["x-phis-member-token"]).toBe(TOKEN);
  });

  it("sets roles on the record as it was read", async () => {
    site.answers["GET /admin/users"] = (request) => (request.query.startsWith("userId") ? { body: { user } } : users());
    site.answers["PUT /admin/users"] = () => ({ body: { email: user.email, roleTags: ["builder"], coreRoleFlags: 2 } });
    expect(await run("role", "set", "--user", "a@acme.test", "--roles", "builder")).toBe(0);
    expect(sent()[2]).toEqual(["PUT", "/admin/users", "", {
      userId: 7, email: user.email, firstName: "A", lastName: "B", companyName: "", roles: ["builder"], staff: false,
    }]);
    expect(out()).toContain("builder (was author, staff)");
    expect(await run("role", "set", "--user", "7", "--roles", "king")).toBe(1);
  });

  it("shows, sets and removes a grant", async () => {
    site.answers["GET /grants/standing"] = () => ({
      body: { standing: { userId: 7, coreRoles: { flags: 0, origins: [] }, ladders: [{ ladder: "@phis/shop", level: 3, duties: 1, inactiveReason: null, origins: [{ origin: { kind: "personal" } }] }] } },
    });
    site.answers["PUT /grants/personal"] = () => ({ body: { userId: 7, grant: { level: 7, duties: 5 } } });
    site.answers["DELETE /grants/personal"] = () => ({ body: { userId: 7, grant: null } });
    expect(await run("grant", "show", "--user", "7")).toBe(0);
    expect(out()).toContain("@phis/shop  level 3  duties 1  own grant");
    expect(await run("grant", "set", "--user", "7", "--ladder", "@phis/shop", "--level", "editor", "--duties", "0,2")).toBe(0);
    expect(await run("grant", "remove", "--user", "7", "--ladder", "@phis/shop")).toBe(0);
    expect(sent()).toEqual([
      ["GET", "/grants/standing", "userId=7", undefined],
      ["PUT", "/grants/personal", "", { userId: 7, grant: { ladder: "@phis/shop", level: 7, duties: 5 } }],
      ["DELETE", "/grants/personal", "", { userId: 7, ladder: "@phis/shop" }],
    ]);
  });

  it("reads a Team's grants and replaces one ladder entry", async () => {
    const team = { groupId: 3, coreRoleFlags: 8, ladders: [] };
    site.answers["GET /grants/teams"] = () => ({ body: { team } });
    site.answers["PUT /grants/teams"] = (request) => ({ body: { team: request.json } });
    expect(await run("grant", "team", "--group", "3")).toBe(0);
    expect(sent()).toEqual([["GET", "/grants/teams", "groupId=3", undefined]]);
    expect(await run("grant", "team", "--group", "3", "--ladder", "@phis/shop", "--max-level", "author", "--duty", "1:editor")).toBe(0);
    expect(site.requests.at(-1)!.json).toEqual({
      groupId: 3, coreRoleFlags: 8, ladders: [{ ladder: "@phis/shop", maxLevel: 3, duties: [{ duty: 1, minTeamLevel: 7 }] }],
    });
  });
});

describe("locales", () => {
  const state = () => ({
    body: {
      site: { sourceLocale: "en", defaultLocale: "en", availableLocales: [{ code: "en" }, { code: "de" }] },
      platformLocales: [{ code: "en" }, { code: "de" }, { code: "fr" }],
    },
  });

  it("lists, adds, removes and makes default", async () => {
    site.answers["GET /admin/locales"] = state;
    site.answers["PATCH /admin/locales"] = (request) => ({
      body: { site: { defaultLocale: request.json.defaultLocale, availableLocales: request.json.availableLocales.map((code: string) => ({ code })) } },
    });
    expect(await run("locale", "list")).toBe(0);
    expect(await run("locale", "add", "--locale", "fr")).toBe(0);
    expect(site.requests.at(-1)!.json).toEqual({ action: "site-locales", defaultLocale: "en", availableLocales: ["en", "de", "fr"] });
    expect(await run("locale", "del", "--locale", "de")).toBe(0);
    expect(site.requests.at(-1)!.json.availableLocales).toEqual(["en"]);
    expect(await run("locale", "default", "--locale", "de")).toBe(0);
    expect(site.requests.at(-1)!.json.defaultLocale).toBe("de");
    const before = site.requests.filter((request) => request.method === "PATCH").length;
    expect(await run("locale", "del", "--locale", "en")).toBe(1);
    expect(await run("locale", "add", "--locale", "xx")).toBe(1);
    expect(site.requests.filter((request) => request.method === "PATCH")).toHaveLength(before);
  });
});

describe("add-ons", () => {
  const settings = [{ name: "limit", type: "integer", description: null, default: 5, value: 5, required: false }];

  it("lists Add-ons, settings and commands", async () => {
    site.answers["GET /addons"] = () => ({ body: { addons: [{ id: "@phis/shop", name: "Shop" }] } });
    site.answers["GET /addons/%40phis/shop/settings"] = () => ({ body: { settings } });
    site.answers["PUT /addons/%40phis/shop/settings"] = (request) => ({ body: { settings: [{ ...settings[0], value: request.json.limit }] } });
    site.answers["GET /addons/%40phis/shop/commands"] = () => ({ body: { commands: [{ id: "a.add", description: "Adds", area: "admin", permitted: true }] } });
    expect(await run("addon", "list")).toBe(0);
    expect(await run("addon", "config", "--addon", "@phis/shop", "--name", "limit", "--value", "9")).toBe(0);
    expect(site.requests.at(-1)).toMatchObject({ method: "PUT", json: { limit: 9 } });
    expect(await run("addon", "config", "--addon", "@phis/shop", "--name", "limit", "--clear")).toBe(0);
    expect(site.requests.at(-1)!.json).toEqual({ limit: null });
    expect(await run("addon", "commands")).toBe(0);
    expect(out()).toContain("a.add  Adds");
  });

  it("runs a command as oneself; a refusal is exit 1 with the answer", async () => {
    site.answers["POST /addons/%40phis/shop/commands/a.add"] = () => ({ status: 422, body: { ok: false, error: "no" } });
    host.ctx.stdin = Readable.from(["{\"x\":1}"]);
    expect(await run("addon", "command", "--addon", "@phis/shop", "--command", "a.add", "--input", "-")).toBe(1);
    expect(sent()).toEqual([["POST", "/addons/%40phis/shop/commands/a.add", "", { input: { x: 1 } }]]);
    expect(JSON.parse(out())).toMatchObject({ ok: false });
  });

  it("asks for an Add-on and lists what was asked", async () => {
    const view = { id: "r1", addonId: "@phis/support", name: null, note: "please", answer: "soon\u001b[2J", requestedBy: null, createdAt: "x", closedAt: null, flags: 0 };
    site.answers["POST /admin/addon-requests"] = () => ({ status: 201, body: view });
    site.answers["GET /admin/addon-requests"] = () => ({ body: { requests: [view] } });
    expect(await run("addon", "request", "--addon", "@phis/support", "--note", "please")).toBe(0);
    expect(sent()[0]).toEqual(["POST", "/admin/addon-requests", "", { addonId: "@phis/support", note: "please" }]);
    expect(await run("addon", "requests")).toBe(0);
    expect(out()).toContain("open");
    expect(out()).not.toContain("\u001b");
  });
});
