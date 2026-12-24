import { statSync } from "node:fs";

import { absolutePhisSitePathArgv, parsePhisSiteArgv } from "./argv.mts";
import { createPhisSiteInput, type PhisSiteCommand, type PhisSiteInput } from "./command.mts";
import { PHIS_SITE_CHECK_COMMANDS } from "./commands/check.mts";
import { PHIS_SITE_CREDENTIAL_COMMANDS } from "./commands/credential.mts";
import { PHIS_SITE_COMMANDS } from "./commands/index.mts";
import { PHIS_SITE_INSTANCE_COMMANDS } from "./commands/instances.mts";
import { PHIS_SITE_MODULE_COMMANDS } from "./commands/module.mts";
import { PHIS_SITE_RELEASE_COMMANDS } from "./commands/release.mts";
import { PHIS_SITE_SCAFFOLD_COMMANDS } from "./commands/scaffold.mts";
import { PHIS_SITE_UPDATE_COMMANDS } from "./commands/update.mts";
import { createPhisSiteContext, type PhisSiteContext } from "./context.mts";
import { handOverToPhisSiteCopy, isPhisSiteCopy } from "./handover.mts";
import { renderPhisSiteCommandHelp, renderPhisSiteUsage } from "./help.mts";
import { phisAccountName, resolvePhisCommandSite } from "./host.mts";
import { PhisSiteRefusal } from "./refusal.mts";
import { printablePhisText } from "./terminal.mts";

/**
 * The commands whose every line goes through `printablePhisText`. The member commands clean what a server
 * sends themselves, and some of them write file contents to stdout, which must stay as they are.
 */
const HOST_COMMANDS: ReadonlySet<PhisSiteCommand> = new Set([
  ...PHIS_SITE_CREDENTIAL_COMMANDS,
  ...PHIS_SITE_SCAFFOLD_COMMANDS,
  ...PHIS_SITE_UPDATE_COMMANDS,
  ...PHIS_SITE_RELEASE_COMMANDS,
  ...PHIS_SITE_INSTANCE_COMMANDS,
  ...PHIS_SITE_MODULE_COMMANDS,
  ...PHIS_SITE_CHECK_COMMANDS,
]);

/**
 * Every command works in the Site's tree, which the Site's account can rewrite: a link or a file it placed
 * there would be followed with the rights of whoever runs this, so none runs as root.
 */
function refusePhisSiteRoot(ctx: PhisSiteContext, input: PhisSiteInput) {
  let owner: { root: string; uid: number } | null = null;
  try {
    const { root } = resolvePhisCommandSite(ctx, input);
    owner = { root, uid: statSync(root).uid };
  } catch {
    // No Site named, or no directory of it yet: the answer is the same, without a name.
  }
  const remedy = owner === null
    ? "Run it as the account the Site's units run as (User= in the Site's build unit): sudo -u <account> phis-site ..."
    : owner.uid === 0
      ? `Give ${owner.root} to the account the Site's units run as (chown -R <account> ${owner.root}) and run it as that `
        + "account: sudo -u <account> phis-site ..."
      : `Run it as the owner of ${owner.root}: sudo -u ${phisAccountName(owner.uid)} phis-site ...`;
  return new PhisSiteRefusal(`phis-site does not run as root. ${remedy}`);
}

async function dispatch(ctx: PhisSiteContext, argv: readonly string[], commands: readonly PhisSiteCommand[]) {
  if (argv.length === 1 && argv[0] === "--version") {
    ctx.out(ctx.version);
    return 0;
  }
  if (argv.length === 0 || argv[0] === "help") {
    ctx.out(renderPhisSiteUsage(commands, ctx.version));
    return 0;
  }
  const parsed = parsePhisSiteArgv(argv, commands);
  const { command } = parsed;
  if (parsed.flags.get("help") === true) {
    ctx.out(command ? renderPhisSiteCommandHelp(command) : renderPhisSiteUsage(commands, ctx.version));
    return 0;
  }
  if (!command) {
    throw new PhisSiteRefusal(`Unknown command: ${parsed.words.join(" ")}. See phis-site --help.`);
  }
  const args = parsed.words.slice(command.name.split(" ").length);
  if (args.length > (command.maxArguments ?? 0)) {
    throw new PhisSiteRefusal(`phis-site ${command.name} does not take "${args[command.maxArguments ?? 0]}".`);
  }
  const input = createPhisSiteInput({ command, args, flags: parsed.flags, lists: parsed.lists });
  if (ctx.uid() === 0) throw refusePhisSiteRoot(ctx, input);
  if (command.linux && ctx.platform !== "linux") {
    throw new PhisSiteRefusal(
      `phis-site ${command.name} needs a Linux host and this one is ${ctx.platform}: building and running a Site `
        + "takes flock, systemd and polkit; docs/CLI.md says what runs where.",
    );
  }
  if (command.copy === "site" && !isPhisSiteCopy(ctx)) {
    const target = resolvePhisCommandSite(ctx, input);
    return handOverToPhisSiteCopy(ctx, target, absolutePhisSitePathArgv(argv, command, ctx.cwd));
  }
  // `--json` output stays as it is: `JSON.stringify` has escaped what a terminal would act on.
  const host = HOST_COMMANDS.has(command);
  const run: PhisSiteContext = host
    ? {
      ...ctx,
      out: input.json ? ctx.out : (line) => ctx.out(printablePhisText(line)),
      err: (line) => ctx.err(printablePhisText(line)),
    }
    : ctx;
  return (await command.run(run, input)) ?? 0;
}

/** One command line to its exit code. An expected refusal is its message; only a bug shows a stack. */
export async function runPhisSite(
  argv: readonly string[],
  ctx: PhisSiteContext = createPhisSiteContext(),
  commands: readonly PhisSiteCommand[] = PHIS_SITE_COMMANDS,
) {
  try {
    return await dispatch(ctx, argv, commands);
  } catch (error) {
    const bug = error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError;
    ctx.err(printablePhisText(bug ? String((error as Error).stack) : error instanceof Error ? error.message : String(error)));
    return error instanceof PhisSiteRefusal ? error.exitCode : 1;
  }
}
