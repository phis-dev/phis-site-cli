import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type { PhisSiteContext } from "./context.mts";
import { assertPhisSiteRunner, type PhisSiteTarget } from "./host.mts";
import { PhisSiteRefusal } from "./refusal.mts";

/** Set for the Site's copy, which therefore never hands a command on again. */
export const PHIS_SITE_CLI_HANDOVER = "PHIS_SITE_CLI_HANDOVER";

export function isPhisSiteCopy(ctx: PhisSiteContext) {
  return ctx.env[PHIS_SITE_CLI_HANDOVER] === "1";
}

export function resolvePhisSiteCopyFile(siteRoot: string) {
  return path.join(siteRoot, "node_modules", "@phis", "site-cli", "dist", "phis-site.mjs");
}

function remedy(target: PhisSiteTarget) {
  return `Run phis-site reconcile ${target.key} --install.`;
}

/**
 * Started in the Site's directory: the caller's may be one the Site's account cannot enter (`sudo -u phis`
 * typed in `/root`). Paths on the line were made absolute before.
 */
function runNode(ctx: PhisSiteContext, cwd: string, args: readonly string[], stdio: "inherit" | "pipe", timeoutMs?: number) {
  return new Promise<{ code: number; stdout: string }>((resolve, reject) => {
    const child = spawn(ctx.execPath, [...args], {
      cwd,
      env: { ...ctx.env, [PHIS_SITE_CLI_HANDOVER]: "1" } as NodeJS.ProcessEnv,
      stdio: stdio === "inherit" ? "inherit" : ["ignore", "pipe", "ignore"],
    });
    let stdout = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`it did not answer within ${timeoutMs / 1000} s`));
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout });
    });
  });
}

/**
 * Runs the command line with the Site's own copy of `phis-site`. A copy that is missing or does not start
 * stops the command: running the host's copy instead would write the Site's files with another version
 * without anyone knowing.
 */
export async function handOverToPhisSiteCopy(ctx: PhisSiteContext, target: PhisSiteTarget, argv: readonly string[]) {
  const file = resolvePhisSiteCopyFile(target.root);
  if (!existsSync(file)) {
    throw new PhisSiteRefusal(`${target.key} has no phis-site of its own (${file} does not exist). ${remedy(target)}`);
  }
  // The copy is a file the Site's account writes: started by another user it would run with that user's rights.
  assertPhisSiteRunner(ctx, target.root, `The phis-site of ${target.key}`);
  // Asked first: a copy that cannot even say its version is broken, which the command's own failure would not tell.
  let version: string;
  try {
    version = (JSON.parse(readFileSync(path.join(file, "..", "..", "package.json"), "utf8")) as { version: string }).version;
    const probe = await runNode(ctx, target.root, [file, "--version"], "pipe", ctx.handoverProbeTimeoutMs);
    if (probe.code !== 0 || probe.stdout.trim() !== version) {
      throw new Error(`it answers --version with exit code ${probe.code} and "${probe.stdout.trim()}", its package is ${version}`);
    }
  } catch (error) {
    throw new PhisSiteRefusal(`The phis-site of ${target.key} at ${file} is broken: ${(error as Error).message}. ${remedy(target)}`);
  }
  const handed = argv.includes("--path") || argv.some((value) => value.startsWith("--path="))
    ? [...argv]
    : [...argv, "--path", target.root];
  return (await runNode(ctx, target.root, [file, ...handed], "inherit")).code;
}
