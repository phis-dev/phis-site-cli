import { PHI_CMS_AREA_KEYS } from "@phis/contracts/cms";

import type { PhisSiteCommand } from "../command.mts";
import { memberCommand, openPhisSiteMember, printSafeJson, say, type PhisSiteMember } from "../member.mts";
import { PhisSiteRefusal } from "../refusal.mts";
import { readAreaFlag } from "./area.mts";

type StoredPage = {
  id: number;
  path: string | null;
  ownerModuleId: string | null;
  presetKey: string | null;
  publishedRevisionId: number | null;
  workingDraftRevisionId: number | null;
  tombstoned: boolean;
  updatedAt: string;
};

async function readPages(member: PhisSiteMember, area: string) {
  const { body } = await member.request<{ pages: StoredPage[] }>(`/cms/pages?area=${area}`);
  return body.pages.map((page) => ({ area, ...page }));
}

const describe = (page: StoredPage) => (page.ownerModuleId ? `preset ${page.presetKey} of ${page.ownerModuleId}` : page.path ?? "-");

export const PHIS_SITE_PAGE_COMMANDS: readonly PhisSiteCommand[] = [
  memberCommand({
    name: "page list",
    usage: `phis-site page list [--area <area>]
  The Pages the Site itself stores, in one Area or in all of them.`,
    flags: { area: "string" },
    async run(ctx, input) {
      const areas = input.flag("area") === undefined ? PHI_CMS_AREA_KEYS : [readAreaFlag(input.requireFlag("area"))];
      const member = openPhisSiteMember(ctx, input);
      const pages = [];
      for (const area of areas) pages.push(...await readPages(member, area));
      if (input.json) return void printSafeJson(ctx, { ok: true, action: "page.list", site: member.target.key, pages });
      if (pages.length === 0) say(ctx, `${member.target.key} stores no Page.`);
      for (const page of pages) {
        say(ctx, `${page.area}  ${describe(page)}  published ${page.publishedRevisionId ?? "-"}  draft ${page.workingDraftRevisionId ?? "-"}`
          + `${page.tombstoned ? "  tombstoned" : ""}  updated ${page.updatedAt}`);
      }
    },
  }),
  memberCommand({
    name: "page reset",
    usage: `phis-site page reset --area <area> --preset <preset key> [--module <module id>] [--force] [--dry-run]
  Takes a Module's Page back to its preset, live at once. Without --force it only says what would go; --dry-run
  wins over --force. A Page the Site made itself has no preset and is never deleted here.`,
    flags: { area: "string", preset: "string", module: "string", force: "boolean", "dry-run": "boolean" },
    async run(ctx, input) {
      const area = readAreaFlag(input.requireFlag("area"));
      const preset = input.requireFlag("preset");
      const moduleId = input.flag("module");
      const member = openPhisSiteMember(ctx, input);
      const matches = (await readPages(member, area)).filter((page) =>
        page.presetKey === preset && (moduleId === undefined || page.ownerModuleId === moduleId));
      const target = `preset "${preset}" in Area ${area} of ${member.target.key}`;
      if (matches.length === 0) throw new PhisSiteRefusal(`Nothing stored for ${target}; the preset is already live.`);
      if (matches.length > 1) {
        const found = matches.map((page) => `${page.ownerModuleId}/${page.presetKey}`).join(", ");
        throw new PhisSiteRefusal(`More than one stored Page matches ${target} (${found}); add --module <module id> to name one.`);
      }
      const page = matches[0]!;
      if (page.ownerModuleId == null || page.presetKey == null) {
        throw new PhisSiteRefusal(`The stored Page for ${target} is the Site's own: this command does not delete it.`);
      }
      const confirmed = input.switch("force") && !input.switch("dry-run");
      let deleted = false;
      if (confirmed) {
        const query = new URLSearchParams({ area, ownerModuleId: page.ownerModuleId, presetKey: page.presetKey });
        deleted = (await member.request<{ deleted: boolean }>(`/cms/page/override?${query}`, { method: "DELETE", look: "phis-site page list" })).body.deleted;
      }
      if (input.json) {
        return void printSafeJson(ctx, { ok: true, action: "page.reset", site: member.target.key, page, dryRun: !confirmed, deleted });
      }
      say(ctx, `${confirmed ? "Reset" : "Would reset"} ${describe(page)} (${area}) to its preset: published `
        + `${page.publishedRevisionId ?? "-"}, draft ${page.workingDraftRevisionId ?? "-"} go.`);
      if (!confirmed) say(ctx, "Nothing was changed; run again with --force to delete.");
    },
  }),
];
