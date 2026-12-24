import { writeFileSync } from "node:fs";
import path from "node:path";

import { createPhisCoreClient } from "../src/http.mts";
import { readPhisSiteKeyFile } from "../src/keys.mts";
import { readPhisSiteApiBaseUrl } from "../src/site-access.mts";

/** The Core a Site's own files name, without the version rule, for tests of single steps. */
export function coreOf(siteRoot: string, siteKey = "acme") {
  return async () => createPhisCoreClient({
    apiBaseUrl: readPhisSiteApiBaseUrl(siteRoot),
    siteKey,
    siteToken: readPhisSiteKeyFile(siteRoot),
    version: "test",
    fetch,
  });
}

/** `config/site-runtime.json` and the Site's key (0600) of a test Site. */
export function writeSiteAccess(siteRoot: string, apiBaseUrl: string, key = "tok-test") {
  writeFileSync(path.join(siteRoot, "config", "site-runtime.json"), JSON.stringify({ phis: { apiBaseUrl } }));
  writeFileSync(path.join(siteRoot, "config", "phis-site-credential"), key, { mode: 0o600 });
}
