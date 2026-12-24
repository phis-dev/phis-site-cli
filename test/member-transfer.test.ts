import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createPhiPresetCmsInstanceId } from "@phis/contracts/cms";
import { PHIS_SITE_IMPORT_PART_ROUTES, stringifyPhisSiteTransfer, type PhisSiteTransferParts } from "@phis/contracts/site-transfer";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTestHost, type TestHost } from "./harness.ts";
import {
  answerImports,
  createFakeSite,
  MODULES,
  PAGES,
  plan,
  result,
  SETTINGS,
  STRUCTURE,
  THEME,
  TOKEN,
  transferFile,
  TRANSLATIONS,
  type FakeSite,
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

describe("export", () => {
  it("asks for the parts and writes the file", async () => {
    site.answers["POST /cms/export"] = () => ({ body: { file: transferFile({ theme: THEME }) } });
    expect(await run("export", "--out", "out.json", "--parts", "theme", "--json")).toBe(0);
    expect(site.requests[0]).toMatchObject({ method: "POST", route: "/cms/export", json: { parts: ["theme"] } });
    expect(site.requests[0]!.headers).toMatchObject({
      "x-phis-token": "site-key-secret", "x-phis-member-token": TOKEN, "content-type": "application/json",
    });
    expect(JSON.parse(out())).toMatchObject({ action: "site.export", parts: ["theme"] });
    expect(readFileSync(path.join(host.dir, "out.json"), "utf8")).toBe(stringifyPhisSiteTransfer(transferFile({ theme: THEME })));
  });

  it("cuts the file to --only and asks only for those parts", async () => {
    site.answers["POST /cms/export"] = () => ({ body: { file: transferFile({ theme: THEME, pages: PAGES }) } });
    expect(await run("export", "--out", "out.json", "--only", "pages:public/about", "--only", "theme:main")).toBe(0);
    expect(site.requests[0]!.json).toEqual({ parts: ["theme", "pages"] });
    expect(Object.keys(JSON.parse(readFileSync(path.join(host.dir, "out.json"), "utf8")).parts).sort()).toEqual(["pages", "theme"]);
    expect(await run("export", "--out", "x.json", "--only", "pages:public/nope")).toBe(1);
    expect(existsSync(path.join(host.dir, "x.json"))).toBe(false);
  });
});

describe("import", () => {
  it("asks every route with a dry run before writing settings, Builder parts, translations", async () => {
    writeFile(everything);
    answerImports(site);
    expect(await run("import", "--file", "f.json", "--publish", "--force", "--json")).toBe(0);
    expect(site.requests.map((request) => [request.route, request.json.dryRun])).toEqual([
      ["/cms/import/settings", true], ["/cms/import/publish", true], ["/cms/import/translations", true],
      ["/cms/import/settings", false], ["/cms/import/publish", false], ["/cms/import/translations", false],
    ]);
    const builder = site.requests[4]!;
    expect(builder.json).toMatchObject({ parts: ["theme", "pages"], force: true, ignoreModuleFingerprint: false });
    expect(Object.keys(builder.json.file.parts)).toEqual(["theme", "pages"]);
    for (const request of site.requests) {
      expect(request.method).toBe("POST");
      for (const part of request.json.parts as (keyof typeof PHIS_SITE_IMPORT_PART_ROUTES)[]) {
        expect(`/api/site${request.route}`.replace("/publish", "")).toBe(PHIS_SITE_IMPORT_PART_ROUTES[part]);
      }
    }
    expect(JSON.parse(out())).toMatchObject({ translationsWritten: 3, parts: ["settings", "theme", "pages", "translations"] });
  });

  it("writes nothing when one route refuses", async () => {
    writeFile(everything);
    answerImports(site);
    site.answers["POST /cms/import/translations"] = (request) => ({
      body: plan(request, { ready: false, blockers: ["locale de is not offered"] }),
    });
    expect(await run("import", "--file", "f.json")).toBe(1);
    expect(site.requests.every((request) => request.json.dryRun)).toBe(true);
    expect(out()).toContain("BLOCKED: locale de is not offered");
    expect(host.err.join()).toContain("Nothing was written");
  });

  it("writes nothing when a route answers an error for a part", async () => {
    writeFile(everything);
    answerImports(site);
    site.answers["POST /cms/import"] = () => ({ status: 400, body: { error: "The settings part goes to /api/site/cms/import/settings." } });
    expect(await run("import", "--file", "f.json")).toBe(1);
    expect(site.requests.every((request) => request.json.dryRun)).toBe(true);
    expect(host.err.join()).toContain("goes to /api/site/cms/import/settings");
  });

  it("lists what stayed written when a later write fails", async () => {
    writeFile(everything);
    answerImports(site);
    const answer = site.answers["POST /cms/import"]!;
    site.answers["POST /cms/import"] = (request) => (request.json.dryRun ? answer(request) : {
      status: 409, body: { error: "A Draft appeared.", failedScope: "theme:main", applied: [] },
    });
    expect(await run("import", "--file", "f.json")).toBe(1);
    expect(out()).toContain("The import stopped");
    expect(out()).toContain("written   settings");
    expect(site.requests.filter((request) => !request.json.dryRun).map((request) => request.route))
      .toEqual(["/cms/import/settings", "/cms/import"]);
  });

  it("plans only with --dry-run, and refuses a part the file lacks or a file too large for the Site", async () => {
    writeFile(everything);
    answerImports(site);
    expect(await run("import", "--file", "f.json", "--dry-run", "--parts", "theme")).toBe(0);
    expect(site.requests).toHaveLength(1);
    expect(await run("import", "--file", "f.json", "--parts", "modules")).toBe(1);
    writeFile({ translations: { version: 1, entries: [{ ctx: "", msg: "x".repeat(11 * 1024 * 1024), translations: {} }] } });
    expect(await run("import", "--file", "f.json")).toBe(1);
    expect(host.err.join("\n")).toContain("phis-site export --only");
    expect(site.requests).toHaveLength(1);
  });
});

describe("content on no stored tree", () => {
  const owner = "@phis/shop/modules/orders";
  const scope = `pages:public@${owner}#list`;
  const nodeId = (nodeKey: string) =>
    createPhiPresetCmsInstanceId({ domain: "page", ownerModuleId: owner, presetKey: "list", nodeKey });
  const text = { storage: "text" as const, value: "Hello", published: true };
  const onPage = { instanceId: nodeId("heading"), area: "public", ownerModuleId: owner, presetKey: "list", ...text };
  const onShell = { instanceId: nodeId("logo"), area: "public", ...text };
  const parts = {
    theme: THEME,
    structure: { ...STRUCTURE, areas: {}, contents: [onShell] },
    pages: { ...PAGES, pages: [], contents: [onPage] },
  };

  it("goes to the Builder's import route with its part and is printed by Page", async () => {
    writeFile(parts);
    answerImports(site);
    const contents = [{ instanceId: onPage.instanceId, scope: scope as `pages:${string}@${string}#${string}`, action: "create" as const, published: true }];
    site.answers["POST /cms/import/publish"] = (request) => ({
      body: request.json.dryRun
        ? plan(request, { contents })
        : { ...result(request), contents, contentsApplied: [{ instanceId: onPage.instanceId, scope, published: true }] },
    });
    expect(await run("import", "--file", "f.json", "--publish")).toBe(0);
    expect(site.requests.map((request) => request.route)).toEqual(["/cms/import/publish", "/cms/import/publish"]);
    expect(site.requests[1]!.json.file.parts.pages.contents).toEqual([onPage]);
    expect(site.requests[1]!.json.file.parts.structure.contents).toEqual([onShell]);
    expect(out()).toContain(`${scope}: 1 content(s) on no stored tree  -> 1 published, 0 draft`);
  });

  it("is what --only takes by a Module Page's name", async () => {
    site.answers["POST /cms/export"] = () => ({ body: { file: transferFile(parts) } });
    expect(await run("export", "--out", "out.json", "--only", scope)).toBe(0);
    expect(site.requests[0]!.json).toEqual({ parts: ["pages"] });
    expect(JSON.parse(readFileSync(path.join(host.dir, "out.json"), "utf8")).parts.pages.contents).toEqual([onPage]);
  });

  it("is not found by a path, and the refusal says how it is named", async () => {
    site.answers["POST /cms/export"] = () => ({ body: { file: transferFile(parts) } });
    const hint = "A Page a Module ships, without a stored tree, is named pages:<area>@<module>#<preset>.";
    expect(await run("export", "--out", "x.json", "--only", "pages:public/list")).toBe(1);
    expect(err()).toContain(`The file holds no pages:public/list. ${hint}`);
    expect(await run("export", "--out", "x.json", "--only", `pages:public@${owner}#other`)).toBe(1);
    expect(err().split(hint)).toHaveLength(2);
  });
});

describe("publish", () => {
  it("publishes the named Drafts through the Builder's routes, in the import's order", async () => {
    site.answers["POST /cms/export"] = () => ({ body: { file: transferFile({ structure: STRUCTURE }) } });
    for (const route of ["theme", "area", "page", "navigation", "area/modules"]) {
      site.answers[`POST /cms/${route}/publish`] = () => ({ body: { revisionId: 4 } });
    }
    expect(await run("publish", "--only", "structure:public", "--only", "pages:app@@a/b/modules/c#list", "--only", "theme:main",
      "--only", "pages:public/about", "--only", "navigation:public:header", "--only", "modules:public")).toBe(0);
    expect(site.requests.slice(1).map((request) => [request.route, request.json])).toEqual([
      ["/cms/theme/publish", { key: "main" }],
      ["/cms/area/modules/publish", { area: "public" }],
      ["/cms/page/publish", { area: "app", ownerModuleId: "@a/b/modules/c", presetKey: "list", texts: "current" }],
      ["/cms/page/publish", { area: "public", path: "/about", texts: "current" }],
      ["/cms/area/publish", { area: "public", ownerModuleId: "@phis/ui/modules/core", presetKey: "shell", texts: "current" }],
      ["/cms/navigation/publish", { key: "public:header" }],
    ]);
  });

  it("names a revision only with one scope", async () => {
    site.answers["POST /cms/theme/publish"] = () => ({ body: { revisionId: 4 } });
    expect(await run("publish", "--only", "theme:main", "--revision", "4")).toBe(0);
    expect(site.requests[0]!.json).toEqual({ key: "main", revisionId: 4 });
    expect(await run("publish", "--only", "theme:main", "--only", "theme:b", "--revision", "4")).toBe(1);
    expect(site.requests).toHaveLength(1);
  });
});

describe("area", () => {
  beforeEach(() => {
    site.answers["POST /cms/export"] = () => ({ body: { file: transferFile({ modules: MODULES, structure: STRUCTURE }) } });
    answerImports(site);
  });

  it("shows and lists what an Area runs", async () => {
    expect(await run("area", "show", "--area", "public")).toBe(0);
    expect(site.requests[0]!.json).toEqual({ parts: ["modules", "structure"] });
    expect(JSON.parse(out())).toMatchObject({ area: "public", modules: MODULES.areas.public });
    host.out.length = 0;
    expect(await run("area", "modules", "--area", "public")).toBe(0);
    expect(out()).toBe("@phis/shop/modules/orders");
  });

  it("changes a Module selection through the import, published where asked", async () => {
    expect(await run("area", "modules", "--area", "public", "--add", "@phis/support/modules/tickets", "--publish")).toBe(0);
    expect(site.calls()).toEqual(["POST /cms/export", "POST /cms/import/publish", "POST /cms/import/publish"]);
    expect(site.requests[2]!.json.file.parts.modules.areas.public.config.modules.runtimeModules)
      .toEqual(["@phis/shop/modules/orders", "@phis/support/modules/tickets"]);
  });

  it("merges a patch into one node", async () => {
    expect(await run("area", "set", "--area", "public", "--node", "n1", "--config", "{\"a\":null,\"c\":3}", "--dry-run")).toBe(0);
    expect(site.calls()).toEqual(["POST /cms/export", "POST /cms/import"]);
    expect(site.requests[1]!.json.file.parts.structure.areas.public.tree.layoutNodes).toEqual([{ id: "n1", config: { b: 2, c: 3 } }]);
  });

  it("refuses to patch a Widget's content, which would change nothing", async () => {
    const tree = { layoutNodes: [], contentWidgets: [{ id: "w1", config: {}, contentBinding: { storage: "text", sourceField: "text" } }] };
    const content = { w1: { storage: "text" as const, value: "Live", published: true } };
    site.answers["POST /cms/export"] = () => ({
      body: { file: transferFile({ structure: { version: 2, areas: { public: { tree, content } }, contents: [] } }) },
    });
    expect(await run("area", "set", "--area", "public", "--node", "w1", "--config", "{\"text\":\"x\"}")).toBe(1);
    expect(site.calls()).toEqual(["POST /cms/export"]);
    expect(host.err.join("\n")).toMatch(/is its content, which area set does not write/u);
  });

  it("reverts and publishes the half the revision belongs to", async () => {
    site.answers["POST /cms/revisions/restore"] = () => ({
      body: { site: "acme", area: "public", part: "structure", restoredFromRevisionId: 3, revisionId: 9, published: false,
        sourcePreset: { ownerModuleId: "m", presetKey: "p" } },
    });
    site.answers["POST /cms/area/publish"] = () => ({ body: { revisionId: 9 } });
    expect(await run("area", "revert", "--area", "public", "--revision", "3", "--publish")).toBe(0);
    expect(site.requests.map((request) => [request.route, request.json])).toEqual([
      ["/cms/revisions/restore", { kind: "revert", area: "public", revisionId: 3 }],
      ["/cms/area/publish", { area: "public", ownerModuleId: "m", presetKey: "p", revisionId: 9, texts: "current" }],
    ]);
  });
});

describe("theme and page", () => {
  it("lists Themes and switches one with no open Draft", async () => {
    site.answers["POST /cms/export"] = () => ({ body: { file: transferFile({ theme: THEME }) } });
    expect(await run("theme", "list")).toBe(0);
    expect(site.requests[0]!.json).toEqual({ parts: ["theme"] });
    expect(out()).toContain("* main  Main");
    site.answers["GET /cms/theme"] = () => ({ body: { publishedRevisionId: 5, workingDraftRevisionId: null } });
    site.answers["POST /cms/theme/publish"] = () => ({ body: { key: "main", revisionId: 6 } });
    expect(await run("theme", "use", "--key", "main")).toBe(0);
    expect(site.requests[1]!.query).toBe("key=main");
    expect(site.requests[2]!.json).toEqual({ key: "main", revisionId: 5 });
    site.answers["GET /cms/theme"] = () => ({ body: { publishedRevisionId: 5, workingDraftRevisionId: 8 } });
    expect(await run("theme", "use", "--key", "main")).toBe(1);
    expect(site.calls().filter((call) => call === "POST /cms/theme/publish")).toHaveLength(1);
  });

  it("lists Pages and resets one only with --force", async () => {
    site.answers["GET /cms/pages"] = () => ({
      body: { pages: [{ id: 1, path: null, ownerModuleId: "@a/m", presetKey: "home", publishedRevisionId: 2, workingDraftRevisionId: null, tombstoned: false, updatedAt: "x" }] },
    });
    site.answers["DELETE /cms/page/override"] = () => ({ body: { deleted: true } });
    expect(await run("page", "list")).toBe(0);
    expect(site.requests.map((request) => request.query)).toContain("area=public");
    expect(await run("page", "reset", "--area", "public", "--preset", "home")).toBe(0);
    expect(site.calls()).not.toContain("DELETE /cms/page/override");
    expect(await run("page", "reset", "--area", "public", "--preset", "home", "--force")).toBe(0);
    const removal = site.requests.at(-1)!;
    expect(removal.method).toBe("DELETE");
    expect(Object.fromEntries(new URLSearchParams(removal.query))).toEqual({ area: "public", ownerModuleId: "@a/m", presetKey: "home" });
  });
});
