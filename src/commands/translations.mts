import { readFileSync, writeFileSync } from "node:fs";

import type {
  PhiTranslationExchangeFile,
  PhiTranslationImportResult,
  PhiTranslationStatus,
} from "@phis/contracts/site-transfer";

import type { PhisSiteCommand } from "../command.mts";
import type { PhisSiteContext } from "../context.mts";
import {
  cleanPhisText,
  memberCommand,
  openPhisSiteMember,
  PHIS_SITE_ANSWER_TIMEOUT_MS,
  PhisWriteUnknownError,
  printSafeJson,
  resolveFromCwd,
  say,
  stringifyPhisSafeJson,
  type PhisSiteMember,
} from "../member.mts";
import { PhisSiteRefusal } from "../refusal.mts";

/** What the Site's route takes in one call; a longer file is sent in slices of this many. */
export const PHIS_SITE_TRANSLATION_SLICE = 200;

const ROUTE = "/editor/translations";

function readExchangeFile(ctx: PhisSiteContext, file: string): PhiTranslationExchangeFile {
  let parsed: Partial<PhiTranslationExchangeFile>;
  try {
    parsed = JSON.parse(readFileSync(resolveFromCwd(ctx, file), "utf8")) as Partial<PhiTranslationExchangeFile>;
  } catch (error) {
    throw new PhisSiteRefusal(`Could not read ${file}: ${cleanPhisText((error as Error).message)}`);
  }
  if (!parsed || typeof parsed.store !== "string" || typeof parsed.locale !== "string" || !Array.isArray(parsed.entries)
    || parsed.entries.some((entry) => !entry || typeof entry !== "object")) {
    throw new PhisSiteRefusal(`${file} is not a translations file (version, store, locale, entries).`);
  }
  return parsed as PhiTranslationExchangeFile;
}

/**
 * Entries without an answer are skipped by Core anyway. One message twice with different answers would end
 * up in two calls, where Core could not see it, so it is refused here; the same answer twice counts once.
 */
function answeredEntries(file: PhiTranslationExchangeFile) {
  const answers = new Map<string, PhiTranslationExchangeFile["entries"][number]>();
  const conflicts: string[] = [];
  for (const entry of file.entries) {
    if (entry.translation === null || entry.translation === undefined) continue;
    const key = JSON.stringify([entry.ctx, entry.msg, entry.msg === undefined ? entry.hash : null]);
    const seen = answers.get(key);
    if (seen && seen.translation !== entry.translation) conflicts.push(`[${entry.ctx}] ${entry.msg}`);
    answers.set(key, entry);
  }
  if (conflicts.length > 0) {
    throw new PhisSiteRefusal(`Nothing was written: the file translates these twice, differently: ${cleanPhisText(conflicts.join("; "))}`);
  }
  return [...answers.values()];
}

type ExchangeOptions = { add: boolean; overwrite: boolean; replaceSource: boolean; dryRun: boolean };

function addResult(sum: PhiTranslationImportResult | null, next: PhiTranslationImportResult): PhiTranslationImportResult {
  if (!sum) return next;
  const counts = { ...sum.counts };
  for (const [outcome, count] of Object.entries(next.counts)) counts[outcome as keyof typeof counts] += count;
  return {
    ...sum,
    counts,
    created: [...sum.created, ...next.created],
    refused: [...sum.refused, ...next.refused],
    kept: [...sum.kept, ...next.kept],
    sourceReplaced: [...sum.sourceReplaced, ...next.sourceReplaced],
  };
}

/** What became of the slices where one of them stopped: what was written, the one in doubt, the rest. */
function reportStoppedSlices(
  ctx: PhisSiteContext,
  slices: PhiTranslationExchangeFile["entries"][],
  index: number,
  error: unknown,
) {
  const sizes = slices.map((slice) => slice.length);
  const before = sizes.slice(0, index).reduce((sum, size) => sum + size, 0);
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const own = `translations ${before + 1} to ${before + sizes[index]!} (call ${index + 1} of ${slices.length})`;
  if (index > 0) ctx.err(`The first ${before} translations were written (${index} of ${slices.length} calls).`);
  if (error instanceof PhisWriteUnknownError) ctx.err(`Unknown whether ${own} were written.`);
  const rest = total - before - sizes[index]!;
  if (rest > 0) ctx.err(`Not sent: the last ${rest} translations.`);
}

async function sendSlices(
  ctx: PhisSiteContext,
  member: PhisSiteMember,
  file: PhiTranslationExchangeFile,
  slices: PhiTranslationExchangeFile["entries"][],
  options: ExchangeOptions,
) {
  let sum: PhiTranslationImportResult | null = null;
  for (const [index, entries] of slices.entries()) {
    try {
      const { body } = await member.request<PhiTranslationImportResult>(ROUTE, {
        method: "PATCH",
        json: { action: "exchange", file: { ...file, entries }, ...options },
        ...(options.dryRun ? { repeatable: true as const } : {}),
        look: "phis-site translations status or translations export",
        timeoutMs: PHIS_SITE_ANSWER_TIMEOUT_MS,
      });
      sum = addResult(sum, body);
    } catch (error) {
      if (!options.dryRun) reportStoppedSlices(ctx, slices, index, error);
      throw error;
    }
  }
  return sum!;
}

function printResult(ctx: PhisSiteContext, result: PhiTranslationImportResult, options: ExchangeOptions) {
  const c = result.counts;
  say(ctx, `${result.dryRun ? "Would write" : "Wrote"} ${result.store} ${result.locale}: `
    + `${options.add ? `${c.created} created (new messages), ` : ""}${c.written} ${options.add ? "filled" : "new"}, ${c.replaced} replaced, `
    + `${options.replaceSource ? `${c.sourceReplaced} source replaced, ` : ""}`
    + `${c.unchanged} unchanged, ${c.kept} kept (already translated; --overwrite replaces them), ${c.refused} refused.`);
  if (result.dryRun) for (const entry of result.created) say(ctx, `  would create [${entry.ctx}] ${entry.msg}`);
  for (const entry of result.sourceReplaced) {
    say(ctx, `  ${result.dryRun ? "would replace" : "replaced"} source [${entry.ctx}] ${entry.msg}`);
    say(ctx, `    from character ${entry.differsAt}, was: ${entry.oldExcerpt}`);
    say(ctx, `    from character ${entry.differsAt}, now: ${entry.newExcerpt}`);
    if (entry.dropped.length === 0) say(ctx, "    no answer in another locale to drop");
    for (const answer of entry.dropped) {
      say(ctx, `    ${result.dryRun ? "would drop" : "dropped"} ${answer.locale}: ${answer.translation}`);
    }
  }
  for (const entry of result.refused) say(ctx, `  refused [${entry.ctx}] ${entry.msg}: ${entry.reason}`);
}

export const PHIS_SITE_TRANSLATIONS_COMMANDS: readonly PhisSiteCommand[] = [
  memberCommand({
    name: "translations status",
    usage: `phis-site translations status [--locale <code>[,<code>...]]
  How far each locale covers the Site's translation store.`,
    flags: { locale: "string" },
    async run(ctx, input) {
      const wanted = (input.flag("locale") ?? "").split(",").map((code) => code.trim()).filter(Boolean);
      const member = openPhisSiteMember(ctx, input);
      const { body } = await member.request<PhiTranslationStatus>(`${ROUTE}?view=status`);
      // The route takes no locale list; a locale named and held nowhere counts as all missing.
      const locales = wanted.length === 0
        ? body.locales
        : wanted.map((code) => body.locales.find((row) => row.locale === code)
          ?? { locale: code, translated: 0, missing: body.messages });
      const status = { ...body, locales };
      if (input.json) return void printSafeJson(ctx, { ok: true, action: "translations.status", ...status });
      say(ctx, `${status.store}: ${status.messages} messages.`);
      for (const row of status.locales) say(ctx, `  ${row.locale}: ${row.translated} translated, ${row.missing} missing.`);
    },
  }),
  memberCommand({
    name: "translations export",
    usage: `phis-site translations export --locale <code> [--missing] [--out <file.json>]
  The Site's messages with what each holds for the locale, to stdout or a new file. --missing keeps only those
  without a translation.`,
    flags: { locale: "string", missing: "boolean", out: "string" },
    async run(ctx, input) {
      const locale = input.requireFlag("locale");
      const query = new URLSearchParams({ view: "exchange", locale, missingOnly: input.switch("missing") ? "1" : "0" });
      const member = openPhisSiteMember(ctx, input);
      const { body: file } = await member.request<PhiTranslationExchangeFile>(`${ROUTE}?${query}`, { timeoutMs: PHIS_SITE_ANSWER_TIMEOUT_MS });
      const content = stringifyPhisSafeJson(file);
      const out = input.flag("out");
      if (out === undefined) return void ctx.out(content);
      try {
        // A new file only: an export never replaces one somebody may be translating.
        writeFileSync(resolveFromCwd(ctx, out), `${content}\n`, { encoding: "utf8", flag: "wx" });
      } catch (error) {
        throw new PhisSiteRefusal(`${out} cannot be written: ${(error as Error).message}`);
      }
      if (input.json) {
        return void printSafeJson(ctx, { ok: true, action: "translations.export", path: out, store: file.store, locale: file.locale, entries: file.entries.length });
      }
      say(ctx, `Wrote ${file.entries.length} messages of ${file.store} for ${file.locale} to ${out}.`);
    },
  }),
  memberCommand({
    name: "translations import",
    usage: `phis-site translations import --file <file.json> [--add] [--overwrite] [--replace-source] [--dry-run]
  Writes a translator's file into the Site's store, live at once. A long file is sent in slices of
  ${PHIS_SITE_TRANSLATION_SLICE} translations, all checked with a dry run first.`,
    flags: { file: "string", add: "boolean", overwrite: "boolean", "replace-source": "boolean", "dry-run": "boolean" },
    async run(ctx, input) {
      const file = readExchangeFile(ctx, input.requireFlag("file"));
      const options: ExchangeOptions = {
        add: input.switch("add"),
        overwrite: input.switch("overwrite"),
        replaceSource: input.switch("replace-source"),
        dryRun: input.switch("dry-run"),
      };
      const entries = answeredEntries(file);
      const slices = [];
      for (let start = 0; start < entries.length; start += PHIS_SITE_TRANSLATION_SLICE) {
        slices.push(entries.slice(start, start + PHIS_SITE_TRANSLATION_SLICE));
      }
      if (slices.length === 0) slices.push([]);
      const member = openPhisSiteMember(ctx, input);
      // With several calls a refusal of a later one must not leave the earlier ones written.
      if (!options.dryRun && slices.length > 1) await sendSlices(ctx, member, file, slices, { ...options, dryRun: true });
      const result = await sendSlices(ctx, member, file, slices, options);
      if (input.json) printSafeJson(ctx, { ok: result.counts.refused === 0, action: "translations.import", ...result });
      else printResult(ctx, result, options);
      return result.counts.refused > 0 ? 1 : 0;
    },
  }),
];
