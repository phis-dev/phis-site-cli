# Developing phis-site

`src/phis-site.mts` is the entry, `scripts/build.mjs` bundles it into `dist/phis-site.mjs` without runtime
dependencies. Sources import each other with the `.mts` extension. Only Node and `@phis/contracts`.

```text
src/main.mts            parse, help, hand-over, run; exit codes and error printing
src/command.mts         PhisSiteCommand, PhisSiteInput
src/commands/index.mts  the one list of commands
src/context.mts         everything a command takes from the machine
src/host.mts            /etc/phis files, which Site is meant
src/keys.mts            the secret files (read only where no group or other account may, written 0600 from the start)
src/http.mts            the two HTTP clients
src/site-access.mts     Core and the local Site for a Site directory, version rule
src/member.mts          what every member command shares: session, refusals, safe output
src/transfer.mts        transfer files, the split import
src/uploads.mts         parts and digests of an upload
src/media-import.mts    the Site's upload sequence for `media import`
```

## Adding commands

1. Write `src/commands/<group>.mts` exporting `readonly PhisSiteCommand[]`.
2. Add it to `PHIS_SITE_COMMANDS` in `src/commands/index.mts`. Nothing else is registered anywhere.

A command states `name` (its words), `usage` (first line `phis-site <name> ...`, every flag shown), `flags`
(`string`, `boolean`, `list`; `--site`, `--path`, `--json`, `--help` are every command's), `maxArguments`,
`keyArgument` where its first word is the Site's key, `copy` and `run(ctx, input)`. `copy: "site"` hands the
command to the Site's own copy; use it for whatever writes the Site's files or depends on the Site's version.
`run` returns the exit code (nothing is 0). It refuses by throwing `PhisSiteRefusal`, prints through `ctx.out`
and `ctx.err` only, and with `input.json` prints one JSON value on stdout.

List the new commands in `docs/CLI.md` between the `commands` markers (the test prints what it expects) and
describe them under "Member-token commands".

A usual command starts with

```ts
const target = resolvePhisCommandSite(ctx, input);   // key, root, host file
assertPhisSiteExists(target);
```

## The two HTTP clients

- Core, with the Site's key (T1): `openPhisSiteCore(ctx, target)` gives `{ client, state }` after the version
  rule; `lazyPhisSiteCore` does it only when something asks. Every call to Core starts there.
- The running Site, with a member's token (T2) and the Site's key: `openPhisSiteLocal(ctx, target,
  { instance?, tokenFile? })`. It reads both files itself and speaks to `http://127.0.0.1:<port>/api/site`;
  `route` is the part below `/api/site`, e.g. `client.request("/cms/export", { method: "POST", json: {} })`.

`request` returns `{ status, body }`; a status other than 2xx (or one named in `accept`) throws
`PhisHttpError` with `status`, the answer's `code` and `body`; no answer throws `PhisUnreachableError`.
No header ever reaches a message. Redirects are refused.

The token file is written with `writePhisSecretFile(file, token, { exclusive: false })`; `ctx.stdin` is where it
is read from.

## Member commands

Make them with `memberCommand` (run by the Site's copy, `--token-file`) and reach the Site with
`openPhisSiteMember(ctx, input)`, never with `ctx.fetch`: it applies the version rule, translates refusals
(Site not running, token over, missing scope) and sends nothing but `/api/site`. Print server text with `say`
or `printSafeJson`.

The version rule for these commands compares this copy with the `@phis/ui` installed in the Site, a local
read. No call to Core asks for its version: the Site process answers for its Core.

## Tests

`test/harness.ts`, `createTestHost({ instances?, buildUnit? })`: a temp directory with the host file, a Site tree
with `@phis/ui` and `@phis/site-cli` installed and its key, and a fake Core on an ephemeral loopback port.

- Core: `host.core.answers["POST /api/v1/x"] = (request) => ({ status, body })`; `host.core.requests` records
  what came.
- Site: replace `host.ctx.fetch` for `http://127.0.0.1:<port>/api/site/...` (the harness answers `/ready` itself,
  from `host.ready[port]` or the instance's link). `test/site-fake.ts` does that for the member commands.
- systemctl: `host.systemctl` records the calls, `host.systemctlCode` decides the exit code (and can run
  `build-run`).
- Package manager and registry: `host.ctx.runPackage`, `host.ctx.registry`; clock: `ctx.now`/`ctx.sleep`.
- Run a line with `host.run("release", "list", "--site", "acme")`; output is in `host.out` and `host.err`.
  The harness runs as the Site's copy (`PHIS_SITE_CLI_HANDOVER=1`); clear `ctx.env` for hand-over tests.

`test/help.test.ts` and `test/argv.test.ts` keep help, parser and docs in step.
