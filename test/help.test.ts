import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { PHIS_SITE_GLOBAL_FLAGS } from "../src/command.mts";
import { PHIS_SITE_COMMANDS } from "../src/commands/index.mts";
import { createPhisSiteContext } from "../src/context.mts";
import { renderPhisSiteCommandList, renderPhisSiteUsage } from "../src/help.mts";
import { runPhisSite } from "../src/main.mts";

const source = path.join(import.meta.dirname, "..", "src", "commands");

describe("phis-site help and parser stay in step", () => {
  it("names every command once, with a usage that starts with its name", () => {
    const names = PHIS_SITE_COMMANDS.map((command) => command.name);
    expect(new Set(names).size).toBe(names.length);
    for (const command of PHIS_SITE_COMMANDS) {
      expect(command.usage.split("\n")[0]).toMatch(new RegExp(`^phis-site ${command.name}(?:\\s|$)`, "u"));
    }
  });

  it("shows every flag of a command in its usage, and no flag it does not take", () => {
    for (const command of PHIS_SITE_COMMANDS) {
      const shown = new Set([...command.usage.matchAll(/--([a-z][a-z-]*)/gu)].map((match) => match[1]!));
      const taken = Object.keys(command.flags ?? {});
      expect({ command: command.name, missing: taken.filter((flag) => !shown.has(flag)) }).toEqual({ command: command.name, missing: [] });
      const known = new Set([...taken, ...Object.keys(PHIS_SITE_GLOBAL_FLAGS)]);
      const first = command.usage.split("\n")[0]!;
      const unknown = [...first.matchAll(/--([a-z][a-z-]*)/gu)].map((match) => match[1]!).filter((flag) => !known.has(flag));
      expect({ command: command.name, unknown }).toEqual({ command: command.name, unknown: [] });
    }
  });

  it("reads no flag from the line that a command does not declare", () => {
    const declared = new Set([...Object.keys(PHIS_SITE_GLOBAL_FLAGS), ...PHIS_SITE_COMMANDS.flatMap((command) => Object.keys(command.flags ?? {}))]);
    for (const file of readdirSync(source)) {
      for (const match of readFileSync(path.join(source, file), "utf8").matchAll(/input\.(?:flag|requireFlag|switch|list)\("([a-z-]+)"\)/gu)) {
        expect(declared.has(match[1]!), `${file}: --${match[1]}`).toBe(true);
      }
    }
  });

  it("lists every command in the usage but the ones only a unit runs", () => {
    const usage = renderPhisSiteUsage(PHIS_SITE_COMMANDS, "0.0.0");
    for (const command of PHIS_SITE_COMMANDS) {
      expect(usage.includes(`  phis-site ${command.name}`), command.name).toBe(!command.internal);
    }
  });

  it("prints one command's help without finding a Site", async () => {
    const out: string[] = [];
    const ctx = createPhisSiteContext({ cwd: "/", out: (line) => { out.push(line); } });
    expect(await runPhisSite(["release", "use", "--help"], ctx)).toBe(0);
    expect(out.join("\n")).toMatch(/^ {2}phis-site release use <release id>[\s\S]*--instance <value>/u);
  });

  it("is what docs/CLI.md lists under Commands", () => {
    const doc = readFileSync(path.join(import.meta.dirname, "..", "docs", "CLI.md"), "utf8");
    const start = doc.indexOf("<!-- commands:start -->");
    const end = doc.indexOf("<!-- commands:end -->");
    expect(start).toBeGreaterThan(0);
    expect(doc.slice(start + "<!-- commands:start -->".length, end).trim()).toBe(renderPhisSiteCommandList(PHIS_SITE_COMMANDS));
  });
});
