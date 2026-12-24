import { createHash } from "node:crypto";
import path from "node:path";

import {
  PHIS_CDN_ADMIN_PAGE_SIZE_MAX,
  PhisCdnAdminWithdrawResultFlags,
  PhisCdnFileArch,
  PhisCdnFileOs,
  type PhisCdnAdminFileV1,
  type PhisCdnAdminListV1,
  type PhisCdnAdminWithdrawResultV1,
  type PhisCdnUploadStateV1,
} from "@phis/contracts/addon";

import type { PhisSiteCommand, PhisSiteInput } from "../command.mts";
import type { PhisSiteContext } from "../context.mts";
import { PhisHttpError } from "../http.mts";
import { cleanPhisText, memberCommand, openPhisSiteMember, printSafeJson, say, type PhisSiteMember } from "../member.mts";
import { PhisSiteRefusal } from "../refusal.mts";
import {
  createHeartbeat,
  digestParts,
  formatPhisBytes,
  openLocalFile,
  PHIS_UPLOAD_PART_TIMEOUT_MS,
  slicePart,
  type PhisLocalFile,
} from "../uploads.mts";

const UPLOADS = "/admin/cdn/uploads";
/** How often a completed upload is asked about while Core hashes it, and for how long. */
const POLL_MS = 2_000;
const HASHING_DEADLINE_MS = 30 * 60 * 1000;

/* The names `phis cdn` uses for the platform bits, and what a file name makes obvious (`phis cdn publish`). */
const OS_NAMES: Readonly<Record<string, number>> = {
  linux: PhisCdnFileOs.Linux,
  windows: PhisCdnFileOs.Windows,
  macos: PhisCdnFileOs.MacOS,
  android: PhisCdnFileOs.Android,
  ios: PhisCdnFileOs.IOS,
  chromeos: PhisCdnFileOs.ChromeOS,
  other: PhisCdnFileOs.Other,
};
const ARCH_NAMES: Readonly<Record<string, number>> = {
  x64: PhisCdnFileArch.X64,
  arm64: PhisCdnFileArch.Arm64,
  x86: PhisCdnFileArch.X86,
  arm32: PhisCdnFileArch.Arm32,
  riscv64: PhisCdnFileArch.RiscV64,
};
const OS_BY_EXTENSION: Readonly<Record<string, string>> = {
  dmg: "macos", pkg: "macos", exe: "windows", msi: "windows", deb: "linux", rpm: "linux", apk: "android",
};
const ARCH_BY_TOKEN: Readonly<Record<string, string>> = {
  amd64: "x64", x86_64: "x64", x64: "x64", arm64: "arm64", aarch64: "arm64", i386: "x86", i686: "x86", x86: "x86",
  armhf: "arm32", armel: "arm32", armv7: "arm32", riscv64: "riscv64",
};

function readNames(value: string, names: Readonly<Record<string, number>>, flag: string) {
  return value.split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean).reduce((bits, entry) => {
    const bit = names[entry];
    if (bit === undefined) throw new PhisSiteRefusal(`${flag} takes ${Object.keys(names).join(", ")}, not "${entry}".`);
    return bits | bit;
  }, 0);
}

function nameBits(bits: number, names: Readonly<Record<string, number>>) {
  return Object.entries(names).filter(([, bit]) => (bits & bit) !== 0).map(([name]) => name);
}

export function guessPlatform(fileName: string) {
  const lower = fileName.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const os = OS_NAMES[OS_BY_EXTENSION[dot > 0 ? lower.slice(dot + 1) : ""] ?? ""] ?? 0;
  const found = new Set<number>();
  for (const token of lower.split(/[._+~-]/u)) {
    const name = ARCH_BY_TOKEN[token];
    if (name) found.add(ARCH_NAMES[name]!);
  }
  // x86_64 splits on its own underscore; read it whole as well.
  if (/(^|[._+~-])x86_64([._+~-]|$)/u.test(lower)) {
    found.delete(PhisCdnFileArch.X86);
    found.add(PhisCdnFileArch.X64);
  }
  return { os, arch: found.size === 1 ? [...found][0]! : 0 };
}

const formatPlatform = (os: number, arch: number) =>
  `${nameBits(os, OS_NAMES).join(",") || "any os"}/${nameBits(arch, ARCH_NAMES).join(",") || "any arch"}`;

/** Sends the parts the storage lacks; a part that fails leaves the others, and the same command resumes. */
async function sendParts(
  ctx: PhisSiteContext,
  member: PhisSiteMember,
  local: PhisLocalFile,
  state: PhisCdnUploadStateV1,
) {
  const heartbeat = createHeartbeat(ctx, state.heartbeatIntervalMs, () =>
    member.request(`${UPLOADS}/${encodeURIComponent(state.token)}/heartbeat`, { method: "POST", repeatable: true }));
  const held = new Set(state.uploaded);
  if (held.size > 0) ctx.err(`Resuming: ${held.size} of ${state.partCount} part(s) are in the storage already.`);
  for (let number = 1; number <= state.partCount; number += 1) {
    if (held.has(number)) continue;
    await heartbeat();
    try {
      await member.request(`${UPLOADS}/${encodeURIComponent(state.token)}/parts/${number}`, {
        method: "PUT",
        blob: slicePart(local, state.partSizeBytes, number),
        contentType: "application/octet-stream",
        timeoutMs: PHIS_UPLOAD_PART_TIMEOUT_MS,
        repeatable: true,
      });
    } catch (error) {
      if (error instanceof PhisHttpError) {
        throw new PhisSiteRefusal(`Part ${number} of ${state.partCount} failed: ${error.message} Run the same command again to send the rest.`);
      }
      throw error;
    }
    ctx.err(`part ${number}/${state.partCount}`);
  }
}

async function waitForPublished(ctx: PhisSiteContext, member: PhisSiteMember, started: PhisCdnUploadStateV1) {
  const deadline = ctx.now() + HASHING_DEADLINE_MS;
  let state = started;
  while (state.state !== "published") {
    if (state.state === "failed" || state.state === "aborted") {
      throw new PhisSiteRefusal(`Core did not publish ${state.key}: ${state.error?.message ?? state.state}.`);
    }
    if (ctx.now() >= deadline) throw new PhisSiteRefusal(`Core is still hashing ${state.key}; see phis-site cdn list later.`);
    await ctx.sleep(POLL_MS);
    state = (await member.request<PhisCdnUploadStateV1>(`${UPLOADS}/${encodeURIComponent(state.token)}`)).body;
  }
  return state.file!;
}

async function sha256Of(local: PhisLocalFile) {
  const hash = createHash("sha256");
  for await (const chunk of local.blob.stream()) hash.update(chunk);
  return hash.digest("hex");
}

/** The catalogue's entry of a key, or null. */
async function findFile(member: PhisSiteMember, name: string, key: string) {
  const query = new URLSearchParams({ name, state: "all", pageSize: String(PHIS_CDN_ADMIN_PAGE_SIZE_MAX) });
  for (let page = 1, seen = 0; ; page += 1) {
    query.set("page", String(page));
    const { body } = await member.request<PhisCdnAdminListV1>(`/admin/cdn?${query}`);
    const found = body.files.find((file) => file.key === key);
    if (found) return found;
    seen += body.files.length;
    if (body.files.length === 0 || seen >= body.total) return null;
  }
}

/**
 * A run cut off after `complete` finds its upload hashing (`busy`, with its token) or its key taken. Where
 * the published file has this file's size and hash, that run did publish it.
 */
async function findFinishedPublish(
  ctx: PhisSiteContext,
  member: PhisSiteMember,
  local: PhisLocalFile,
  address: { name: string; key: string },
  refusal: unknown,
): Promise<PhisCdnAdminFileV1 | null> {
  if (!(refusal instanceof PhisHttpError) || refusal.status !== 409) return null;
  const body = refusal.body as { error?: unknown; token?: unknown } | null;
  let file: PhisCdnAdminFileV1 | null = null;
  if (body?.error === "busy" && typeof body.token === "string") {
    const state = (await member.request<PhisCdnUploadStateV1>(`${UPLOADS}/${encodeURIComponent(body.token)}`)).body;
    if (state.key === address.key && (state.state === "hashing" || state.state === "published")) {
      ctx.err(`An earlier run completed ${address.key}; waiting for Core to publish it.`);
      file = await waitForPublished(ctx, member, state);
    }
  } else if (body?.error === "key_taken") {
    try {
      file = await findFile(member, address.name, address.key);
    } catch (error) {
      if (!(error instanceof PhisHttpError)) throw error;
      ctx.err(cleanPhisText(`Whether ${address.key} is this file cannot be checked: ${error.message}`));
    }
  }
  if (!file || file.state !== "offered" || file.sizeBytes !== local.bytes || file.sha256 !== await sha256Of(local)) return null;
  return file;
}

function readPlatform(input: PhisSiteInput, fileName: string) {
  const guessed = guessPlatform(fileName);
  const os = input.flag("os");
  const arch = input.flag("arch");
  return {
    os: os === undefined ? guessed.os : readNames(os, OS_NAMES, "--os"),
    arch: arch === undefined ? guessed.arch : readNames(arch, ARCH_NAMES, "--arch"),
  };
}

export const PHIS_SITE_CDN_COMMANDS: readonly PhisSiteCommand[] = [
  memberCommand({
    name: "cdn list",
    usage: `phis-site cdn list [--name <name>] [--withdrawn] [--access public|private|all]
  The Site's CDN catalogue. --withdrawn includes withdrawn and deleted files.`,
    flags: { name: "string", withdrawn: "boolean", access: "string" },
    async run(ctx, input) {
      const access = input.flag("access") ?? "all";
      if (access !== "public" && access !== "private" && access !== "all") throw new PhisSiteRefusal("--access is public, private or all.");
      const query = new URLSearchParams({
        state: input.switch("withdrawn") ? "all" : "offered",
        access,
        sort: "name",
        dir: "asc",
        pageSize: String(PHIS_CDN_ADMIN_PAGE_SIZE_MAX),
      });
      const name = input.flag("name");
      if (name !== undefined) query.set("name", name);
      const member = openPhisSiteMember(ctx, input);
      const files: PhisCdnAdminFileV1[] = [];
      let cdn: PhisCdnAdminListV1["cdn"] = null;
      for (let page = 1; ; page += 1) {
        query.set("page", String(page));
        const { body } = await member.request<PhisCdnAdminListV1>(`/admin/cdn?${query}`);
        cdn = body.cdn;
        files.push(...body.files);
        if (body.files.length === 0 || files.length >= body.total) break;
      }
      if (input.json) {
        return void printSafeJson(ctx, {
          ok: true, action: "cdn.list", site: member.target.key, profile: cdn?.profileKey ?? null,
          publicBaseUrl: cdn?.publicBaseUrl ?? null, files,
        });
      }
      if (!cdn) return void say(ctx, `${member.target.key} has no CDN.`);
      say(ctx, `CDN of ${member.target.key}: ${cdn.publicBaseUrl} (Profile "${cdn.profileKey}")`);
      for (const file of files) {
        const origin = file.origin.kind === "addon" ? `addon ${file.origin.addonId}` : file.origin.kind;
        say(ctx, `${file.key}  ${formatPhisBytes(file.sizeBytes)}  ${file.publishedAt}  ${file.storage}  ${origin}  `
          + `${formatPlatform(file.os, file.arch)}${file.requires?.length ? `  PRIVATE (${file.requires.join(", ")})` : ""}`
          + `${file.state === "offered" ? "" : `  ${file.state.toUpperCase()}`}`);
      }
    },
  }),
  memberCommand({
    name: "cdn publish",
    usage: `phis-site cdn publish --name <name> --version <version> --file <path> [--as <file name>]
                [--content-type <type>] [--os <names>] [--arch <names>]
  Uploads one public file to <name>/<version>/<file>, in parts. A failed run is carried on by running the same
  command again. Private files are published on the Core host (phis cdn publish --private).`,
    flags: { name: "string", version: "string", file: "string", as: "string", "content-type": "string", os: "string", arch: "string" },
    async run(ctx, input) {
      const name = input.requireFlag("name");
      const version = input.requireFlag("version");
      const given = input.requireFlag("file");
      const fileName = input.flag("as") ?? path.basename(given);
      const platform = readPlatform(input, fileName);
      const contentType = input.flag("content-type");
      const member = openPhisSiteMember(ctx, input);
      const local = await openLocalFile(ctx, given);
      const partSha256 = await digestParts(local);
      let finished: PhisCdnAdminFileV1 | null = null;
      let state: PhisCdnUploadStateV1 | null = null;
      try {
        state = (await member.request<PhisCdnUploadStateV1>(UPLOADS, {
          method: "POST",
          repeatable: true,
          json: {
            name,
            version,
            fileName,
            sizeBytes: local.bytes,
            ...(contentType === undefined ? {} : { contentType }),
            ...platform,
            partSha256,
          },
        })).body;
      } catch (error) {
        finished = await findFinishedPublish(ctx, member, local, { name, key: `${name}/${version}/${fileName}` }, error);
        if (!finished) throw error;
      }
      let file = finished!;
      if (state !== null) {
        await sendParts(ctx, member, local, state);
        const look = "phis-site cdn list, or run the same command again (a finished publish is recognised),";
        const completed = (await member.request<PhisCdnUploadStateV1>(`${UPLOADS}/${encodeURIComponent(state.token)}/complete`, {
          method: "POST",
          look,
        })).body;
        try {
          file = await waitForPublished(ctx, member, completed);
        } catch (error) {
          ctx.err(cleanPhisText(`The upload of ${completed.key} was completed. Look with ${look.replace(/,$/u, "")}.`));
          throw error;
        }
      }
      if (input.json) {
        return void printSafeJson(ctx, {
          ok: true, action: "cdn.publish", site: member.target.key, file, alreadyPublished: finished !== null,
          platform: { os: nameBits(file.os, OS_NAMES), arch: nameBits(file.arch, ARCH_NAMES) },
        });
      }
      say(ctx, finished
        ? `${file.key} is published on ${member.target.key} already with these bytes (${formatPhisBytes(file.sizeBytes)}); nothing to do.`
        : `Published ${file.key} on ${member.target.key} (${formatPhisBytes(file.sizeBytes)}, ${file.contentType}).`);
      say(ctx, `  sha256 ${file.sha256}`);
      say(ctx, `  for ${formatPlatform(file.os, file.arch)}`);
      say(ctx, `  ${file.url}`);
    },
  }),
  memberCommand({
    name: "cdn withdraw",
    usage: `phis-site cdn withdraw --key <name/version/file>
  Takes a file out of the offer; its key stays taken and links handed out keep working.`,
    flags: { key: "string" },
    async run(ctx, input) {
      const key = input.requireFlag("key");
      const segments = key.split("/");
      if (segments.length !== 3 || segments.some((segment) => !segment)) throw new PhisSiteRefusal("--key is <name>/<version>/<file>.");
      const member = openPhisSiteMember(ctx, input);
      const { body } = await member.request<PhisCdnAdminWithdrawResultV1>(
        `/admin/cdn/files/${segments.map(encodeURIComponent).join("/")}/withdraw`,
        { method: "POST", look: "phis-site cdn list --withdrawn" },
      );
      const alreadyWithdrawn = (body.flags & PhisCdnAdminWithdrawResultFlags.AlreadyWithdrawn) !== 0;
      if (input.json) {
        return void printSafeJson(ctx, { ok: true, action: "cdn.withdraw", site: member.target.key, key, alreadyWithdrawn, deleted: false });
      }
      say(ctx, `${key} ${alreadyWithdrawn ? "was withdrawn already" : "is withdrawn"}: no longer offered; a link already handed out keeps working.`);
    },
  }),
];
