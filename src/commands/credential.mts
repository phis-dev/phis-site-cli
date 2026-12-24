import { createHash, randomBytes } from "node:crypto";
import path from "node:path";

import { PHIS_SITE_CREDENTIAL_FILE } from "@phis/contracts/site-host";

import type { PhisSiteCommand } from "../command.mts";
import { resolvePhisCommandSite } from "../host.mts";
import { writePhisSecretFile } from "../keys.mts";

export const PHIS_SITE_CREDENTIAL_COMMANDS: readonly PhisSiteCommand[] = [
  {
    name: "credential generate",
    usage: `phis-site credential generate [<key>] [--out <file>]
  Makes the Site's key on this host, 0600, into config/phis-site-credential (or <file>), and prints only its
  SHA-256, which the operator registers with phis site credential add on the Core host. An existing file is
  never replaced.`,
    flags: { out: "string" },
    maxArguments: 1,
    keyArgument: true,
    copy: "host",
    async run(ctx, input) {
      const out = input.flag("out");
      // With --out no Site has to be found: the key may be made before anything else is there.
      const file = out
        ? path.resolve(ctx.cwd, out)
        : path.join(resolvePhisCommandSite(ctx, input).root, PHIS_SITE_CREDENTIAL_FILE);
      // The form `phis` gives a key, so a leaked one is recognisable as what it is.
      const secret = `phisk_${randomBytes(32).toString("base64url")}`;
      writePhisSecretFile(file, secret);
      const sha256 = createHash("sha256").update(secret, "utf8").digest("hex");
      if (input.json) {
        ctx.out(JSON.stringify({ ok: true, action: "credential.generate", file, sha256 }));
        return;
      }
      ctx.out(`Wrote a new key to ${file} (0600). Its SHA-256, for the Core host:`);
      ctx.out(sha256);
      ctx.out(`  On the Core host: phis site credential add --site <site key> --sha256 ${sha256} [--label <text>]`);
    },
  },
];
