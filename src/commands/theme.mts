import type { PhisSiteCommand } from "../command.mts";
import { memberCommand, openPhisSiteMember, printSafeJson, say } from "../member.mts";
import { PhisSiteRefusal } from "../refusal.mts";
import { exportSiteFile } from "../transfer.mts";

type ThemeState = { publishedRevisionId: number | null; workingDraftRevisionId: number | null };

export const PHIS_SITE_THEME_COMMANDS: readonly PhisSiteCommand[] = [
  memberCommand({
    name: "theme list",
    usage: `phis-site theme list
  The Site's stored, published Themes and which one is live.`,
    async run(ctx, input) {
      const member = openPhisSiteMember(ctx, input);
      const file = await exportSiteFile(member, ["theme"]);
      const part = file.parts.theme;
      const themes = Object.entries(part?.themes ?? {}).map(([key, entry]) => ({ key, label: entry.label, live: key === part?.live }));
      if (input.json) return void printSafeJson(ctx, { site: member.target.key, live: part?.live ?? null, themes });
      if (themes.length === 0) say(ctx, `${member.target.key} stores no published Theme.`);
      for (const theme of themes) say(ctx, `${theme.live ? "*" : " "} ${theme.key}${theme.label ? `  ${theme.label}` : ""}`);
    },
  }),
  memberCommand({
    name: "theme use",
    usage: `phis-site theme use --key <theme key>
  Makes a stored Theme the Site's live one by publishing its published revision again. Refused while that
  Theme has an open Working Draft.`,
    flags: { key: "string" },
    async run(ctx, input) {
      const key = input.requireFlag("key").toLowerCase();
      const member = openPhisSiteMember(ctx, input);
      const { body: theme } = await member.request<ThemeState>(`/cms/theme?key=${encodeURIComponent(key)}`);
      if (theme.publishedRevisionId == null) throw new PhisSiteRefusal(`The Site has no published Theme "${key}".`);
      if (theme.workingDraftRevisionId != null) {
        throw new PhisSiteRefusal(
          `Theme "${key}" has an open Working Draft (revision ${theme.workingDraftRevisionId}); publish or discard it in the Builder first.`,
        );
      }
      const { body } = await member.request<{ key: string; revisionId: number }>("/cms/theme/publish", {
        method: "POST",
        json: { key, revisionId: theme.publishedRevisionId },
        look: "phis-site theme list",
      });
      const result = { site: member.target.key, key: body.key, revisionId: body.revisionId };
      if (input.json) return void printSafeJson(ctx, result);
      say(ctx, `${result.site} now shows Theme "${result.key}" (revision ${result.revisionId}).`);
    },
  }),
];
