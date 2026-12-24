import { createHash } from "node:crypto";
import { openAsBlob, statSync } from "node:fs";

import { resolvePhiMediaUploadPartCount, resolvePhiMediaUploadPartSizeBytes } from "@phis/contracts/media";

import type { PhisSiteContext } from "./context.mts";
import { PHIS_SITE_ANSWER_TIMEOUT_MS, resolveFromCwd } from "./member.mts";
import { PhisSiteRefusal } from "./refusal.mts";

/** A local file on its way to storage: read from the disk part by part, never held whole. */
export type PhisLocalFile = { file: string; bytes: number; blob: Blob };

/** A part may take this long on a slow link. */
export const PHIS_UPLOAD_PART_TIMEOUT_MS = PHIS_SITE_ANSWER_TIMEOUT_MS;

export async function openLocalFile(ctx: PhisSiteContext, file: string): Promise<PhisLocalFile> {
  const absolute = resolveFromCwd(ctx, file);
  let size: number;
  try {
    const stat = statSync(absolute);
    if (!stat.isFile()) throw new PhisSiteRefusal(`${file}: not a regular file`);
    size = stat.size;
  } catch (error) {
    if (error instanceof PhisSiteRefusal) throw error;
    throw new PhisSiteRefusal(`${file}: no such file`);
  }
  if (size === 0) throw new PhisSiteRefusal(`${file}: empty`);
  return { file, bytes: size, blob: await openAsBlob(absolute) };
}

/** Part `number` (from 1) of a body, as Media and the CDN divide one. */
export function slicePart(local: PhisLocalFile, partSizeBytes: number, number: number) {
  return local.blob.slice((number - 1) * partSizeBytes, Math.min(number * partSizeBytes, local.bytes));
}

async function sha256(blob: Blob) {
  return createHash("sha256").update(new Uint8Array(await blob.arrayBuffer())).digest("hex");
}

/** One digest per part, in order; the storage refuses a part that does not match its own. */
export async function digestParts(local: PhisLocalFile) {
  const partSizeBytes = resolvePhiMediaUploadPartSizeBytes(local.bytes);
  const count = resolvePhiMediaUploadPartCount(local.bytes);
  const digests: string[] = [];
  for (let number = 1; number <= count; number += 1) digests.push(await sha256(slicePart(local, partSizeBytes, number)));
  return digests;
}

/** A heartbeat between parts, at most once per interval; a missed one costs nothing but a later resume. */
export function createHeartbeat(ctx: PhisSiteContext, intervalMs: number, beat: () => Promise<unknown>) {
  let last = ctx.now();
  return async () => {
    if (ctx.now() - last < intervalMs) return;
    last = ctx.now();
    await beat().catch(() => undefined);
  };
}

export function formatPhisBytes(bytes: number) {
  const units = ["B", "KiB", "MiB", "GiB"];
  let value = bytes;
  let unit = 0;
  for (; value >= 1024 && unit < units.length - 1; unit += 1) value /= 1024;
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}
