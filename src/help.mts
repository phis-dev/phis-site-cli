import { PHIS_SITE_GLOBAL_FLAGS, type PhisSiteCommand } from "./command.mts";

function listed(commands: readonly PhisSiteCommand[]) {
  return commands.filter((command) => !command.internal);
}

function indent(text: string, by: string) {
  return text.split("\n").map((line) => `${by}${line}`).join("\n");
}

export function renderPhisSiteUsage(commands: readonly PhisSiteCommand[], version: string) {
  return [
    `phis-site ${version}: the CLI of a PhiS Site, on the Site's host.`,
    "",
    "Usage: phis-site <command> [--site <key>] [--path <site directory>] [--json]",
    "  --site may be left out inside the Site's directory. phis-site <command> --help explains one command.",
    "",
    ...listed(commands).map((command) => indent(command.usage, "  ")),
    "",
    "  phis-site --version",
    "  Reference: docs/CLI.md",
  ].join("\n");
}

export function renderPhisSiteCommandHelp(command: PhisSiteCommand) {
  const own = Object.entries(command.flags ?? {});
  const flags = [...own, ...Object.entries(PHIS_SITE_GLOBAL_FLAGS)]
    .map(([name, kind]) => (kind === "boolean" ? `--${name}` : kind === "list" ? `--${name} <value>...` : `--${name} <value>`));
  return [
    indent(command.usage, "  "),
    "",
    command.copy === "site"
      ? "  Run by the copy of phis-site in the Site's node_modules."
      : "  Run by the phis-site that was started.",
    `  Flags: ${flags.join(" ")}`,
  ].join("\n");
}

/** The commands as docs/CLI.md lists them, between its markers. */
export function renderPhisSiteCommandList(commands: readonly PhisSiteCommand[]) {
  return listed(commands)
    .map((command) => `- \`${command.name}\` (${command.copy === "site" ? "the Site's copy" : "host copy"})`)
    .join("\n");
}
