import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

import {
  listPhisSiteTransferParts,
  PHIS_SITE_IMPORT_PART_ROUTES,
  PHIS_SITE_IMPORT_PUBLISH_ROUTE,
  PHIS_SITE_IMPORT_ROUTE,
  readPhisSiteTransferFile,
  readPhisSiteTransferParts,
  stringifyPhisSiteTransfer,
  type PhisSiteExportAnswer,
  type PhisSiteImportApplied,
  type PhisSiteImportAppliedContent,
  type PhisSiteImportInput,
  type PhisSiteImportPlanReport,
  type PhisSiteImportResult,
  type PhisSiteTransferFile,
  type PhisSiteTransferPart,
} from "@phis/contracts/site-transfer";

import type { PhisSiteContext } from "./context.mts";
import { PhisHttpError, PhisUnreachableError } from "./http.mts";
import {
  cleanPhisText,
  PHIS_SITE_ANSWER_TIMEOUT_MS,
  PhisWriteUnknownError,
  printSafeJson,
  resolveFromCwd,
  say,
  type PhisSiteMember,
} from "./member.mts";
import { PhisSiteRefusal } from "./refusal.mts";

/**
 * A transfer file between disk and the Site's export and import routes. Each import route asks another right,
 * so a file is split by route; nothing is written until every route has said it would.
 */

const SITE_PREFIX = "/api/site";
const MIB = 1024 * 1024;
/** What the Site takes on the two Builder import routes. */
const BUILDER_BODY_MAX = 32 * MIB;
/** Next cuts a body here on every other route of the Site. */
const OTHER_BODY_MAX = 10 * MIB;
const below = (route: string) => route.slice(SITE_PREFIX.length);

export function readTransferParts(value: string | undefined) {
  if (value === undefined) return null;
  try {
    return readPhisSiteTransferParts(value);
  } catch (error) {
    throw new PhisSiteRefusal((error as Error).message);
  }
}

export async function exportSiteFile(member: PhisSiteMember, parts: readonly PhisSiteTransferPart[] | null) {
  const { body } = await member.request<PhisSiteExportAnswer>("/cms/export", {
    method: "POST",
    json: parts ? { parts } : {},
    repeatable: true,
    timeoutMs: PHIS_SITE_ANSWER_TIMEOUT_MS,
  });
  try {
    return readPhisSiteTransferFile(body?.file);
  } catch (error) {
    throw new PhisSiteRefusal(`The Site's export cannot be read: ${cleanPhisText((error as Error).message)}`);
  }
}

/** Writes the file whole or not at all: beside the target first, then renamed over it. */
export function writeTransferFile(ctx: PhisSiteContext, out: string, file: PhisSiteTransferFile) {
  const text = stringifyPhisSiteTransfer(file);
  const target = resolveFromCwd(ctx, out);
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o640, flag: "wx" });
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw new PhisSiteRefusal(`${out} cannot be written: ${(error as Error).message}`);
  }
  return { path: target, bytes: Buffer.byteLength(text) };
}

export function readTransferFileFrom(ctx: PhisSiteContext, file: string) {
  try {
    return readPhisSiteTransferFile(JSON.parse(readFileSync(resolveFromCwd(ctx, file), "utf8")));
  } catch (error) {
    throw new PhisSiteRefusal(`Could not read ${file}: ${cleanPhisText((error as Error).message)}`);
  }
}

export type PhisImportRequest = {
  file: PhisSiteTransferFile;
  /** Null: every part the file holds. */
  parts: readonly PhisSiteTransferPart[] | null;
  dryRun: boolean;
  publish: boolean;
  force: boolean;
  ignoreModuleFingerprint: boolean;
};

type ImportCall = { route: string; parts: PhisSiteTransferPart[]; body: PhisSiteImportInput; bytes: number };

/** One call per route, in the order they are written: settings, the Builder's parts, translations. */
function splitImport(input: PhisImportRequest): ImportCall[] {
  const held = listPhisSiteTransferParts(input.file);
  const wanted = input.parts ?? held;
  const lacking = wanted.filter((part) => !held.includes(part));
  if (lacking.length > 0) throw new PhisSiteRefusal(`The file holds no ${lacking.join(", ")} part.`);
  if (wanted.length === 0) throw new PhisSiteRefusal("The file holds no part to import.");
  const builder = input.publish ? PHIS_SITE_IMPORT_PUBLISH_ROUTE : PHIS_SITE_IMPORT_ROUTE;
  const routeOf = (part: PhisSiteTransferPart) =>
    PHIS_SITE_IMPORT_PART_ROUTES[part] === PHIS_SITE_IMPORT_ROUTE ? builder : PHIS_SITE_IMPORT_PART_ROUTES[part];
  const groups = [...new Set(wanted.map(routeOf))].sort((left, right) => rank(left) - rank(right));
  return groups.map((route) => {
    const parts = wanted.filter((part) => routeOf(part) === route);
    const file = { ...input.file, parts: Object.fromEntries(parts.map((part) => [part, input.file.parts[part]])) };
    const body: PhisSiteImportInput = {
      file,
      parts,
      dryRun: true,
      force: input.force,
      ignoreModuleFingerprint: input.ignoreModuleFingerprint,
    };
    const bytes = Buffer.byteLength(JSON.stringify(body));
    const limit = route === builder ? BUILDER_BODY_MAX : OTHER_BODY_MAX;
    if (bytes > limit) {
      throw new PhisSiteRefusal(
        `The ${parts.join(", ")} part(s) are ${Math.ceil(bytes / MIB)} MiB, and the Site takes at most ${limit / MIB} MiB there. `
          + "Cut the file down with phis-site export --only <scope> (or --parts).",
      );
    }
    return { route, parts, body, bytes };
  });
}

function rank(route: string) {
  return route.endsWith("/settings") ? 0 : route.endsWith("/translations") ? 2 : 1;
}

type RouteReport = { route: string; parts: PhisSiteTransferPart[]; report: PhisSiteImportPlanReport };

/** The reports of several routes as the one report `phis site import` prints. */
function mergeReports(reports: readonly PhisSiteImportPlanReport[], publish: boolean): PhisSiteImportPlanReport {
  const [first] = reports;
  return {
    ...first!,
    // Settings and translations have no Draft and say false; what was asked for is what counts overall.
    publish,
    parts: reports.flatMap((report) => report.parts),
    missingModules: [...new Set(reports.flatMap((report) => report.missingModules))],
    unresolved: reports.flatMap((report) => report.unresolved),
    invalid: reports.flatMap((report) => report.invalid),
    openDrafts: reports.flatMap((report) => report.openDrafts),
    scopes: reports.flatMap((report) => report.scopes),
    contents: reports.flatMap((report) => report.contents),
    translations: reports.find((report) => report.translations)?.translations ?? null,
    blockers: reports.flatMap((report) => report.blockers),
    ready: reports.every((report) => report.ready),
  };
}

/** Settings and translations have no Draft: what Core wrote of them is what the Site shows. */
function stateOf(entry: PhisSiteImportApplied) {
  if (entry.part === "settings" || entry.part === "translations") return "live";
  return entry.published ? "published" : "draft";
}

/** The contents on no stored tree, one line a Page (or header and footer) and action, as Core's CLI prints them. */
function formatContents(contents: PhisSiteImportPlanReport["contents"], applied: readonly PhisSiteImportAppliedContent[]) {
  const groups = new Map<string, { action: string; scope: string; count: number; published: number; written: number }>();
  for (const entry of contents) {
    const key = `${entry.scope} ${entry.action}`;
    const group = groups.get(key) ?? { action: entry.action, scope: entry.scope, count: 0, published: 0, written: 0 };
    group.count += 1;
    const written = applied.find((item) => item.instanceId === entry.instanceId);
    if (written) group.written += 1;
    if (written?.published) group.published += 1;
    groups.set(key, group);
  }
  return [...groups.values()].map((group) =>
    `  ${group.action.padEnd(9)} ${group.scope}: ${group.count} content(s) on no stored tree`
    + (group.written > 0 ? `  -> ${group.published} published, ${group.written - group.published} draft` : ""));
}

function formatPlan(
  plan: PhisSiteImportPlanReport,
  applied: PhisSiteImportApplied[] | null,
  appliedContents: readonly PhisSiteImportAppliedContent[] = [],
) {
  const lines = [`${plan.dryRun ? "Plan" : "Import"} for ${plan.site} (${plan.parts.join(", ")}):`];
  for (const entry of plan.scopes) {
    // What has no name is told apart by its part.
    const written = applied?.find((item) => item.part === entry.part && item.scope === entry.scope);
    const note = written
      ? `  -> ${written.revisionId != null ? `revision ${written.revisionId}` : "written"}, ${stateOf(written)}`
      : "";
    lines.push(`  ${entry.action.padEnd(9)} ${entry.scope ?? entry.part}${note}`);
  }
  lines.push(...formatContents(plan.contents, appliedContents));
  if (plan.translations) {
    const t = plan.translations;
    lines.push(`  translations: ${t.messages} message(s), ${t.newMessages} new; `
      + `${t.newTranslations} new and ${t.changedTranslations} changed answer(s)`);
  }
  if (plan.modulePackages && !plan.modulePackages.matches) {
    lines.push(`  Module packages differ from the source's${plan.ignoreModuleFingerprint ? " (ignored)" : ""}.`);
  }
  for (const entry of plan.unresolved) {
    const identity = entry.identity as Record<string, unknown> | null;
    const where = identity
      ? entry.kind === "asset"
        ? `${String(identity.space)}:${identity.folder ? `${String(identity.folder)}/` : ""}${String(identity.name)}`
        : `${String(identity.area)}${String(identity.path)}`
      : "not described in the file";
    lines.push(`  unresolved ${entry.kind} ${entry.sourceId} (${where}): ${entry.reason}`);
  }
  for (const entry of plan.invalid) lines.push(`  invalid ${entry.scope}: ${entry.error}`);
  for (const blocker of plan.blockers) lines.push(`  BLOCKED: ${blocker}`);
  return lines;
}

const formatApplied = (entry: PhisSiteImportApplied) =>
  `  written   ${entry.scope ?? entry.part}${entry.revisionId != null ? ` (revision ${entry.revisionId})` : ""}, ${stateOf(entry)}`;

const formatAppliedContent = (entry: PhisSiteImportAppliedContent) =>
  `  written   ${entry.scope} content ${entry.instanceId}, ${entry.published ? "published" : "draft"}`;

/**
 * Plans every route first; then, unless this is a dry run or one route said no, writes route by route.
 * Prints the outcome and answers the exit code.
 */
export async function runImport(ctx: PhisSiteContext, member: PhisSiteMember, input: PhisImportRequest, json: boolean) {
  const calls = splitImport(input);
  const send = async <T,>(call: ImportCall, dryRun: boolean) =>
    (await member.request<T>(below(call.route), {
      method: "POST",
      json: { ...call.body, dryRun },
      ...(dryRun ? { repeatable: true as const } : {}),
      timeoutMs: PHIS_SITE_ANSWER_TIMEOUT_MS,
    })).body;
  const byRoute = (reports: readonly RouteReport[]) => reports.map(({ route, parts, report }) => ({
    route,
    parts,
    publish: report.publish,
    ready: report.ready,
    ...("applied" in report
      ? { applied: (report as PhisSiteImportResult).applied, contentsApplied: (report as PhisSiteImportResult).contentsApplied }
      : {}),
  }));

  const plans: RouteReport[] = [];
  for (const call of calls) {
    plans.push({ route: call.route, parts: call.parts, report: await send<PhisSiteImportPlanReport>(call, true) });
  }
  const plan = mergeReports(plans.map((entry) => entry.report), input.publish);
  if (input.dryRun || !plan.ready) {
    if (json) printSafeJson(ctx, { ...plan, routes: byRoute(plans) });
    else for (const line of formatPlan(plan, null)) say(ctx, line);
    if (!input.dryRun) ctx.err("Nothing was written.");
    return plan.ready ? 0 : 1;
  }

  const results: (RouteReport & { report: PhisSiteImportResult })[] = [];
  for (const [index, call] of calls.entries()) {
    try {
      results.push({ route: call.route, parts: call.parts, report: await send<PhisSiteImportResult>(call, false) });
    } catch (error) {
      // Whatever stopped it, what the earlier routes wrote is said first.
      const earlier = results.flatMap((result) => result.report.applied);
      const earlierContents = results.flatMap((result) => result.report.contentsApplied);
      const body = error instanceof PhisHttpError
        ? error.body as {
          applied?: PhisSiteImportApplied[];
          contentsApplied?: PhisSiteImportAppliedContent[];
          plan?: PhisSiteImportPlanReport;
          failedScope?: string | null;
        } | null
        : null;
      const applied = [...earlier, ...(body?.applied ?? [])];
      // A refusal that is no import failure (`plan`, a 4xx) lists neither.
      const contentsApplied = [...earlierContents, ...(body?.contentsApplied ?? [])];
      const unknown = error instanceof PhisWriteUnknownError ? { route: call.route, parts: call.parts } : null;
      // A call that reached nothing is one of the unsent ones.
      const from = error instanceof PhisUnreachableError ? index : index + 1;
      const notSent = calls.slice(from).map(({ route, parts }) => ({ route, parts }));
      // Only a refusal says that nothing of its own call stayed: Core's list, or a 4xx.
      const refused = body?.applied !== undefined || (error instanceof PhisHttpError && error.status < 500);
      const message = cleanPhisText((error as Error).message);
      if (!(error instanceof PhisSiteRefusal)) {
        for (const entry of applied) say(ctx, formatApplied(entry));
        for (const entry of contentsApplied) say(ctx, formatAppliedContent(entry));
        throw error;
      }
      if (json) {
        printSafeJson(ctx, {
          error: message,
          outcome: unknown ? "unknown" : "failed",
          publish: input.publish,
          failedScope: body?.failedScope ?? null,
          applied,
          contentsApplied,
          routes: byRoute(results),
          unknown,
          notSent,
          plan: body?.plan ?? null,
        });
      } else {
        const where = body?.failedScope ? ` (at ${body.failedScope})` : "";
        say(ctx, `The import stopped: ${message}${where}`);
        if (refused && applied.length === 0 && contentsApplied.length === 0) say(ctx, "  Nothing stayed written.");
        for (const entry of applied) say(ctx, formatApplied(entry));
        for (const entry of contentsApplied) say(ctx, formatAppliedContent(entry));
        if (unknown) say(ctx, `  unknown   ${unknown.parts.join(", ")} (${unknown.route})`);
        for (const rest of notSent) say(ctx, `  not sent  ${rest.parts.join(", ")} (${rest.route})`);
        for (const line of body?.plan ? formatPlan(body.plan, null) : []) say(ctx, line);
      }
      return 1;
    }
  }
  const applied = results.flatMap((result) => result.report.applied);
  const contentsApplied = results.flatMap((result) => result.report.contentsApplied);
  const report = {
    ...mergeReports(results.map((result) => result.report), input.publish),
    applied,
    contentsApplied,
    translationsWritten: results.reduce((sum, result) => sum + result.report.translationsWritten, 0),
  };
  if (json) printSafeJson(ctx, { ...report, routes: byRoute(results) });
  else for (const line of formatPlan(report, applied, contentsApplied)) say(ctx, line);
  return 0;
}

/** What a structure publish does with texts somebody else changed. */
export type PhisTextsByOthersChoice = "publish" | "keep";

export function readTextsByOthersFlag(value: string | undefined): PhisTextsByOthersChoice | undefined {
  if (value === undefined || value === "publish" || value === "keep") return value;
  throw new PhisSiteRefusal("--texts-by-others is publish or keep.");
}

type TextByOthers = {
  contentId: number;
  instanceId: string;
  versionId: number;
  preview: string | null;
  writtenBy: { name?: string | null; email?: string | null } | null;
  writtenAt: string;
};

function readTextsByOthers(error: unknown): TextByOthers[] | null {
  if (!(error instanceof PhisHttpError) || error.status !== 409 || error.code !== "texts_by_others") return null;
  const texts = (error.body as { texts?: unknown }).texts;
  return Array.isArray(texts) && texts.length > 0 ? texts as TextByOthers[] : null;
}

function listTextsByOthers(ctx: PhisSiteContext, place: string, texts: readonly TextByOthers[]) {
  ctx.err(cleanPhisText(`Last changed by others on ${place}:`));
  for (const text of texts) {
    const writer = text.writtenBy?.name || text.writtenBy?.email || "unknown writer";
    const words = (text.preview ?? "").replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ").trim();
    ctx.err(cleanPhisText(`  ${text.instanceId}  ${writer}, ${text.writtenAt}: ${words || "(no words)"}`));
  }
}

export type PhisPublished = {
  revisionId: number | null;
  /** Null where the route puts no texts live (Theme, Modules, Navigation). */
  texts: number | null;
  withdrawnTexts: number | null;
  /** Texts by others that were withheld and stay drafts. */
  keptTexts: number;
};

/**
 * One publish call. Texts by others stop it; `choice` answers for exactly the versions that answer listed,
 * once. A list that changed in between is shown and left to the person.
 */
export async function publishPhisStep(
  ctx: PhisSiteContext,
  member: PhisSiteMember,
  step: { route: string; body: Record<string, unknown>; place: string },
  choice: PhisTextsByOthersChoice | undefined,
): Promise<PhisPublished> {
  const send = async (body: Record<string, unknown>) => {
    const answer = (await member.request<{ revisionId?: number; contents?: unknown[]; withdrawnContents?: unknown[] }>(
      step.route,
      { method: "POST", json: body, timeoutMs: PHIS_SITE_ANSWER_TIMEOUT_MS },
    )).body;
    return {
      revisionId: answer?.revisionId ?? null,
      texts: answer?.contents?.length ?? null,
      withdrawnTexts: answer?.withdrawnContents?.length ?? null,
    };
  };
  try {
    return { ...await send(step.body), keptTexts: 0 };
  } catch (error) {
    const texts = readTextsByOthers(error);
    if (!texts) throw error;
    listTextsByOthers(ctx, step.place, texts);
    if (!choice) {
      throw new PhisSiteRefusal(
        `${(error as Error).message} Nothing of ${step.place} was published. Run again with --texts-by-others publish `
          + "(they go live as listed) or --texts-by-others keep (they stay drafts, the published versions stay live).",
      );
    }
    try {
      const published = await send({
        ...step.body,
        ...(choice === "publish"
          ? { confirmedVersionIds: texts.map((text) => text.versionId) }
          : { withheldContentIds: texts.map((text) => text.contentId) }),
      });
      return { ...published, keptTexts: choice === "keep" ? texts.length : 0 };
    } catch (again) {
      const changed = readTextsByOthers(again);
      const notAllowed = again instanceof PhisHttpError && again.code === "withheld_text_not_allowed";
      if (!changed && !notAllowed) throw again;
      if (changed) listTextsByOthers(ctx, step.place, changed);
      throw new PhisSiteRefusal(
        `The texts changed in the meantime. Nothing of ${step.place} was published; look at them and run again.`,
      );
    }
  }
}

export function formatPublishedTexts(entry: PhisPublished) {
  if (entry.texts === null) return "";
  return `: ${entry.texts} text(s) published, ${entry.withdrawnTexts ?? 0} withdrawn text(s) stay offline`
    + (entry.keptTexts > 0 ? `, ${entry.keptTexts} text(s) by others stay drafts` : "");
}
