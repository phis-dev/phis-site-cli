import { describe, expect, it } from "vitest";

import { parsePhisSiteArgv } from "../src/argv.mts";
import { PHIS_SITE_COMMANDS } from "../src/commands/index.mts";

const parse = (...argv: string[]) => parsePhisSiteArgv(argv, PHIS_SITE_COMMANDS);

describe("the phis-site command line", () => {
  it("takes a value that starts with a dash as the value, and reads --flag=value", () => {
    expect(parse("module", "add", "--package", "-x", "--spec=--y").flags.get("package")).toBe("-x");
    expect(parse("module", "add", "--package=@a/b", "--spec=").flags.get("spec")).toBe("");
  });

  it("finds the longest command and keeps its arguments", () => {
    const parsed = parse("--site", "acme", "release", "use", "2026-01", "--instance", "2");
    expect(parsed.command?.name).toBe("release use");
    expect(parsed.words).toEqual(["release", "use", "2026-01"]);
    expect(parse("module", "media", "bind", "--reset").command?.name).toBe("module media bind");
  });

  it("refuses a flag the command does not read, a flag given twice and a value on a switch", () => {
    expect(() => parse("update", "acme", "--as", "me")).toThrow(/phis-site update does not take --as/u);
    expect(() => parse("release", "prune", "--keep", "1", "--keep=2")).toThrow(/takes --keep once/u);
    expect(() => parse("module", "del", "--force=yes")).toThrow(/switch and takes no value/u);
    expect(() => parse("drain", "--instance")).toThrow(/--instance needs a value/u);
    expect(() => parse("drain", "-x")).toThrow(/Unknown flag: -x/u);
  });

  it("reads a list flag once per value, in order", () => {
    const parsed = parse("static", "sync", "--release", "a", "--release=b");
    expect(parsed.lists.get("release")).toEqual(["a", "b"]);
    expect(parsed.flags.has("release")).toBe(false);
  });

  it("leaves a line that names no command for the dispatcher to name", () => {
    expect(parse("frobnicate", "--hard").command).toBeNull();
  });
});
