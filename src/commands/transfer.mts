import {
  isPhisSiteTransferScopeName,
  listPhisSiteTransferParts,
  pickPhisSiteTransferScopes,
  PHIS_SITE_TRANSFER_PARTS,
  type PhisSiteTransferPart,
  type PhisSiteTransferScopeName,
} from "@phis/contracts/site-transfer";

import type { PhisSiteCommand, PhisSiteInput } from "../command.mts";
import {
  cleanPhisText,
  memberCommand,
  openPhisSiteMember,
  PhisWriteUnknownError,
  printSafeJson,
  say,
  type PhisSiteMember,
} from "../member.mts";
import { PhisSiteRefusal } from "../refusal.mts";
import {
  exportSiteFile,
  formatPublishedTexts,
  publishPhisStep,
  readTextsByOthersFlag,
  readTransferFileFrom,
  readTransferParts,
  runImport,
  writeTransferFile,
  type PhisPublished,
} from "../transfer.mts";

function readScopes(input: PhisSiteInput): PhisSiteTransferScopeName[] {
  return input.list("only").map((value) => {
    const scope = value.trim();
    if (!isPhisSiteTransferScopeName(scope)) {
      throw new PhisSiteRefusal(`"${scope}" is not a scope name; see the scopes a plan names (pages:public/about, theme:main, ...).`);
    }
    return scope;
  });
}

/** A Page a Module ships may hold texts and no tree of its own, and then no path finds it in a file. */
function withModulePageForm(refusal: string, only: readonly PhisSiteTransferScopeName[]) {
  const byPath = only.some((scope) => /^pages:[^/@]+\//u.test(scope) && refusal === `The file holds no ${scope}.`);
  return byPath ? `${refusal} A Page a Module ships, without a stored tree, is named pages:<area>@<module>#<preset>.` : refusal;
}

const kindOf = (scope: string) => scope.slice(0, scope.indexOf(":")) as PhisSiteTransferPart;

type PublishStep = { scope: PhisSiteTransferScopeName; route: string; body: Record<string, unknown> };

function splitPagePath(scope: string) {
  const key = scope.slice("pages:".length);
  const mark = key.search(/[/@]/u);
  const area = key.slice(0, mark);
  if (key[mark] === "@") {
    const hash = key.indexOf("#", mark);
    return { area, ownerModuleId: key.slice(mark + 1, hash), presetKey: key.slice(hash + 1) };
  }
  return { area, path: `/${key.slice(mark).replace(/^\/+|\/+$/gu, "")}` };
}

/** `--preset <module id>#<preset key>`: the shell of a structure Draft. */
function readPreset(value: string) {
  const hash = value.indexOf("#");
  if (hash <= 0 || hash === value.length - 1) throw new PhisSiteRefusal("--preset is <module id>#<preset key>.");
  return { ownerModuleId: value.slice(0, hash), presetKey: value.slice(hash + 1) };
}

/** The shell each Area's published structure stands on, which publishing its Draft names. */
async function readShells(member: PhisSiteMember) {
  const file = await exportSiteFile(member, ["structure"]);
  return (area: string) => {
    const preset = file.parts.structure?.areas[area]?.tree.sourcePreset as { ownerModuleId?: unknown; presetKey?: unknown } | undefined;
    if (typeof preset?.ownerModuleId !== "string" || typeof preset.presetKey !== "string") {
      throw new PhisSiteRefusal(`The ${area} Area has no published structure to name its shell from; pass --preset.`);
    }
    return { ownerModuleId: preset.ownerModuleId, presetKey: preset.presetKey };
  };
}

export const PHIS_SITE_TRANSFER_COMMANDS: readonly PhisSiteCommand[] = [
  memberCommand({
    name: "export",
    usage: `phis-site export --out <file.json> [--parts <part,...>] [--only <scope>]...
  The Site's published Builder state as a transfer file. Parts: ${PHIS_SITE_TRANSFER_PARTS.join(", ")};
  without --parts all but settings. --only cuts the file down to single things, e.g.
  pages:public/about or theme:main (repeatable). Text and images written on Module Pages or on a header and
  footer the Site never saved travel with the pages and structure parts; --only pages:<area>@<module>#<preset>
  and structure:<area> name them.`,
    flags: { out: "string", parts: "string", only: "list" },
    async run(ctx, input) {
      const out = input.requireFlag("out");
      const only = readScopes(input);
      let parts = readTransferParts(input.flag("parts"));
      // Without --parts, only what the named scopes need is asked for.
      if (!parts && only.length > 0) parts = PHIS_SITE_TRANSFER_PARTS.filter((part) => only.some((scope) => kindOf(scope) === part));
      const member = openPhisSiteMember(ctx, input);
      let file = await exportSiteFile(member, parts);
      if (only.length > 0) {
        try {
          file = pickPhisSiteTransferScopes(file, only);
        } catch (error) {
          throw new PhisSiteRefusal(withModulePageForm((error as Error).message, only));
        }
      }
      const written = writeTransferFile(ctx, out, file);
      const answer = {
        ok: true,
        action: "site.export",
        site: member.target.key,
        file: written.path,
        bytes: written.bytes,
        parts: listPhisSiteTransferParts(file),
        modulePackages: file.modulePackages.packages.length,
        references: { assets: Object.keys(file.references.assets).length, pages: Object.keys(file.references.pages).length },
      };
      if (input.json) return void printSafeJson(ctx, answer);
      say(ctx, `Wrote ${written.path} (${written.bytes} bytes): ${answer.parts.join(", ")} of ${member.target.key}.`);
    },
  }),
  memberCommand({
    name: "import",
    usage: `phis-site import --file <file.json> [--parts <part,...>] [--dry-run] [--publish] [--force]
                [--ignore-module-fingerprint]
  Writes a transfer file as Working Drafts, or published with --publish (settings and translations are live at
  once). Every part is planned first; if one is refused nothing is written. --force writes over open Drafts.
  --ignore-module-fingerprint skips the refusal of a file whose Module packages differ from the Site's, the
  refusal where no host has reported a release (no_build_report) and, then, the "Module not built" check;
  the Site's own validation of Widget configs still runs.`,
    flags: {
      file: "string",
      parts: "string",
      "dry-run": "boolean",
      publish: "boolean",
      force: "boolean",
      "ignore-module-fingerprint": "boolean",
    },
    async run(ctx, input) {
      const file = readTransferFileFrom(ctx, input.requireFlag("file"));
      const parts = readTransferParts(input.flag("parts"));
      const member = openPhisSiteMember(ctx, input);
      return runImport(ctx, member, {
        file,
        parts,
        dryRun: input.switch("dry-run"),
        publish: input.switch("publish"),
        force: input.switch("force"),
        ignoreModuleFingerprint: input.switch("ignore-module-fingerprint"),
      }, input.json);
    },
  }),
  memberCommand({
    name: "publish",
    usage: `phis-site publish --only <scope>... [--revision <id>] [--preset <module id>#<preset key>]
                 [--texts-by-others publish|keep]
  Publishes the open Working Drafts of the named scopes (theme:, modules:, structure:, pages:, navigation:),
  e.g. those an import wrote, as a publish in the Builder does: a Page or structure goes live with every text
  of its tree that is not published yet. --revision names the revision (one scope only); --preset the shell of
  a structure Draft where it differs from the published one (without it the shells are read, which also needs
  the Read scope). Texts somebody else changed stop a publish and are listed; --texts-by-others publishes them
  or keeps them as drafts. Publishing a Theme makes it the live one.`,
    flags: { only: "list", revision: "string", preset: "string", "texts-by-others": "string" },
    async run(ctx, input) {
      const only = readScopes(input);
      if (only.length === 0) throw new PhisSiteRefusal("Name what to publish with --only <scope>.");
      const revision = input.flag("revision");
      if (revision !== undefined && (only.length !== 1 || !/^[1-9]\d*$/u.test(revision))) {
        throw new PhisSiteRefusal("--revision is a revision id and goes with exactly one --only.");
      }
      const preset = input.flag("preset");
      if (preset !== undefined && only.filter((scope) => kindOf(scope) === "structure" as PhisSiteTransferPart).length !== 1) {
        throw new PhisSiteRefusal("--preset goes with exactly one structure: scope.");
      }
      const choice = readTextsByOthersFlag(input.flag("texts-by-others"));
      const member = openPhisSiteMember(ctx, input);
      const revisionId = revision === undefined ? {} : { revisionId: Number(revision) };
      const shells = !preset && only.some((scope) => scope.startsWith("structure:")) ? await readShells(member) : null;
      const order = ["theme", "modules", "pages", "structure", "navigation"];
      const steps: PublishStep[] = [...only]
        .sort((left, right) => order.indexOf(kindOf(left)) - order.indexOf(kindOf(right)))
        .map((scope) => {
          const key = scope.slice(scope.indexOf(":") + 1);
          switch (scope.slice(0, scope.indexOf(":"))) {
            case "theme": return { scope, route: "/cms/theme/publish", body: { key, ...revisionId } };
            case "modules": return { scope, route: "/cms/area/modules/publish", body: { area: key, ...revisionId } };
            case "navigation": return { scope, route: "/cms/navigation/publish", body: { key, ...revisionId } };
            case "structure": return {
              scope,
              route: "/cms/area/publish",
              body: { area: key, ...(preset ? readPreset(preset) : shells!(key)), texts: "current", ...revisionId },
            };
            default: return { scope, route: "/cms/page/publish", body: { ...splitPagePath(scope), texts: "current", ...revisionId } };
          }
        });
      const published: ({ scope: string } & PhisPublished)[] = [];
      for (const [index, step] of steps.entries()) {
        try {
          published.push({ scope: step.scope, ...await publishPhisStep(ctx, member, { ...step, place: step.scope }, choice) });
        } catch (error) {
          const unknown = error instanceof PhisWriteUnknownError;
          const notSent = steps.slice(index + 1).map((rest) => rest.scope);
          if (input.json) {
            printSafeJson(ctx, {
              ok: false, action: "publish", site: member.target.key, published,
              stoppedAt: { scope: step.scope, outcome: unknown ? "unknown" : "failed", error: cleanPhisText((error as Error).message) },
              notSent,
            });
          }
          ctx.err(`Stopped at ${step.scope}${unknown ? ", which may or may not be live" : ""}. Published before it: `
            + `${published.map((entry) => entry.scope).join(", ") || "nothing"}.${notSent.length ? ` Not sent: ${notSent.join(", ")}.` : ""}`);
          throw error;
        }
      }
      if (input.json) return void printSafeJson(ctx, { ok: true, action: "publish", site: member.target.key, published });
      for (const entry of published) say(ctx, `Published ${entry.scope} (revision ${entry.revisionId ?? "?"})${formatPublishedTexts(entry)}.`);
    },
  }),
];
