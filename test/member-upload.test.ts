import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { PHIS_MEDIA_UPLOAD_PART_SIZE_BYTES } from "@phis/contracts/media";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTestHost, type TestHost } from "./harness.ts";
import { createFakeSite, TOKEN, type FakeSite } from "./site-fake.ts";

const PART = PHIS_MEDIA_UPLOAD_PART_SIZE_BYTES;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const big = Buffer.alloc(PART + 3, 7);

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

describe("cdn", () => {
  const file = {
    key: "tool/1.0/tool_amd64.deb", sizeBytes: big.length, contentType: "application/octet-stream", sha256: "f".repeat(64),
    url: "https://cdn.test/tool/1.0/tool_amd64.deb", publishedAt: "x", storage: "cdn", os: 1, arch: 1, state: "offered",
    origin: { kind: "upload", addonId: null, actorUserId: 1, sourceUrl: null },
  };
  const state = (extra: object) => ({
    token: "tok", state: "pending", key: file.key, partSizeBytes: PART, partCount: 2, uploaded: [] as number[],
    expiresAt: "x", heartbeatIntervalMs: 20_000, file: null, error: null, ...extra,
  });

  beforeEach(() => {
    writeFileSync(path.join(host.dir, "tool_amd64.deb"), big);
    let asked = 0;
    site.answers["POST /admin/cdn/uploads"] = () => ({ status: 201, body: state({}) });
    site.answers["PUT /admin/cdn/uploads/tok/parts/1"] = () => ({ body: {} });
    site.answers["PUT /admin/cdn/uploads/tok/parts/2"] = () => ({ body: {} });
    site.answers["POST /admin/cdn/uploads/tok/complete"] = () => ({ status: 202, body: state({ state: "hashing" }) });
    site.answers["GET /admin/cdn/uploads/tok"] = () => ({ body: (asked += 1) < 2 ? state({ state: "hashing" }) : state({ state: "published", file }) });
  });
  const publish = () => run("cdn", "publish", "--name", "tool", "--version", "1.0", "--file", "tool_amd64.deb");

  it("sends each part with its digest, completes and waits for Core", async () => {
    expect(await publish()).toBe(0);
    expect(site.calls()).toEqual([
      "POST /admin/cdn/uploads", "PUT /admin/cdn/uploads/tok/parts/1", "PUT /admin/cdn/uploads/tok/parts/2",
      "POST /admin/cdn/uploads/tok/complete", "GET /admin/cdn/uploads/tok", "GET /admin/cdn/uploads/tok",
    ]);
    expect(site.requests[0]!.json).toEqual({
      name: "tool", version: "1.0", fileName: "tool_amd64.deb", sizeBytes: big.length, os: 1, arch: 1,
      partSha256: [sha(big.subarray(0, PART)), sha(big.subarray(PART))],
    });
    expect(site.requests[1]!.blob!.length).toBe(PART);
    expect(site.requests[2]!.blob!.length).toBe(3);
    expect(site.requests[1]!.headers).toMatchObject({ "content-type": "application/octet-stream", "x-phis-member-token": TOKEN });
    expect(out()).toContain("Published tool/1.0/tool_amd64.deb");
  });

  it("leaves a failed part for the next run, which sends only what is missing", async () => {
    site.answers["PUT /admin/cdn/uploads/tok/parts/2"] = () => ({ status: 502, body: { error: "bucket down" } });
    expect(await publish()).toBe(1);
    expect(host.err.join()).toContain("Run the same command again");
    expect(site.calls()).not.toContain("POST /admin/cdn/uploads/tok/complete");
    site.requests.length = 0;
    site.answers["POST /admin/cdn/uploads"] = () => ({ status: 200, body: state({ uploaded: [1] }) });
    site.answers["PUT /admin/cdn/uploads/tok/parts/2"] = () => ({ body: {} });
    expect(await publish()).toBe(0);
    expect(site.calls().filter((call) => call.startsWith("PUT"))).toEqual(["PUT /admin/cdn/uploads/tok/parts/2"]);
  });

  it("lists and withdraws", async () => {
    site.answers["GET /admin/cdn"] = () => ({ body: { cdn: { publicBaseUrl: "https://cdn.test", profileKey: "p", flags: 0, importHosts: [] }, files: [file], total: 1, page: 1, pageSize: 200 } });
    site.answers["POST /admin/cdn/files/tool/1.0/tool_amd64.deb/withdraw"] = () => ({ body: { file, flags: 0 } });
    expect(await run("cdn", "list", "--withdrawn")).toBe(0);
    expect(site.requests[0]!.query).toBe("state=all&access=all&sort=name&dir=asc&pageSize=200&page=1");
    expect(await run("cdn", "withdraw", "--key", file.key)).toBe(0);
    expect(site.requests[1]).toMatchObject({ method: "POST", route: "/admin/cdn/files/tool/1.0/tool_amd64.deb/withdraw" });
  });
});

describe("media import", () => {
  const asset = { id: 812, originalName: "a.png", contentType: "image/png", bytes: 3, folderId: 5 };
  const init = (plan: object, extra: object = {}) => ({
    token: "up", plan, finalizeUrl: "/api/site/media/uploads/up/finalize", reportUrl: "/api/site/media/uploads/up/report", ...extra,
  });

  beforeEach(() => {
    writeFileSync(path.join(host.dir, "a.png"), "png");
    site.answers["GET /media/folders"] = () => ({ body: { folders: [{ id: 1, parentId: null, name: "Products" }] } });
    site.answers["POST /media/folders"] = () => ({ body: { folder: { id: 5, parentId: 1, name: "Voice" } } });
    site.answers["POST /media/uploads/init"] = () => ({ body: init({ kind: "proxy-stream", url: "/api/site/media/uploads/up", method: "PUT" }) });
    site.answers["PUT /media/uploads/up"] = () => ({ body: { status: "uploaded" } });
    site.answers["POST /media/uploads/up/finalize"] = () => ({ body: { asset } });
    site.answers["PATCH /media/812"] = () => ({ body: { asset } });
  });

  it("resolves the folder, sends through the Site and sets the texts", async () => {
    expect(await run("media", "import", "--file", "a.png", "--folder", "products/Voice", "--alt", "A", "--json")).toBe(0);
    expect(site.calls()).toEqual([
      "GET /media/folders", "POST /media/folders", "POST /media/uploads/init", "PUT /media/uploads/up",
      "POST /media/uploads/up/finalize", "PATCH /media/812",
    ]);
    expect(site.requests[1]!.form).toEqual({ name: "Voice", parentId: "1" });
    expect(site.requests[2]!.json).toEqual({ filename: "a.png", contentType: "image/png", size: 3, folderId: 5, sha256: sha(Buffer.from("png")) });
    expect(site.requests[3]!.blob!.toString()).toBe("png");
    expect(site.requests[4]!.json).toEqual({});
    expect(site.requests[5]!.json).toEqual({ altText: "A" });
    expect(JSON.parse(out())).toMatchObject([{ status: "created", assetId: 812, folder: { id: 5, path: ["Products", "Voice"] } }]);
  });

  it("answers bytes already there as existing", async () => {
    site.answers["POST /media/uploads/up/finalize"] = () => ({ status: 409, body: { error: "media_asset_exists", asset } });
    expect(await run("media", "import", "--file", "a.png", "--alt", "A")).toBe(0);
    expect(out()).toContain("existing");
    expect(site.calls()).not.toContain("PATCH /media/812");
  });

  it("sends the parts of a multipart plan to the signed addresses without any key, resuming the stored ones", async () => {
    writeFileSync(path.join(host.dir, "big.bin"), big);
    site.answers["POST /media/uploads/init"] = () => ({
      body: init(
        { kind: "multipart-put", method: "PUT", uploadId: "u1", partSizeBytes: PART, parts: [{ partNumber: 2, url: "https://s3.test/b?part=2", headers: { "x-amz": "1" } }] },
        { uploaded: [{ partNumber: 1, eTag: "\"one\"" }] },
      ),
    });
    site.answers["PUT https://s3.test/b"] = () => ({ headers: { etag: "\"two\"" } });
    expect(await run("media", "import", "--file", "big.bin")).toBe(0);
    expect(site.requests[0]!.json.partSha256).toEqual([sha(big.subarray(0, PART)), sha(big.subarray(PART))]);
    const part = site.requests[1]!;
    expect(part.url).toBe("https://s3.test/b?part=2");
    expect(part.headers).toEqual({ "x-amz": "1" });
    expect(part.blob!.length).toBe(3);
    expect(site.requests[2]!.json).toEqual({ completion: { uploadId: "u1", parts: [{ partNumber: 1, eTag: "\"one\"" }, { partNumber: 2, eTag: "\"two\"" }] } });
  });

  it("reports an interrupted part, goes on with the next file and exits 1", async () => {
    writeFileSync(path.join(host.dir, "big.bin"), big);
    site.answers["POST /media/uploads/init"] = (request) => ({
      body: request.json.filename === "big.bin"
        ? init({ kind: "multipart-put", method: "PUT", uploadId: "u1", partSizeBytes: PART, parts: [{ partNumber: 1, url: "https://s3.test/b" }] })
        : init({ kind: "presigned-put", url: "https://s3.test/a?sig=secret", method: "PUT", headers: {} }),
    });
    site.answers["PUT https://s3.test/b"] = () => ({ status: 503 });
    site.answers["PUT https://s3.test/a"] = () => ({});
    site.answers["POST /media/uploads/up/report"] = () => ({ body: {} });
    expect(await run("media", "import", "--file", "big.bin", "--file", "a.png")).toBe(1);
    expect(site.requests.find((request) => request.route === "/media/uploads/up/report")!.json).toEqual({ reason: "interrupted" });
    expect(out()).toMatch(/refused[\s\S]*created/u);
    expect(out() + host.err.join()).not.toContain("sig=secret");
  });

  it("sends nothing while one file cannot be read, and never follows an address outside its uploads", async () => {
    expect(await run("media", "import", "--file", "a.png", "--file", "nope")).toBe(1);
    expect(site.requests).toEqual([]);
    site.answers["POST /media/uploads/init"] = () => ({ body: init({ kind: "proxy-stream", url: "https://evil.test/x", method: "PUT" }) });
    expect(await run("media", "import", "--file", "a.png")).toBe(1);
    expect(site.calls()).toEqual(["POST /media/uploads/init"]);
  });
});
