import { isPhiCmsAreaKey, PHI_CMS_AREA_KEYS } from "@phis/contracts/cms";
import {
  editPhisAreaModules,
  narrowPhisSiteTransferFile,
  patchPhisAreaNode,
  type PhisAreaRevertResult,
} from "@phis/contracts/site-transfer";

import type { PhisSiteCommand, PhisSiteInput } from "../command.mts";
import {
  cleanPhisText,
  memberCommand,
  openPhisSiteMember,
  PhisWriteUnknownError,
  printSafeJson,
  say,
} from "../member.mts";
import { PhisSiteRefusal } from "../refusal.mts";
import {
  exportSiteFile,
  formatPublishedTexts,
  publishPhisStep,
  readTextsByOthersFlag,
  runImport,
  type PhisPublished,
} from "../transfer.mts";

/**
 * The field of an `area set` patch that is a Widget's content and not its config, or null: the content of a
 * Widget that has some is written from the file's `content`, so a patch of that field would change nothing.
 */
function findContentPatch(
  area: { tree: Record<string, unknown>; content: Record<string, unknown> },
  node: string,
  patch: Record<string, unknown>,
): string | null {
  const widgets = Array.isArray(area.tree.contentWidgets) ? area.tree.contentWidgets as Array<Record<string, unknown> | null> : [];
  const binding = widgets.find((widget) => widget?.id === node)?.contentBinding as { sourceField?: unknown } | undefined;
  if (typeof binding?.sourceField !== "string" || !area.content[node]) return null;
  return Object.hasOwn(patch, binding.sourceField) ? binding.sourceField : null;
}

export function readAreaFlag(value: string) {
  const area = value.toLowerCase();
  if (!isPhiCmsAreaKey(area)) {
    throw new PhisSiteRefusal(`"${value}" is not an Area; the Areas are ${PHI_CMS_AREA_KEYS.join(", ")}.`);
  }
  return area;
}

const areaOf = (input: PhisSiteInput) => readAreaFlag(input.requireFlag("area"));

function edit<T>(work: () => T) {
  try {
    return work();
  } catch (error) {
    throw new PhisSiteRefusal((error as Error).message);
  }
}

export const PHIS_SITE_AREA_COMMANDS: readonly PhisSiteCommand[] = [
  memberCommand({
    name: "area show",
    usage: `phis-site area show --area <area>
  The Area's published Module selection and structure as JSON.`,
    flags: { area: "string" },
    async run(ctx, input) {
      const area = areaOf(input);
      const member = openPhisSiteMember(ctx, input);
      const file = await exportSiteFile(member, ["modules", "structure"]);
      printSafeJson(ctx, {
        site: member.target.key,
        area,
        modules: file.parts.modules?.areas[area] ?? null,
        structure: file.parts.structure?.areas[area] ?? null,
      });
    },
  }),
  memberCommand({
    name: "area modules",
    usage: `phis-site area modules --area <area> [--add <module id>]... [--remove <module id>]... [--publish] [--force]
  Lists the Modules the Area runs, or changes them and saves a Draft (published with --publish).`,
    flags: { area: "string", add: "list", remove: "list", publish: "boolean", force: "boolean" },
    async run(ctx, input) {
      const area = areaOf(input);
      const add = input.list("add").map((id) => id.trim()).filter(Boolean);
      const remove = input.list("remove").map((id) => id.trim()).filter(Boolean);
      const member = openPhisSiteMember(ctx, input);
      const file = await exportSiteFile(member, ["modules"]);
      const config = file.parts.modules?.areas[area]?.config;
      if (add.length === 0 && remove.length === 0) {
        const listed = (config?.modules as { runtimeModules?: unknown } | undefined)?.runtimeModules;
        const modules = Array.isArray(listed) ? listed.map(String) : [];
        if (input.json) return void printSafeJson(ctx, { site: member.target.key, area, modules });
        if (modules.length === 0) say(ctx, `The ${area} Area of ${member.target.key} runs no Module selection.`);
        for (const id of modules) say(ctx, id);
        return;
      }
      const edited = edit(() => editPhisAreaModules(config ?? { modules: { runtimeModules: [] } }, add, remove));
      return runImport(ctx, member, {
        file: narrowPhisSiteTransferFile(file, "modules", area, edited),
        parts: ["modules"],
        dryRun: false,
        publish: input.switch("publish"),
        force: input.switch("force"),
        ignoreModuleFingerprint: false,
      }, input.json);
    },
  }),
  memberCommand({
    name: "area set",
    usage: `phis-site area set --area <area> --node <id>|region:<root id> --config <json> [--dry-run] [--publish] [--force]
  Merges a JSON Merge Patch into the config of one node of the Area's published structure and saves a Draft.`,
    flags: { area: "string", node: "string", config: "string", "dry-run": "boolean", publish: "boolean", force: "boolean" },
    async run(ctx, input) {
      const area = areaOf(input);
      const node = input.requireFlag("node");
      let patch: unknown;
      try {
        patch = JSON.parse(input.requireFlag("config"));
      } catch (error) {
        throw new PhisSiteRefusal(`--config is not JSON: ${(error as Error).message}`);
      }
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        throw new PhisSiteRefusal("--config is a JSON object, merged into the node's config (RFC 7396).");
      }
      const member = openPhisSiteMember(ctx, input);
      const file = await exportSiteFile(member, ["structure"]);
      const current = file.parts.structure?.areas[area];
      if (!current) throw new PhisSiteRefusal(`The ${area} Area of ${member.target.key} has no published structure.`);
      const contentField = findContentPatch(current, node, patch as Record<string, unknown>);
      if (contentField) {
        throw new PhisSiteRefusal(`"${contentField}" of Widget ${node} is its content, which area set does not write. `
          + "Change it in the Builder or the Editor, or in the value of an export that you import.");
      }
      const tree = edit(() => patchPhisAreaNode(current.tree, node, patch as Record<string, unknown>));
      return runImport(ctx, member, {
        file: narrowPhisSiteTransferFile(file, "structure", area, tree),
        parts: ["structure"],
        dryRun: input.switch("dry-run"),
        publish: input.switch("publish"),
        force: input.switch("force"),
        ignoreModuleFingerprint: false,
      }, input.json);
    },
  }),
  memberCommand({
    name: "area revert",
    usage: `phis-site area revert --area <area> --revision <id> [--publish [--texts-by-others publish|keep]]
  Restores an earlier revision of the Area as its Working Draft, and publishes it with --publish. Publishing a
  structure also puts live every text of that tree that is not published yet, as a publish in the Builder does
  (phis area revert --publish on the Core host does not). Texts somebody else changed stop the publish and are
  listed; --texts-by-others publishes them or keeps them as drafts.`,
    flags: { area: "string", revision: "string", publish: "boolean", "texts-by-others": "string" },
    async run(ctx, input) {
      const area = areaOf(input);
      const revision = input.requireFlag("revision");
      if (!/^[1-9]\d*$/u.test(revision)) throw new PhisSiteRefusal("--revision is a revision id.");
      const publish = input.switch("publish");
      const choice = readTextsByOthersFlag(input.flag("texts-by-others"));
      if (choice && !publish) throw new PhisSiteRefusal("--texts-by-others belongs to --publish.");
      const member = openPhisSiteMember(ctx, input);
      if (publish) {
        ctx.err("Publishing a reverted structure also puts live every text of that tree that is not published yet, "
          + "as a publish in the Builder does.");
      }
      const { body: result } = await member.request<PhisAreaRevertResult>("/cms/revisions/restore", {
        method: "POST",
        json: { kind: "revert", area, revisionId: Number(revision) },
        look: "the Builder (is there a new Working Draft of the Area?)",
      });
      let published: PhisPublished | null = null;
      if (publish) {
        const modules = result.part === "modules";
        const scope = `${result.part}:${area}`;
        try {
          published = await publishPhisStep(ctx, member, {
            route: modules ? "/cms/area/modules/publish" : "/cms/area/publish",
            body: modules
              ? { area, revisionId: result.revisionId }
              : { area, ...result.sourcePreset, revisionId: result.revisionId, texts: "current" },
            place: scope,
          }, choice);
        } catch (error) {
          const preset = result.sourcePreset
            ? ` --preset ${result.sourcePreset.ownerModuleId}#${result.sourcePreset.presetKey}`
            : "";
          ctx.err(cleanPhisText(`Restored as Draft revision ${result.revisionId}; `
            + `${error instanceof PhisWriteUnknownError ? "whether it was published is unknown" : "it was not published"}. `
            + `Publish that Draft with phis-site publish --only ${scope} --revision ${result.revisionId}${preset}.`));
          throw error;
        }
      }
      if (input.json) {
        return void printSafeJson(ctx, {
          ...result,
          published: published !== null,
          ...(published ? { texts: published.texts, withdrawnTexts: published.withdrawnTexts, keptTexts: published.keptTexts } : {}),
        });
      }
      say(ctx, `Restored revision ${revision} of the ${area} Area (${result.part}) as revision ${result.revisionId}`
        + `${published ? `, published${formatPublishedTexts(published)}` : "; publish it in the Builder or run again with --publish"}.`);
    },
  }),
];
