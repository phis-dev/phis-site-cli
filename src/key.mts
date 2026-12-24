import { PhisSiteRefusal } from "./refusal.mts";

/** The rule `phis site add` holds a new key to: it starts with a letter or digit and holds no `/`. */
const SITE_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

export function readPhisSiteHostKey(value: string) {
  const siteKey = value.trim().toLowerCase();
  if (!SITE_KEY_PATTERN.test(siteKey)) throw new PhisSiteRefusal(`Not a site key: ${value}.`);
  return siteKey;
}
