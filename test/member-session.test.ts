import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { PhiMemberTokenScope as Scope } from "@phis/contracts/member-token";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTestHost, installPackage, type TestHost } from "./harness.ts";
import { createFakeSite, refuseScope, TOKEN, transferFile, STRUCTURE } from "./site-fake.ts";

let host: TestHost;
beforeEach(async () => { host = await createTestHost(); });
afterEach(async () => { await host.close(); });

const tokenFile = () => path.join(host.root, "config", "phis-member-token");
const out = () => host.out.join("\n");
const err = () => host.err.join("\n");
const run = (...argv: string[]) => host.run(...argv, "--site", "acme");

const self = {
  site: "acme", userId: 7, email: "a@acme.test", roleTags: ["builder"],
  view: { id: "1", label: "agent\u001b[31m", scopeFlags: Scope.Read | Scope.Structure, flags: 0, createdAt: "2026-12-01", expiresAt: "2027-01-01", lastUsedAt: null, lastUsedAddress: null },
};

describe("token", () => {
  it("stores the token from standard input, 0600, without asking the Site or showing it", async () => {
    const site = createFakeSite(host, { token: false });
    host.ctx.stdin = Readable.from([`${TOKEN}\n`]);
    expect(await run("token", "set")).toBe(0);
    expect(readFileSync(tokenFile(), "utf8")).toBe(TOKEN);
    expect(statSync(tokenFile()).mode & 0o777).toBe(0o600);
    expect(out() + err()).not.toContain(TOKEN);
    expect(site.requests).toEqual([]);
  });

  it("refuses what is no token without quoting it, and reads --file", async () => {
    createFakeSite(host, { token: false });
    host.ctx.stdin = Readable.from(["hunter2"]);
    expect(await run("token", "set")).toBe(1);
    expect(err()).not.toContain("hunter2");
    writeFileSync(path.join(host.dir, "t"), TOKEN);
    expect(await run("token", "set", "--file", path.join(host.dir, "t"))).toBe(0);
    expect(existsSync(tokenFile())).toBe(true);
  });

  it("shows whose it is with both keys, and the server's text without control characters", async () => {
    const site = createFakeSite(host);
    site.answers["GET /token"] = () => ({ body: self });
    expect(await run("token", "show")).toBe(0);
    expect(site.requests[0]!.url).toBe("http://127.0.0.1:52001/api/site/token");
    expect(site.requests[0]!.headers).toMatchObject({ "x-phis-token": "site-key-secret", "x-phis-member-token": TOKEN });
    expect(out()).toContain("scopes   Read, Structure");
    expect(out()).not.toContain("\u001b");
    expect(out() + err()).not.toContain(TOKEN);
  });

  it("revokes first and keeps the file where that fails", async () => {
    const site = createFakeSite(host);
    site.answers["DELETE /token"] = () => ({ status: 401, body: { error: "The member token has expired.", code: "member_token_expired" } });
    expect(await run("token", "remove", "--revoke")).toBe(1);
    expect(err()).toContain("expired");
    expect(err()).toContain("phis-site token set");
    expect(existsSync(tokenFile())).toBe(true);
    site.answers["DELETE /token"] = () => ({ body: { ok: true } });
    expect(await run("token", "remove", "--revoke")).toBe(0);
    expect(site.calls()).toEqual(["DELETE /token", "DELETE /token"]);
    expect(existsSync(tokenFile())).toBe(false);
  });
});

describe("every member command", () => {
  it("names the port and phis-site restart where the Site does not run, and asks once", async () => {
    createFakeSite(host);
    let calls = 0;
    host.ctx.fetch = async () => { calls += 1; throw new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") }); };
    expect(await run("addon", "list")).toBe(1);
    expect(err()).toContain("127.0.0.1:52001");
    expect(err()).toContain("phis-site restart");
    expect(calls).toBe(1);
  });

  it("refuses a copy of another Major.Minor before any request", async () => {
    const site = createFakeSite(host);
    installPackage(host.root, "@phis/ui", "0.19.0");
    expect(await run("member", "list")).toBe(1);
    expect(err()).toContain("Major.Minor");
    expect(site.requests).toEqual([]);
  });

  const refusals: [string[], string, number][] = [
    [["export", "--out", "f.json"], "POST /cms/export", Scope.Read],
    [["area", "modules", "--area", "public"], "POST /cms/export", Scope.Read],
    [["theme", "use", "--key", "main"], "GET /cms/theme", Scope.Read],
    [["page", "list", "--area", "public"], "GET /cms/pages", Scope.Read],
    [["publish", "--only", "theme:main"], "POST /cms/theme/publish", Scope.Structure | Scope.Publish],
    [["translations", "status"], "GET /editor/translations", Scope.Read],
    [["member", "list"], "GET /admin/users", Scope.Members],
    [["role", "set", "--user", "7", "--roles", "none"], "GET /admin/users", Scope.Members],
    [["grant", "show", "--user", "7"], "GET /grants/standing", Scope.Members],
    [["locale", "list"], "GET /admin/locales", Scope.Settings],
    [["addon", "config", "--addon", "@phis/shop"], "GET /addons/%40phis/shop/settings", Scope.Settings],
    [["addon", "request", "--addon", "@phis/shop"], "POST /admin/addon-requests", Scope.Settings],
    [["cdn", "list"], "GET /admin/cdn", Scope.Read],
    [["media", "import", "--file", "site/a.png"], "POST /media/uploads/init", Scope.Media],
  ];
  it.each(refusals)("%j names the missing scope", async (argv, key, needed) => {
    const site = createFakeSite(host);
    host.ctx.cwd = host.dir;
    writeFileSync(path.join(host.dir, "sites", "a.png"), "png");
    const line = argv.map((word) => (word === "site/a.png" ? "sites/a.png" : word));
    refuseScope(site, key, needed, Scope.Content);
    expect(await run(...line)).toBe(1);
    const lacking = Object.entries(Scope).filter(([, bit]) => (needed & bit) !== 0).map(([name]) => name).join(", ");
    expect(err()).toContain(`lacks the scope(s) ${lacking}`);
    expect(err()).toContain("(it has Content)");
  });

  it("import names the missing scope on a dry run", async () => {
    const site = createFakeSite(host);
    writeFileSync(path.join(host.dir, "f.json"), JSON.stringify(transferFile({ structure: STRUCTURE })));
    refuseScope(site, "POST /cms/import", Scope.Structure);
    expect(await run("import", "--file", path.join(host.dir, "f.json"))).toBe(1);
    expect(err()).toContain("lacks the scope(s) Structure");
  });
});

describe("a machine without a host file", () => {
  const url = "http://127.0.0.1:3000";
  const flags = () => ["--site", "acme", "--path", host.root];
  beforeEach(() => { rmSync(path.join(host.dir, "etc", "sites", "acme.json")); });

  it("reaches the Site at --url with both keys", async () => {
    const site = createFakeSite(host);
    site.answers[`GET ${url}/api/site/token`] = () => ({ body: self });
    expect(await host.run("token", "show", ...flags(), "--url", url)).toBe(0);
    expect(site.requests[0]!.headers).toMatchObject({ "x-phis-token": "site-key-secret", "x-phis-member-token": TOKEN });
    site.answers[`DELETE ${url}/api/site/token`] = () => ({ body: { ok: true } });
    expect(await host.run("token", "remove", "--revoke", ...flags(), "--url", `${url}/`)).toBe(0);
    expect(existsSync(tokenFile())).toBe(false);
  });

  it("names both ways out without --url, and sends nothing", async () => {
    const site = createFakeSite(host);
    expect(await host.run("token", "show", ...flags())).toBe(1);
    expect(err()).toContain("phis site config host --key acme");
    expect(err()).toContain("--url http://127.0.0.1:<port>");
    expect(await host.run("token", "remove", "--revoke", ...flags())).toBe(1);
    expect(existsSync(tokenFile())).toBe(true);
    expect(site.requests).toEqual([]);
  });

  it("sends nothing over plain http to another machine", async () => {
    const site = createFakeSite(host);
    expect(await host.run("token", "show", ...flags(), "--url", "http://dev.example.test")).toBe(1);
    expect(err()).toContain("http on this host only");
    expect(site.requests).toEqual([]);
    site.answers["GET https://dev.example.test/api/site/token"] = () => ({ body: self });
    expect(await host.run("token", "show", ...flags(), "--url", "https://dev.example.test")).toBe(0);
  });

  it("names the address where nothing answers, and no restart", async () => {
    createFakeSite(host);
    host.ctx.fetch = async () => { throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 127.0.0.1:3000") }); };
    expect(await host.run("addon", "list", ...flags(), "--url", url)).toBe(1);
    expect(err()).toContain(`does not answer at ${url}`);
    expect(err()).not.toContain("restart");
  });

  it("stores and removes a token without any address", async () => {
    const site = createFakeSite(host, { token: false });
    host.ctx.stdin = Readable.from([TOKEN]);
    expect(await host.run("token", "set", ...flags())).toBe(0);
    expect(await host.run("token", "remove", ...flags())).toBe(0);
    expect(site.requests).toEqual([]);
  });
});
