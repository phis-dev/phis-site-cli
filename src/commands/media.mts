import type { PhisSiteCommand } from "../command.mts";
import {
  importMediaFile,
  parseImportFolder,
  readImportText,
  resolveImportFolder,
  type PhisImportFolder,
  type PhisImportItem,
} from "../media-import.mts";
import { cleanPhisText, memberCommand, openPhisSiteMember, PhisWriteUnknownError, printSafeJson, say } from "../member.mts";
import { PhisSiteRefusal } from "../refusal.mts";
import { openLocalFile, type PhisLocalFile } from "../uploads.mts";

function formatReport(items: readonly PhisImportItem[]) {
  const rows = items.map((item) => [
    item.status,
    item.assetId === null ? "-" : String(item.assetId),
    item.file,
    item.contentType ?? "-",
    item.bytes === null ? "-" : String(item.bytes),
    item.folder ? (item.folder.path.length > 0 ? item.folder.path.join("/") : `#${item.folder.id}`) : "-",
  ]);
  const header = ["STATUS", "ASSET", "FILE", "TYPE", "BYTES", "FOLDER"];
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column]!.length)));
  const line = (cells: readonly string[]) => cells.map((cell, column) => cell.padEnd(widths[column]!)).join("  ").trimEnd();
  const lines = [line(header), ...rows.map(line)];
  for (const item of items) {
    if (item.status === "refused") lines.push(`  ${item.file}: refused (${item.reason}): ${item.detail}`);
    else if (item.detail) lines.push(`  ${item.file}: ${item.detail}`);
  }
  return lines;
}

export const PHIS_SITE_MEDIA_COMMANDS: readonly PhisSiteCommand[] = [
  memberCommand({
    name: "media import",
    usage: `phis-site media import --file <path>... [--folder <path>|<id>] [--alt <text>] [--title <text>]
  Puts local files into the Site's Media library. --folder is a Folder id or a path from the root, made where
  missing; --alt and --title apply to every new file. Exit code 1 where a file was refused.`,
    flags: { file: "list", folder: "string", alt: "string", title: "string" },
    async run(ctx, input) {
      const files = input.list("file");
      if (files.length === 0) throw new PhisSiteRefusal("Name at least one file with --file <path>.");
      const folderFlag = input.flag("folder");
      const wanted = folderFlag === undefined ? null : parseImportFolder(folderFlag);
      const alt = readImportText(input.flag("alt"), "alt");
      const title = readImportText(input.flag("title"), "title");

      // Every file is opened before anything is sent: nothing goes while one of them cannot be read.
      const locals: PhisLocalFile[] = [];
      const problems: string[] = [];
      for (const file of new Set(files)) {
        try {
          locals.push(await openLocalFile(ctx, file));
        } catch (error) {
          problems.push((error as Error).message);
        }
      }
      if (new Set(files).size !== files.length) problems.push("A file is named twice.");
      if (problems.length > 0) throw new PhisSiteRefusal(`Nothing was imported:\n${problems.map((line) => `  - ${line}`).join("\n")}`);

      const member = openPhisSiteMember(ctx, input);
      const made = (folder: PhisImportFolder) =>
        `Made folder(s) ${folder.created.map((name) => `"${name}"`).join(", ")} in ${member.target.key}.`;
      const folder: PhisImportFolder | null = wanted === null
        ? null
        : "id" in wanted
          ? { id: wanted.id, path: [], created: [] }
          : await resolveImportFolder(member, wanted.path, (partial) => ctx.err(cleanPhisText(made(partial))));
      const items: PhisImportItem[] = [];
      for (const [index, local] of locals.entries()) {
        try {
          items.push(await importMediaFile(ctx, member, { local, folder, alt, title }));
        } catch (error) {
          // The ids of what is in the library by now are said before the error.
          const notTried = locals.slice(index + 1).map((rest) => rest.file);
          if (input.json) {
            printSafeJson(ctx, {
              ok: false, action: "media.import", site: member.target.key, files: items,
              madeFolders: folder?.created ?? [], stoppedAt: local.file, notTried,
            });
          } else {
            if (folder?.created.length) say(ctx, made(folder));
            if (items.length > 0) for (const line of formatReport(items)) say(ctx, line);
          }
          ctx.err(cleanPhisText(`Stopped at ${local.file}${error instanceof PhisWriteUnknownError ? ", which may or may not be in the library" : ""}.`
            + (notTried.length > 0 ? ` Not tried: ${notTried.join(", ")}.` : "")));
          throw error;
        }
      }

      if (input.json) printSafeJson(ctx, items);
      else {
        if (folder?.created.length) say(ctx, made(folder));
        for (const line of formatReport(items)) say(ctx, line);
      }
      return items.some((item) => item.status === "refused") ? 1 : 0;
    },
  }),
];
