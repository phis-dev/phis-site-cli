import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

import type { PhisSiteContext } from "./context.mts";
import { readPhisHost } from "./host.mts";
import { PhisSiteRefusal } from "./refusal.mts";

/** flock's exit status for "somebody else holds it" (`--conflict-exit-code`), told apart from its errors. */
const LOCK_BUSY_EXIT = 75;
/** Below the build unit's `TimeoutStartSec`, so a waiting build ends with a message before systemd kills it. */
export const PHIS_LOCK_WAIT_MS = 5000_000;
const LOCK_RETRY_MS = 2000;

/** A lock held by `flock`, which runs `cat` on our pipe: the pipe closes when this process ends, so does the lock. */
export type PhisHeldLock = { release(): Promise<void> };

export function tryPhisLock(file: string): Promise<PhisHeldLock | "busy"> {
  const holder = spawn(
    "flock",
    ["--exclusive", "--nonblock", "--conflict-exit-code", String(LOCK_BUSY_EXIT), file,
      "/bin/sh", "-c", "echo locked && exec cat >/dev/null"],
    // Its own process group: a Ctrl-C at the terminal must not free the lock while this process still puts
    // an instance back. The pipe closes when this process ends, so it never outlives its holder.
    { stdio: ["pipe", "pipe", "pipe"], detached: true },
  );
  const exited = new Promise<number | null>((resolve, reject) => {
    holder.once("error", reject);
    holder.once("exit", resolve);
  });
  holder.stdin.on("error", () => undefined);
  let stderr = "";
  holder.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    holder.stdout.setEncoding("utf8").once("data", () => resolve({
      async release() {
        holder.stdin.end();
        await exited.catch(() => null);
      },
    }));
    exited.then((code) => {
      if (code === LOCK_BUSY_EXIT) resolve("busy");
      else reject(new PhisSiteRefusal(`flock on ${file} failed (exit ${code ?? "signal"}): ${stderr.trim() || "no message"}.`));
    }, (error: NodeJS.ErrnoException) => reject(error.code === "ENOENT"
      ? new PhisSiteRefusal("Builds are locked with flock(1) (util-linux), which is not installed here.")
      : error));
  });
}

/** Runs `work` while holding the first free of the lock files, waiting for one where all are taken. */
export async function withPhisLock<T>(
  ctx: PhisSiteContext,
  files: readonly string[],
  onWait: () => void,
  work: () => Promise<T>,
  /** A shorter wait, and what to do instead of refusing when it has passed. */
  limit?: { waitMs: number; onTimeout: () => T },
): Promise<T> {
  const deadline = ctx.now() + (limit?.waitMs ?? PHIS_LOCK_WAIT_MS);
  let announced = false;
  let held: PhisHeldLock | null = null;
  while (!held) {
    for (const file of files) {
      const attempt = await tryPhisLock(file);
      if (attempt !== "busy") {
        held = attempt;
        break;
      }
    }
    if (held) break;
    if (ctx.now() >= deadline) {
      if (limit) return limit.onTimeout();
      throw new PhisSiteRefusal(`${files.join(", ")} stayed locked: another build does not end.`);
    }
    if (!announced) onWait();
    announced = true;
    await ctx.sleep(LOCK_RETRY_MS);
  }
  try {
    return await work();
  } finally {
    await held.release();
  }
}

/** The host's build lock: `concurrentBuilds` slots (one unless `/etc/phis/host.json` says more). */
export async function withPhisBuildLock<T>(ctx: PhisSiteContext, onWait: () => void, work: () => Promise<T>) {
  const host = readPhisHost(ctx);
  const directory = host.buildLockDirectory ?? ctx.paths.buildLockDirectory;
  const slots = Array.from({ length: host.concurrentBuilds ?? 1 }, (_, index) => path.join(directory, `build-${index + 1}.lock`));
  if (!existsSync(directory)) {
    throw new PhisSiteRefusal(
      `${directory} does not exist. The operator creates it with its lock files: `
        + `install -d -m 0755 ${directory} && touch ${slots.join(" ")}`,
    );
  }
  return withPhisLock(ctx, slots, onWait, work);
}
