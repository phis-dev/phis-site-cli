import { chmodSync, readFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const packageJson = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const outfile = path.join(root, "dist", "phis-site.mjs");

// One file without a runtime dependency: the copy on the host must run where the Site's node_modules are
// broken or absent. `@phis/contracts` (constants, validators, types) is inlined like everything else.
await build({
  entryPoints: [path.join(root, "src", "phis-site.mts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  define: { __PHIS_SITE_CLI_VERSION__: JSON.stringify(packageJson.version) },
  logLevel: "info",
});

chmodSync(outfile, 0o755);
