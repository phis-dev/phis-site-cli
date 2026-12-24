import type { PhisSiteContext } from "./context.mts";
import { PhisSiteRefusal } from "./refusal.mts";

/** `list`: a value flag that may be given more than once. */
export type PhisSiteFlagKind = "string" | "boolean" | "list";

/**
 * One command of `phis-site`. The parser, the help and the hand-over to the Site's copy all read this one
 * record, so a command cannot exist for one of them and not for another.
 */
export type PhisSiteCommand = {
  /** The words that name it, e.g. `module media sync`. */
  name: string;
  /** Its usage: the first line starts `phis-site <name>`, further lines are indented text. */
  usage: string;
  /** Its own flags; `--site`, `--path`, `--json` and `--help` belong to every command. */
  flags?: Record<string, PhisSiteFlagKind>;
  /** The most words it takes after its name; none unless said. */
  maxArguments?: number;
  /** Its first word, where given, is the Site's key (instead of `--site`). */
  keyArgument?: true;
  /**
   * `host`: the copy that was started runs it. `site`: the host copy hands it to the copy the Site has in its
   * `node_modules`, so what writes a Site's files is the version the Site was made with.
   */
  copy: "host" | "site";
  /** Needs `flock`, systemd and polkit, so it is refused at once on any host but a Linux one. */
  linux?: true;
  /** Not listed in the usage: run by a unit, never by a person. */
  internal?: true;
  /** Returns the exit code; nothing is 0. */
  run(ctx: PhisSiteContext, input: PhisSiteInput): Promise<number | void>;
};

/** What a command line said, checked against its command's flags. */
export type PhisSiteInput = {
  command: PhisSiteCommand;
  /** The words after the command's name. */
  args: readonly string[];
  json: boolean;
  /** A value flag as given, trimmed; undefined where absent or empty. */
  flag(name: string): string | undefined;
  /** A value flag exactly as given, so that an empty value is one; undefined where absent. */
  raw(name: string): string | undefined;
  /** A value flag the command cannot do without. */
  requireFlag(name: string): string;
  switch(name: string): boolean;
  list(name: string): readonly string[];
};

export const PHIS_SITE_GLOBAL_FLAGS: Record<string, PhisSiteFlagKind> = {
  site: "string",
  path: "string",
  json: "boolean",
  help: "boolean",
};

export function createPhisSiteInput(input: {
  command: PhisSiteCommand;
  args: readonly string[];
  flags: ReadonlyMap<string, string | boolean>;
  lists: ReadonlyMap<string, readonly string[]>;
}): PhisSiteInput {
  const specification = { ...PHIS_SITE_GLOBAL_FLAGS, ...input.command.flags };
  // A flag read that the command never declared could never be given: a mistake of the code, not of the line.
  const assertDeclared = (name: string, kind: PhisSiteFlagKind) => {
    if (specification[name] !== kind) throw new TypeError(`phis-site ${input.command.name} declares no ${kind} flag --${name}.`);
  };
  const flag = (name: string) => {
    assertDeclared(name, "string");
    const value = input.flags.get(name);
    return typeof value === "string" ? value.trim() || undefined : undefined;
  };
  return {
    command: input.command,
    args: input.args,
    json: input.flags.get("json") === true,
    flag,
    raw(name) {
      assertDeclared(name, "string");
      const value = input.flags.get(name);
      return typeof value === "string" ? value : undefined;
    },
    requireFlag(name) {
      const value = flag(name);
      if (!value) throw new PhisSiteRefusal(`Missing --${name}.`);
      return value;
    },
    switch(name) {
      assertDeclared(name, "boolean");
      return input.flags.get(name) === true;
    },
    list(name) {
      assertDeclared(name, "list");
      return input.lists.get(name) ?? [];
    },
  };
}
