declare const __PHIS_SITE_CLI_VERSION__: string | undefined;

/** Written into the bundle by `scripts/build.mjs`; run from source (tests), it says so. */
export const PHIS_SITE_CLI_VERSION: string =
  typeof __PHIS_SITE_CLI_VERSION__ === "string" ? __PHIS_SITE_CLI_VERSION__ : "0.0.0-source";
