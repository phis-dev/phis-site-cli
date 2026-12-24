import path from "node:path";

import { PHIS_MODULE_MEDIA_TEXT_MAX_LENGTH, PHIS_MODULE_MEDIA_FOLDER_NAME_MAX_LENGTH } from "@phis/contracts/module-media";
import { resolvePhiMediaUploadPartSizeBytes } from "@phis/contracts/media";
import type { PhiMediaUploadPlan } from "@phis/contracts/addon";

import type { PhisSiteContext } from "./context.mts";
import { PhisHttpError } from "./http.mts";
import { cleanPhisText, PhisWriteUnknownError, type PhisMemberRequest, type PhisSiteMember } from "./member.mts";
import { PhisSiteRefusal } from "./refusal.mts";
import { createHeartbeat, digestParts, PHIS_UPLOAD_PART_TIMEOUT_MS, slicePart, type PhisLocalFile } from "./uploads.mts";

/**
 * `media import`: the Site's own upload sequence (init, the bytes, report where they fail, finalize), so a
 * file meets the same checks as one chosen in the browser.
 */

const SITE_PREFIX = "/api/site";
const UPLOADS = `${SITE_PREFIX}/media/uploads/`;

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".avif": "image/avif", ".gif": "image/gif", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".svg": "image/svg+xml", ".webp": "image/webp", ".ico": "image/x-icon", ".mp4": "video/mp4", ".webm": "video/webm",
  ".mov": "video/quicktime", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".wav": "audio/wav",
  ".pdf": "application/pdf", ".txt": "text/plain", ".csv": "text/csv", ".json": "application/json", ".zip": "application/zip",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
};

export type PhisImportFolder = { id: number; path: string[]; created: string[] };

/** As `phis media import` reports a file. */
export type PhisImportItem = {
  file: string;
  status: "created" | "existing" | "refused";
  assetId: number | null;
  name: string | null;
  contentType: string | null;
  bytes: number | null;
  folder: { id: number; path: string[] } | null;
  reason?: string;
  detail?: string;
};

type Asset = { id: number; originalName: string; contentType: string; bytes: number | null; folderId: number | null };

type InitAnswer = {
  token: string;
  plan: PhiMediaUploadPlan;
  finalizeUrl: string;
  reportUrl: string;
  heartbeat?: { url: string; intervalMs: number };
  /** A session taken over: the parts the storage holds, which the completion names. */
  uploaded?: { partNumber: number; eTag: string }[];
};

/** `--folder`: digits are a Folder id, anything else a path from the Site Space's root. */
export function parseImportFolder(value: string): { id: number } | { path: string[] } {
  const raw = value.trim();
  if (/^\d+$/u.test(raw)) {
    const id = Number(raw);
    if (!Number.isSafeInteger(id) || id <= 0) throw new PhisSiteRefusal(`--folder ${value} is not a Folder id.`);
    return { id };
  }
  const parts = raw.replace(/^\/+|\/+$/gu, "").split("/").map((part) => part.replace(/\s+/gu, " ").trim());
  if (parts.some((part) => part.length === 0)) {
    throw new PhisSiteRefusal(`--folder "${value}" is not a Folder path: name every Folder, separated by "/".`);
  }
  if (parts.length > 16) throw new PhisSiteRefusal(`--folder "${value}" is deeper than 16 Folders.`);
  const long = parts.find((part) => part.length > PHIS_MODULE_MEDIA_FOLDER_NAME_MAX_LENGTH);
  if (long) throw new PhisSiteRefusal(`The Folder name "${long}" is longer than ${PHIS_MODULE_MEDIA_FOLDER_NAME_MAX_LENGTH} characters.`);
  return { path: parts };
}

export function readImportText(value: string | undefined, flag: string) {
  if (value !== undefined && value.length > PHIS_MODULE_MEDIA_TEXT_MAX_LENGTH) {
    throw new PhisSiteRefusal(`--${flag} is at most ${PHIS_MODULE_MEDIA_TEXT_MAX_LENGTH} characters.`);
  }
  return value;
}

/** Walks the path from the root, case-insensitively, and makes what is missing. */
export async function resolveImportFolder(
  member: PhisSiteMember,
  names: readonly string[],
  /** Where it stops half way: what it had made by then. */
  onStopped: (made: PhisImportFolder) => void,
): Promise<PhisImportFolder> {
  const { body } = await member.request<{ folders: { id: number; parentId: number | null; name: string }[] }>("/media/folders");
  const found: PhisImportFolder = { id: 0, path: [], created: [] };
  let parentId: number | null = null;
  try {
    for (const name of names) {
      let folder = body.folders.find((entry) => (entry.parentId ?? null) === parentId && entry.name.toLowerCase() === name.toLowerCase());
      if (!folder) {
        const form = new FormData();
        form.set("name", name);
        if (parentId !== null) form.set("parentId", String(parentId));
        folder = (await member.request<{ folder: { id: number; parentId: number | null; name: string } }>("/media/folders", {
          method: "POST",
          form,
          look: "the Media library",
        })).body.folder;
        found.created.push(folder.name);
      }
      found.path.push(folder.name);
      parentId = folder.id;
      found.id = folder.id;
    }
  } catch (error) {
    if (found.created.length > 0) onStopped(found);
    throw error;
  }
  return found;
}

/** The Site's own upload addresses only: the member's token goes nowhere else. */
function siteRoute(url: string) {
  if (!url.startsWith(UPLOADS) || url.includes("..")) throw new PhisSiteRefusal(`The Site named an upload address outside its own: ${cleanPhisText(url)}`);
  return url.slice(SITE_PREFIX.length);
}

/** A PUT to the storage's signed address: its own headers, and never a key of the Site or the member. */
async function putToStorage(ctx: PhisSiteContext, url: string, headers: Record<string, string>, body: Blob) {
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    protocol = "";
  }
  if (protocol !== "http:" && protocol !== "https:") throw new PhisStorageError("The storage address is not an http or https URL.", 0);
  let response: Response;
  try {
    response = await ctx.fetch(url, { method: "PUT", headers, body, redirect: "error", signal: AbortSignal.timeout(PHIS_UPLOAD_PART_TIMEOUT_MS) });
  } catch (error) {
    // The signed address carries a signature: only its host is named.
    const cause = (error as Error).name === "TimeoutError"
      ? `phis-site itself stopped waiting after ${PHIS_UPLOAD_PART_TIMEOUT_MS / 1000} s`
      : (error as { cause?: { message?: string } }).cause?.message ?? (error as Error).name;
    throw new PhisStorageError(`The storage at ${new URL(url).host} is not reachable: ${cleanPhisText(cause)}`, 0);
  }
  if (!response.ok) throw new PhisStorageError(`The storage at ${new URL(url).host} refused the upload (${response.status}).`, response.status);
  return response;
}

class PhisStorageError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** Delivers the bytes by the plan and answers what finalize takes. */
async function deliver(ctx: PhisSiteContext, member: PhisSiteMember, local: PhisLocalFile, init: InitAnswer) {
  const { plan } = init;
  if (plan.kind === "proxy-stream") {
    // Nothing is a file before finalize: the bytes may be sent again.
    const request: PhisMemberRequest = {
      method: "PUT", blob: local.blob, contentType: contentTypeOf(local.file),
      timeoutMs: PHIS_UPLOAD_PART_TIMEOUT_MS, repeatable: true,
    };
    await member.request(siteRoute(plan.url), request);
    return undefined;
  }
  if (plan.kind === "presigned-put") {
    await putToStorage(ctx, plan.url, plan.headers, local.blob);
    return undefined;
  }
  if (plan.kind !== "multipart-put") throw new PhisSiteRefusal(`This upload plan is not known: ${cleanPhisText((plan as { kind: unknown }).kind)}.`);
  const heartbeat = init.heartbeat
    ? createHeartbeat(ctx, init.heartbeat.intervalMs, () =>
      member.request(siteRoute(init.heartbeat!.url), { method: "POST", repeatable: true }))
    : async () => undefined;
  const parts = (init.uploaded ?? []).map((part) => ({ partNumber: part.partNumber, eTag: part.eTag }));
  if (parts.length > 0) ctx.err(`Resuming ${local.file}: ${parts.length} part(s) are in the storage already.`);
  for (const part of [...plan.parts].sort((left, right) => left.partNumber - right.partNumber)) {
    await heartbeat();
    const response = await putToStorage(ctx, part.url, part.headers ?? {}, slicePart(local, plan.partSizeBytes, part.partNumber));
    const eTag = response.headers.get("etag")?.trim();
    if (!eTag) throw new PhisStorageError(`Part ${part.partNumber} arrived without an entity tag.`, response.status);
    parts.push({ partNumber: part.partNumber, eTag });
  }
  return { uploadId: plan.uploadId, parts: parts.sort((left, right) => left.partNumber - right.partNumber) };
}

function contentTypeOf(file: string) {
  return CONTENT_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

/** A refusal of one file, not of the whole run: the token and the Site answer the next one the same way. */
function isFileRefusal(error: unknown): error is PhisHttpError {
  return error instanceof PhisHttpError && error.status !== 401 && error.status !== 403;
}

function refused(file: string, reason: string, detail: string): PhisImportItem {
  return { file, status: "refused", assetId: null, name: null, contentType: null, bytes: null, folder: null, reason, detail };
}

export async function importMediaFile(
  ctx: PhisSiteContext,
  member: PhisSiteMember,
  input: { local: PhisLocalFile; folder: PhisImportFolder | null; alt: string | undefined; title: string | undefined },
): Promise<PhisImportItem> {
  const { local, folder } = input;
  const digests = await digestParts(local);
  let init: InitAnswer;
  try {
    init = (await member.request<InitAnswer>("/media/uploads/init", {
      method: "POST",
      repeatable: true,
      json: {
        filename: path.basename(local.file),
        contentType: contentTypeOf(local.file),
        size: local.bytes,
        ...(folder ? { folderId: folder.id } : {}),
        ...(local.bytes <= resolvePhiMediaUploadPartSizeBytes(local.bytes) ? { sha256: digests[0] } : { partSha256: digests }),
      },
    })).body;
  } catch (error) {
    if (!isFileRefusal(error)) throw error;
    return refused(local.file, reasonCode(error), error.message);
  }

  let completion: unknown;
  try {
    completion = await deliver(ctx, member, local, init);
  } catch (error) {
    if (!(error instanceof PhisStorageError) && !isFileRefusal(error)) throw error;
    // "interrupted" keeps the parts that arrived, so that the next run sends only the rest.
    const status = error.status;
    const reason = init.plan.kind === "multipart-put" && (status === 0 || status >= 500)
      ? "interrupted"
      : status === 0 ? "storage_unreachable" : "storage_rejected";
    await member.request(siteRoute(init.reportUrl), { method: "POST", json: { reason }, repeatable: true }).catch(() => undefined);
    return refused(local.file, reason, error.message);
  }

  let asset: Asset;
  let existing = false;
  try {
    const answer = await member.request<{ asset: Asset; error?: string }>(siteRoute(init.finalizeUrl), {
      method: "POST",
      json: completion === undefined ? {} : { completion },
      accept: [409],
      look: "the Media library (running the command again answers a file that is there as existing)",
      timeoutMs: PHIS_UPLOAD_PART_TIMEOUT_MS,
    });
    existing = answer.status === 409;
    if (existing && (answer.body.error !== "media_asset_exists" || !answer.body.asset)) {
      return refused(local.file, cleanPhisText(answer.body.error ?? "conflict"), `The Site answered 409 on finalize.`);
    }
    asset = answer.body.asset;
  } catch (error) {
    if (!isFileRefusal(error)) throw error;
    return refused(local.file, reasonCode(error), error.message);
  }

  let detail: string | undefined;
  // What was there already keeps its texts.
  if (!existing && (input.alt !== undefined || input.title !== undefined)) {
    try {
      await member.request(`/media/${asset.id}`, {
        method: "PATCH",
        json: {
          ...(input.alt === undefined ? {} : { altText: input.alt }),
          ...(input.title === undefined ? {} : { title: input.title }),
        },
        look: "the Media library",
      });
    } catch (error) {
      // The file is there: whatever happened to its texts, it is reported with its id.
      if (!(error instanceof PhisSiteRefusal)) throw error;
      detail = error instanceof PhisWriteUnknownError
        ? `Imported; whether its texts were saved is unknown: ${error.message}`
        : `Imported, but its texts were not saved: ${error.message}`;
    }
  }
  return {
    file: local.file,
    status: existing ? "existing" : "created",
    assetId: asset.id,
    name: asset.originalName,
    contentType: asset.contentType,
    bytes: asset.bytes,
    folder: asset.folderId === null
      ? null
      : asset.folderId === folder?.id ? { id: folder.id, path: folder.path } : { id: asset.folderId, path: [] },
    ...(detail ? { detail } : {}),
  };
}

function reasonCode(error: PhisHttpError) {
  const reason = (error.body as { error?: unknown } | null)?.error;
  return typeof reason === "string" ? cleanPhisText(reason) : String(error.status);
}
