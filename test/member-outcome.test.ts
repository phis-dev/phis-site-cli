import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { PhiBaseRole } from "@phis/contracts/access";
import { PhiMemberTokenScope as Scope } from "@phis/contracts/member-token";
import { stringifyPhisSiteTransfer, type PhisSiteTransferParts } from "@phis/contracts/site-transfer";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PHIS_SITE_ANSWER_TIMEOUT_MS } from "../src/member.mts";
import { PHIS_UPLOAD_PART_TIMEOUT_MS } from "../src/uploads.mts";
import { createTestHost, type TestHost } from "./harness.ts";
import {
  answerImports,
  createFakeSite,
  doorTimeout,
  drop,
  PAGES,
  SETTINGS,
  STRUCTURE,
  textsByOthers,
  THEME,
  transferFile,
  TRANSLATIONS,
  type FakeSite,
  type SiteRequest,
} from "./site-fake.ts";

let host: TestHost;
let site: FakeSite;
beforeEach(async () => {
  host = await createTestHost();
  host.ctx.cwd = host.dir;
  site = createFakeSite(host);
});
afterEach(async () => { await host.close(); });

const out = () => host.out.join("\n");
const err = () => host.err.join("\n");
const run = (...argv: string[]) => host.run(...argv, "--site", "acme");
const writeFile = (parts: PhisSiteTransferParts) =>
  writeFileSync(path.join(host.dir, "f.json"), stringifyPhisSiteTransfer(transferFile(parts)));
const everything = { settings: SETTINGS, theme: THEME, pages: PAGES, translations: TRANSLATIONS };

/** The dry runs answer; the write of one route does what `write` says. */
function failWrite(route: string, write: (request: SiteRequest) => { status?: number; body?: unknown }) {
  answerImports(site);
  const answer = site.answers[`POST ${route}`]!;
  site.answers[`POST ${route}`] = (request) => (request.json.dryRun ? answer(request) : write(request));
}

describe("an import whose write has no answer", () => {
  it.each([
    ["the door's 504", () => doorTimeout()],
    ["a 500 without Core's shape", () => ({ status: 500, body: null })],
    ["a lost connection", () => drop()],
  ])("says unknown after %s, lists what was written and claims nothing", async (_name, write) => {
    writeFile(everything);
    failWrite("/cms/import", write);
    expect(await run("import", "--file", "f.json")).toBe(1);
    expect(out()).toContain("Outcome unknown for POST /api/site/cms/import");
    expect(out()).toContain("may still be writing");
    expect(out()).toContain("written   settings (revision 7), live");
    expect(out()).toContain("unknown   theme, pages (/api/site/cms/import)");
    expect(out()).toContain("not sent  translations (/api/site/cms/import/translations)");
    expect(out() + err()).not.toContain("Nothing stayed written");
    expect(out() + err()).not.toContain("restart");
  });

  it("does not say nothing was written when the first write is the unknown one", async () => {
    writeFile({ translations: TRANSLATIONS });
    failWrite("/cms/import/translations", () => doorTimeout());
    expect(await run("import", "--file", "f.json", "--json")).toBe(1);
    expect(JSON.parse(out())).toMatchObject({ outcome: "unknown", applied: [], unknown: { parts: ["translations"] } });
    expect(out()).not.toContain("Nothing stayed written");
  });

  it("says nothing stayed written after Core's own refusal of the first write", async () => {
    writeFile({ theme: THEME });
    failWrite("/cms/import", () => ({ status: 409, body: { error: "A Draft appeared." } }));
    expect(await run("import", "--file", "f.json")).toBe(1);
    expect(out()).toContain("Nothing stayed written.");
  });

  it("lists the earlier writes where the Site is gone before the next call", async () => {
    writeFile(everything);
    failWrite("/cms/import", () => drop("connect ECONNREFUSED 127.0.0.1:52001"));
    expect(await run("import", "--file", "f.json")).toBe(1);
    expect(out()).toContain("written   settings (revision 7), live");
    expect(out()).not.toContain("unknown   ");
    expect(out()).toContain("not sent  theme, pages (/api/site/cms/import)");
  });

  it("reports --json per route with the publish that was asked", async () => {
    writeFile(everything);
    answerImports(site);
    expect(await run("import", "--file", "f.json", "--publish", "--json")).toBe(0);
    const report = JSON.parse(out());
    expect(report.publish).toBe(true);
    expect(report.routes.map((entry: { route: string; publish: boolean }) => [entry.route, entry.publish])).toEqual([
      ["/api/site/cms/import/settings", false],
      ["/api/site/cms/import/publish", true],
      ["/api/site/cms/import/translations", false],
    ]);
  });
});

describe("waiting", () => {
  it("never waits longer than Node's own header limit allows, and says when it gave up", async () => {
    expect(PHIS_SITE_ANSWER_TIMEOUT_MS).toBeLessThanOrEqual(290_000);
    expect(PHIS_UPLOAD_PART_TIMEOUT_MS).toBeLessThanOrEqual(290_000);
    host.ctx.fetch = async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); };
    expect(await run("addon", "command", "--addon", "@phis/shop", "--command", "a.b")).toBe(1);
    expect(err()).toContain("phis-site itself stopped waiting for the answer after 290 s");
    expect(err()).toContain("Outcome unknown");
    expect(err()).not.toContain("restart");
  });
});

describe("translation slices", () => {
  const entry = (index: number) => ({ hash: `h${index}`, ctx: "", msg: `m${index}`, translation: "x" });
  const answer = (request: SiteRequest) => ({
    body: {
      store: "acme", locale: "de", dryRun: request.json.dryRun,
      counts: { created: 0, written: 1, replaced: 0, sourceReplaced: 0, unchanged: 0, kept: 0, refused: 0 },
      created: [], refused: [], kept: [], sourceReplaced: [],
    },
  });
  beforeEach(() => {
    const entries = Array.from({ length: 401 }, (_, index) => entry(index));
    writeFileSync(path.join(host.dir, "t.json"), JSON.stringify({ version: 1, store: "acme", locale: "de", entries }));
  });

  it.each([["the door's 504", () => doorTimeout()], ["a lost connection", () => drop()]])(
    "after %s names the written, the unknown and the unsent ones",
    async (_name, failure) => {
      let writes = 0;
      site.answers["PATCH /editor/translations"] = (request) =>
        (!request.json.dryRun && (writes += 1) === 2 ? failure() : answer(request));
      expect(await run("translations", "import", "--file", "t.json")).toBe(1);
      expect(err()).toContain("The first 200 translations were written (1 of 3 calls).");
      expect(err()).toContain("Unknown whether translations 201 to 400 (call 2 of 3) were written.");
      expect(err()).toContain("Not sent: the last 1 translations.");
      expect(err()).toContain("Outcome unknown for PATCH /api/site/editor/translations");
      expect(err()).not.toContain("restart");
    },
  );
});

describe("publish", () => {
  const published = { revisionId: 4, contents: [{}, {}], withdrawnContents: [{}] };
  const page = (...more: string[]) => run("publish", "--only", "pages:public/about", ...more);

  it("says what is live after a stop, and what is in doubt", async () => {
    site.answers["POST /cms/theme/publish"] = () => ({ body: { revisionId: 3 } });
    site.answers["POST /cms/page/publish"] = () => doorTimeout();
    expect(await run("publish", "--only", "theme:main", "--only", "pages:public/about", "--only", "navigation:public:header")).toBe(1);
    expect(err()).toContain("Stopped at pages:public/about, which may or may not be live. Published before it: theme:main. "
      + "Not sent: navigation:public:header.");
  });

  it("prints the counts of texts", async () => {
    site.answers["POST /cms/page/publish"] = () => ({ body: published });
    expect(await page()).toBe(0);
    expect(out()).toContain("2 text(s) published, 1 withdrawn text(s) stay offline");
  });

  it("lists the texts by others and publishes nothing without the flag", async () => {
    site.answers["POST /cms/page/publish"] = () =>
      textsByOthers([{ contentId: 5, versionId: 9, preview: "<p>Hi\u001b[2J\nthere</p>", name: "Bo\u0007" }]);
    expect(await page()).toBe(1);
    expect(err()).toContain("w5  Bo , 2026-12-20T10:00:00.000Z: Hi [2J there");
    expect(err()).not.toContain("<p>");
    expect(err()).not.toContain("\u001b");
    expect(err()).toContain("--texts-by-others publish");
    expect(site.requests).toHaveLength(1);
  });

  it.each([
    ["publish", { confirmedVersionIds: [9] }, ""],
    ["keep", { withheldContentIds: [5] }, ", 1 text(s) by others stay drafts"],
  ])("--texts-by-others %s answers for the listed versions", async (choice, body, note) => {
    site.answers["POST /cms/page/publish"] = (request) =>
      (request.json.confirmedVersionIds || request.json.withheldContentIds
        ? { body: published } : textsByOthers([{ contentId: 5, versionId: 9 }]));
    expect(await page("--texts-by-others", choice)).toBe(0);
    expect(site.requests[1]!.json).toEqual({ area: "public", path: "/about", texts: "current", ...body });
    expect(out()).toContain(`1 withdrawn text(s) stay offline${note}.`);
  });

  it("does not confirm a list that changed in between", async () => {
    let asked = 0;
    site.answers["POST /cms/page/publish"] = () => textsByOthers([{ contentId: 5, versionId: (asked += 1) + 8 }]);
    expect(await page("--texts-by-others", "publish")).toBe(1);
    expect(site.requests).toHaveLength(2);
    expect(err()).toContain("changed in the meantime");
  });

  it("names Read where a structure's shell cannot be read", async () => {
    site.scopes = Scope.Structure | Scope.Publish | Scope.Content;
    expect(await run("publish", "--only", "structure:public")).toBe(1);
    expect(err()).toContain("lacks the scope(s) Read");
  });

  it("area revert --publish says first that texts go live, and names the line that finishes it", async () => {
    site.answers["POST /cms/revisions/restore"] = () => {
      expect(err()).toContain("also puts live every text");
      return { body: { site: "acme", area: "public", part: "structure", restoredFromRevisionId: 3, revisionId: 9,
        published: false, sourcePreset: { ownerModuleId: "m", presetKey: "p" } } };
    };
    site.answers["POST /cms/area/publish"] = () => textsByOthers([{ contentId: 5, versionId: 9 }]);
    expect(await run("area", "revert", "--area", "public", "--revision", "3", "--publish")).toBe(1);
    expect(err()).toContain("w5  Bo");
    expect(err()).toContain("phis-site publish --only structure:public --revision 9 --preset m#p");
    site.answers["POST /cms/area/publish"] = (request) =>
      (request.json.withheldContentIds ? { body: published } : textsByOthers([{ contentId: 5, versionId: 9 }]));
    expect(await run("area", "revert", "--area", "public", "--revision", "3", "--publish", "--texts-by-others", "keep")).toBe(0);
    expect(out()).toContain("published: 2 text(s) published");
  });

  it("reads the shells without a Read refusal where the scope is there", async () => {
    site.answers["POST /cms/export"] = () => ({ body: { file: transferFile({ structure: STRUCTURE }) } });
    site.answers["POST /cms/area/publish"] = () => ({ body: published });
    site.scopes = Scope.Read | Scope.Structure | Scope.Publish | Scope.Content;
    expect(await run("publish", "--only", "structure:public")).toBe(0);
  });
});

describe("media import that stops", () => {
  const asset = { id: 812, originalName: "a.png", contentType: "image/png", bytes: 3, folderId: 5 };
  beforeEach(() => {
    writeFileSync(path.join(host.dir, "a.png"), "png");
    writeFileSync(path.join(host.dir, "b.png"), "png2");
    writeFileSync(path.join(host.dir, "c.png"), "png33");
    site.answers["GET /media/folders"] = () => ({ body: { folders: [] } });
    site.answers["POST /media/folders"] = () => ({ body: { folder: { id: 5, parentId: null, name: "Voice" } } });
    site.answers["POST /media/uploads/init"] = () => ({
      body: { token: "up", plan: { kind: "proxy-stream", url: "/api/site/media/uploads/up", method: "PUT" },
        finalizeUrl: "/api/site/media/uploads/up/finalize", reportUrl: "/api/site/media/uploads/up/report" },
    });
    site.answers["PUT /media/uploads/up"] = () => ({ body: {} });
  });
  const importAll = (...more: string[]) =>
    run("media", "import", "--file", "a.png", "--file", "b.png", "--file", "c.png", "--folder", "Voice", ...more);
  function secondFinalize(second: () => { status?: number; body?: unknown }) {
    let calls = 0;
    site.answers["POST /media/uploads/up/finalize"] = () => ((calls += 1) === 1 ? { body: { asset } } : second());
  }

  it("prints the files done before a finalize with an unknown outcome", async () => {
    secondFinalize(() => doorTimeout());
    expect(await importAll()).toBe(1);
    expect(out()).toMatch(/created\s+812\s+a\.png/u);
    expect(out()).toContain("Made folder(s) \"Voice\"");
    expect(out()).not.toContain("refused");
    expect(err()).toContain("Stopped at b.png, which may or may not be in the library. Not tried: c.png.");
    expect(err()).toContain("Outcome unknown for POST /api/site/media/uploads/up/finalize");
  });

  it("does so with --json where the token ends half way", async () => {
    secondFinalize(() => ({ status: 401, body: { error: "The member token has expired.", code: "member_token_expired" } }));
    expect(await importAll("--json")).toBe(1);
    expect(JSON.parse(out())).toMatchObject({
      ok: false, files: [{ assetId: 812 }], madeFolders: ["Voice"], stoppedAt: "b.png", notTried: ["c.png"],
    });
    expect(err()).toContain("expired");
  });
});

describe("cdn publish run again", () => {
  const bytes = Buffer.from("release");
  const file = (extra: object = {}) => ({
    key: "tool/1.0/tool.deb", sizeBytes: bytes.length, contentType: "application/octet-stream",
    sha256: createHash("sha256").update(bytes).digest("hex"), url: "https://cdn.test/x", publishedAt: "x",
    storage: "cdn", os: 1, arch: 0, state: "offered", ...extra,
  });
  const list = (entry: object) => ({
    body: { cdn: null, files: [entry], total: 1, page: 1, pageSize: 200 },
  });
  const publish = () => run("cdn", "publish", "--name", "tool", "--version", "1.0", "--file", "tool.deb");
  beforeEach(() => { writeFileSync(path.join(host.dir, "tool.deb"), bytes); });

  it("is done where the key holds these bytes, and an error where it holds others", async () => {
    site.answers["POST /admin/cdn/uploads"] = () => ({ status: 409, body: { error: "key_taken", message: "published already" } });
    site.answers["GET /admin/cdn"] = () => list(file());
    expect(await publish()).toBe(0);
    expect(out()).toContain("already with these bytes");
    site.answers["GET /admin/cdn"] = () => list(file({ sha256: "0".repeat(64) }));
    expect(await publish()).toBe(1);
    expect(err()).toContain("key_taken");
  });

  it("waits for the upload an earlier run completed", async () => {
    const state = (extra: object) => ({ token: "tok", state: "hashing", key: "tool/1.0/tool.deb", file: null, ...extra });
    let asked = 0;
    site.answers["POST /admin/cdn/uploads"] = () => ({ status: 409, body: { error: "busy", message: "open elsewhere", token: "tok" } });
    site.answers["GET /admin/cdn/uploads/tok"] = () => ({ body: (asked += 1) < 2 ? state({}) : state({ state: "published", file: file() }) });
    expect(await publish()).toBe(0);
    expect(out()).toContain("already with these bytes");
  });

  it("says unknown where the completion has no answer", async () => {
    site.answers["POST /admin/cdn/uploads"] = () => ({ body: { token: "tok", partCount: 1, partSizeBytes: 1 << 24, uploaded: [1], heartbeatIntervalMs: 1000 } });
    site.answers["POST /admin/cdn/uploads/tok/complete"] = () => doorTimeout();
    expect(await publish()).toBe(1);
    expect(err()).toContain("Outcome unknown");
    expect(err()).toContain("run the same command again");
  });
});

describe("people and requests", () => {
  const row = (id: number, email: string) => ({ id, email });

  it("finds an address beyond the first 100 matches", async () => {
    site.answers["GET /admin/users"] = (request) => {
      const query = new URLSearchParams(request.query);
      if (query.has("userId")) return { body: { user: { id: 201, email: "a@acme.test", firstName: "A", lastName: "B", companyName: "", roleTags: [] } } };
      const page = Number(query.get("page"));
      return { body: { rows: [page === 2 ? row(201, "a@acme.test") : row(1, "aa@acme.test")], total: 101, page, pageSize: 100 } };
    };
    site.answers["PUT /admin/users"] = () => ({ status: 403, body: { error: "Only the operator grants this.", code: "whatever" } });
    expect(await run("role", "set", "--user", "a@acme.test", "--roles", "admin")).toBe(1);
    expect(err()).toContain("Only the operator grants this.");
    expect(site.requests.at(-1)!.json.userId).toBe(201);
  });

  it("ends Core's refusal with the one period it brought", async () => {
    site.answers["GET /grants/standing"] = () => ({ status: 403, body: { error: "A member token cannot do that." } });
    expect(await run("grant", "show", "--user", "7")).toBe(1);
    expect(err()).toContain("A member token cannot do that.");
    expect(err()).not.toContain("..");
  });

  it("names the Core roles of a standing", async () => {
    site.answers["GET /grants/standing"] = () => ({
      body: {
        standing: {
          coreRoles: { flags: PhiBaseRole.Author | PhiBaseRole.Publisher, origins: [
            { flags: PhiBaseRole.Publisher, origin: { kind: "personal" } },
            { flags: PhiBaseRole.Author, origin: { kind: "team", groupId: 3, groupName: "Desk" } },
          ] },
          ladders: [],
        },
      },
    });
    expect(await run("grant", "show", "--user", "7")).toBe(0);
    expect(out()).toContain("Core roles publisher  own grant");
    expect(out()).toContain("Core roles author  through Team Desk (#3)");
  });

  it("tells a caller without the member list to use the user id", async () => {
    site.answers["GET /admin/users"] = () => ({ status: 403, body: { error: "Forbidden." } });
    expect(await run("grant", "show", "--user", "a@acme.test")).toBe(1);
    expect(err()).toContain("--user <id>");
  });

  it("withdraws an Add-on request with the Settings scope", async () => {
    site.answers["DELETE /admin/addon-requests"] = () => ({ body: { ok: true } });
    expect(await run("addon", "request", "withdraw", "--id", "r1")).toBe(0);
    expect(site.requests[0]).toMatchObject({ method: "DELETE", route: "/admin/addon-requests", query: "id=r1" });
    expect(out()).toContain("Withdrew request r1.");
    site.scopes = Scope.Read;
    expect(await run("addon", "request", "withdraw", "--id", "r1")).toBe(1);
    expect(err()).toContain("lacks the scope(s) Settings");
  });
});
