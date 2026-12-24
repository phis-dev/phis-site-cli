import path from "node:path";

import { PHIS_SITE_GLOBAL_FLAGS, type PhisSiteCommand, type PhisSiteFlagKind } from "./command.mts";
import { PhisSiteRefusal } from "./refusal.mts";

/**
 * Reading a `phis-site` command line. A flag is read by what its command says it is, so a value that begins
 * with `-` stays a value and a mistyped flag stops the command instead of being ignored.
 */
export type PhisSiteArgv = {
  command: PhisSiteCommand | null;
  /** The words that are not flags, the command's own name included. */
  words: string[];
  flags: Map<string, string | boolean>;
  lists: Map<string, string[]>;
};

type Token = { flag: false; value: string } | { flag: true; raw: string; name: string; inline: string | undefined };

function readToken(current: string): Token {
  if (!current.startsWith("-") || current === "-") return { flag: false, value: current };
  // A single dash is no flag of this CLI; only the pass that knows the values says so.
  if (!current.startsWith("--")) return { flag: true, raw: current, name: "", inline: undefined };
  const equals = current.indexOf("=");
  const raw = equals >= 0 ? current.slice(0, equals) : current;
  return { flag: true, raw, name: raw.slice(2), inline: equals >= 0 ? current.slice(equals + 1) : undefined };
}

/** The words that name the command, before its flags are known: only the global flags' kinds are certain. */
function findWords(argv: readonly string[]) {
  const words: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = readToken(argv[index]!);
    if (!token.flag) {
      words.push(token.value);
      continue;
    }
    if (token.inline !== undefined || PHIS_SITE_GLOBAL_FLAGS[token.name] === "boolean") continue;
    const next = argv[index + 1];
    if (next !== undefined && (PHIS_SITE_GLOBAL_FLAGS[token.name] === "string" || !next.startsWith("-"))) index += 1;
  }
  return words;
}

/** The longest run of leading words that names a command. */
export function resolvePhisSiteCommand(words: readonly string[], commands: readonly PhisSiteCommand[]) {
  for (let length = words.length; length > 0; length -= 1) {
    const name = words.slice(0, length).join(" ");
    const command = commands.find((entry) => entry.name === name);
    if (command) return command;
  }
  return null;
}

/** The flags whose value names a file or directory as the caller sees it. */
const PATH_FLAGS: ReadonlySet<string> = new Set(["path", "file", "out", "token-file"]);

/**
 * The line with every path made absolute from the caller's directory, for a program that is started in
 * another one. `--input @<file>` names a file behind its `@`; `--spec` is read relative to the Site's
 * `package.json` and stays.
 */
export function absolutePhisSitePathArgv(argv: readonly string[], command: PhisSiteCommand, cwd: string) {
  const specification: Record<string, PhisSiteFlagKind> = { ...PHIS_SITE_GLOBAL_FLAGS, ...command.flags };
  const absolute = (name: string, value: string) => {
    if (PATH_FLAGS.has(name)) return value.trim() ? path.resolve(cwd, value.trim()) : value;
    if (name === "input" && value.startsWith("@") && value.length > 1) return `@${path.resolve(cwd, value.slice(1))}`;
    return value;
  };
  const rewritten = [...argv];
  for (let index = 0; index < argv.length; index += 1) {
    const token = readToken(argv[index]!);
    if (!token.flag || !token.name || specification[token.name] === "boolean") continue;
    if (token.inline !== undefined) {
      rewritten[index] = `${token.raw}=${absolute(token.name, token.inline)}`;
      continue;
    }
    index += 1;
    if (argv[index] !== undefined) rewritten[index] = absolute(token.name, argv[index]!);
  }
  return rewritten;
}

export function parsePhisSiteArgv(argv: readonly string[], commands: readonly PhisSiteCommand[]): PhisSiteArgv {
  const command = resolvePhisSiteCommand(findWords(argv), commands);
  const specification: Record<string, PhisSiteFlagKind> = { ...PHIS_SITE_GLOBAL_FLAGS, ...command?.flags };
  const label = command ? `phis-site ${command.name}` : "phis-site";
  const parsed: PhisSiteArgv = { command, words: [], flags: new Map(), lists: new Map() };

  for (let index = 0; index < argv.length; index += 1) {
    const token = readToken(argv[index]!);
    if (!token.flag) {
      parsed.words.push(token.value);
      continue;
    }
    if (!token.name) throw new PhisSiteRefusal(`Unknown flag: ${token.raw}. See phis-site --help.`);
    const kind = specification[token.name];
    if (!kind) {
      // No command matched: the refusal should name the command, not one of its flags.
      if (!command) continue;
      throw new PhisSiteRefusal(`${label} does not take ${token.raw}. See phis-site ${command.name} --help.`);
    }
    if (kind === "boolean") {
      if (token.inline !== undefined) throw new PhisSiteRefusal(`${token.raw} is a switch and takes no value.`);
      if (parsed.flags.has(token.name)) throw new PhisSiteRefusal(`${label} takes ${token.raw} once.`);
      parsed.flags.set(token.name, true);
      continue;
    }
    const value = token.inline ?? argv[index + 1];
    if (value === undefined) throw new PhisSiteRefusal(`${token.raw} needs a value.`);
    if (token.inline === undefined) index += 1;
    if (kind === "list") {
      parsed.lists.set(token.name, [...(parsed.lists.get(token.name) ?? []), value]);
      continue;
    }
    // Given twice, one of the two would win without a word.
    if (parsed.flags.has(token.name)) throw new PhisSiteRefusal(`${label} takes ${token.raw} once.`);
    parsed.flags.set(token.name, value);
  }
  return parsed;
}
