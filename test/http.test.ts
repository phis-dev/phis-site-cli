import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createPhisCoreClient, createPhisSiteClient, PhisHttpError, PhisUnreachableError } from "../src/http.mts";

let server: Server;
let port: number;
const seen: { url: string; headers: IncomingHttpHeaders }[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    seen.push({ url: request.url!, headers: request.headers });
    if (request.url!.endsWith("/moved")) {
      response.writeHead(302, { location: "/elsewhere" });
      return response.end();
    }
    // Never answered: the request has arrived, and only the caller's clock ends it.
    if (request.url!.endsWith("/silent")) return;
    response.statusCode = request.url!.endsWith("/refused") ? 403 : 200;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(response.statusCode === 403 ? { error: "No.", code: "member_token_scope" } : { ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});
afterAll(() => new Promise<void>((resolve) => {
  server.close(() => resolve());
  server.closeAllConnections();
}));

const site = () => createPhisSiteClient({ port, siteToken: "site-secret", memberToken: "member-secret", version: "1", fetch });

describe("the two HTTP clients", () => {
  it("speaks to Core with the Site's key and names the Site", async () => {
    const core = createPhisCoreClient({ apiBaseUrl: `http://127.0.0.1:${port}/`, siteKey: "acme", siteToken: "site-secret", version: "1", fetch });
    await core.request("/api/v1/site");
    expect(seen.at(-1)!.url).toBe("/api/v1/site");
    expect(seen.at(-1)!.headers).toMatchObject({ "x-phis-token": "site-secret", "x-phis-site-key": "acme" });
    expect(seen.at(-1)!.headers["x-phis-member-token"]).toBeUndefined();
  });

  it("speaks to the Site under /api/site with the member's token and the Site's key, and sets no X-Forwarded-For", async () => {
    await site().request("/cms/export", { method: "POST", json: {} });
    expect(seen.at(-1)!.url).toBe("/api/site/cms/export");
    expect(seen.at(-1)!.headers).toMatchObject({ "x-phis-token": "site-secret", "x-phis-member-token": "member-secret" });
    expect(seen.at(-1)!.headers["x-forwarded-for"]).toBeUndefined();
  });

  it("carries the answer's code and no key in a refusal", async () => {
    const error = await site().request("/refused").catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(PhisHttpError);
    expect((error as PhisHttpError).code).toBe("member_token_scope");
    expect((error as Error).message).toBe("The Site answered 403 on /refused: No.");
  });

  it("follows no redirect and says when nobody answers", async () => {
    await expect(site().request("/moved")).rejects.toBeInstanceOf(PhisUnreachableError);
    expect(seen.map((entry) => entry.url)).not.toContain("/elsewhere");
    await expect(createPhisSiteClient({ port: 1, siteToken: "s", version: "1", fetch }).request("/x")).rejects.toThrow(/not reachable/u);
  });

  it("says whether an unanswered request left this process and whether its own clock ended it", async () => {
    const failure = (promise: Promise<unknown>) => promise.then(() => null, (error: PhisUnreachableError) => error);
    // A port that was just free: nobody listens there.
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const free = (closed.address() as { port: number }).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const refused = await failure(createPhisSiteClient({ port: free, siteToken: "s", version: "1", fetch }).request("/x"));
    expect(refused).toMatchObject({ sent: false, timedOut: false });
    const late = await failure(site().request("/silent", { method: "POST", json: {}, timeoutMs: 200 }));
    expect(seen.at(-1)!.url).toBe("/api/site/silent");
    expect(late).toMatchObject({ sent: true, timedOut: true });
    expect(late!.message).toMatch(/^The Site at .* is not reachable: /u);
    const dropped = await failure(createPhisSiteClient({
      port, siteToken: "s", version: "1",
      fetch: async () => { throw new TypeError("fetch failed", { cause: new Error("other side closed") }); },
    }).request("/x"));
    expect(dropped).toMatchObject({ sent: true, timedOut: false });
  });
});
