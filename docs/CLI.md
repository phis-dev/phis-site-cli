# phis-site

The CLI of a PhiS Site, on the host that runs the Site. It creates the Site's files, builds releases, switches
them, restarts instances and keeps the Site's Modules. It has no database: what it needs to know of Core it
asks over Core's routes with the Site's own key. The Core host's CLI is `phis` (`@phis/server`).

```text
npm install -g @phis/site-cli          the host's copy
phis-site <command> [--site <key>] [--path <site directory>] [--json]
phis-site <command> --help
```

## Naming the Site

`--site <key>` on every command; `init`, `reconcile`, `update` and `credential generate` also take the key as
their first word. It may be left out when the working directory lies inside the Site: inside the `sourcePath`
of a host file, or below a directory with the scaffold's manifest. `--path` names the Site's directory instead
of the host file's `sourcePath`; on a development machine without a host file it is the only way, and then
commands that need instances or the static pool are refused.

## Host files and files in the Site

| File | Written by | Holds |
|---|---|---|
| `/etc/phis/sites/<key>.json` | the operator (`phis site config host`) | source path, static pool, build unit, instances (port, link, unit, runtime directory) |
| `/etc/phis/host.json` | the operator | optional: `hostId`, `concurrentBuilds`, `buildLockDirectory` |
| `/var/lib/phis-site/build-locks/build-<n>.lock` | the operator | the build slots of the host |
| `config/phis-site-credential` | `credential generate` | the Site's key, 0600 |
| `config/phis-member-token` | `token set` | a member's token, 0600 |
| `config/site-runtime.json` | `init` | Core's address, the Site's public address |
| `config/phis-modules.json` | `init`, `module add`/`del` | the Module packages the Site is built with; in the Site's git |
| `current`, `current@<n>` | `release use` | link to the release an instance runs |
| `.phis/releases/<id>/` | `update` | releases |
| `.phis/release-history.json` | `release use`, `rollback` | what each instance ran before the last of them |
| `.phis/npm-cache/`, `.phis/home/` | `--install`, `update` | the package manager's cache, and a home for an account that has none it can write |
| `.phis/build/` | `update`, the build unit | `request.json`, `result.json`, `build.log` |

A secret file that its group or others may read or write (any bit of `077`) stops the command; write them
0600. No key or token is ever printed or passed as an argument.

`config/phis-modules.json` must be there, also for a Site without Modules: `{"formatVersion":1,"modules":[]}`,
which `init` writes. Without it `update`, `module ...`, `report --development` and `check` stop, and
`reconcile` does not make it. For a Site that existed before 0.18 the list is on the Core host, in the stage's
`config/phis-modules.json` under `sites.<key>.modules` (no entry: no Modules):
`{"formatVersion":1,"modules":[<those entries>]}`.

## The host's copy and the Site's copy

The Site has `@phis/site-cli` as a devDependency with an exact version. The host's copy runs the commands marked
"host copy" below and hands the others to `<site>/node_modules/@phis/site-cli`; the Site's copy never hands on.
A missing or broken copy (one that does not answer `--version` within 30 s included) stops the command and
names `phis-site reconcile <key> --install`.

**No command runs as root**; only `--help` and `--version` do. Each works in the Site's tree, which the Site's
account can rewrite. Run them as that account (`sudo -u <owner> phis-site ...`, the account the Site's units
run as). A command handed to the Site's copy, and `--install`, are also refused to any account that does not
own the Site's directory.

The Site's copy is started in the Site's directory, so `sudo -u` works from a directory the account cannot
enter. Relative `--path`, `--file`, `--out`, `--token-file` and `--input @<file>` still mean what they mean
where the command was typed; `--spec` is relative to the Site's `package.json`.

Before any call to Core, the Site's copy, its `@phis/ui` and Core must share Major.Minor; otherwise the command
stops and names all three. The host's copy may be of another minor version for its own commands.

## Platforms

On Linux every command runs. On any other system (Windows, macOS) `update`, `build-run`, `release ...`,
`restart`, `drain`, `undrain` and `static ...` are refused at once: building and running a Site takes `flock`,
systemd and polkit. There `credential generate`, `init`, `reconcile` (with `--install`), `module ...`, `check`,
`report --development`, `actions-key rotate` and the member-token commands run. Host files and instances are a
Linux host's, so `report` without `--development` has nothing to report from. Windows has no POSIX file modes:
a key or token is written without the protection of 0600 and its mode is not checked, so the folder's own
access rights are what guard it. macOS checks the modes as Linux does.

## Exit codes and output

`0` success, `1` refused or failed, `3` the change on this host holds but Core could not be told (send the
report again with `phis-site report`). `--json` prints one JSON value on stdout; warnings and the package
manager's output go to stderr. A refusal is a message without a stack trace.

## Commands

<!-- commands:start -->
- `credential generate` (host copy)
- `init` (host copy)
- `reconcile` (host copy)
- `update` (the Site's copy)
- `release list` (host copy)
- `release use` (host copy)
- `release rollback` (host copy)
- `release prune` (host copy)
- `restart` (host copy)
- `report` (host copy)
- `drain` (host copy)
- `undrain` (host copy)
- `static sync` (host copy)
- `static list` (host copy)
- `actions-key rotate` (host copy)
- `module list` (the Site's copy)
- `module add` (the Site's copy)
- `module del` (the Site's copy)
- `module sync` (the Site's copy)
- `module check` (the Site's copy)
- `module media sync` (the Site's copy)
- `module media list` (the Site's copy)
- `module media bind` (the Site's copy)
- `module products sync` (the Site's copy)
- `module products list` (the Site's copy)
- `check` (the Site's copy)
- `token set` (the Site's copy)
- `token show` (the Site's copy)
- `token remove` (the Site's copy)
- `export` (the Site's copy)
- `import` (the Site's copy)
- `publish` (the Site's copy)
- `area show` (the Site's copy)
- `area modules` (the Site's copy)
- `area set` (the Site's copy)
- `area revert` (the Site's copy)
- `theme list` (the Site's copy)
- `theme use` (the Site's copy)
- `page list` (the Site's copy)
- `page reset` (the Site's copy)
- `translations status` (the Site's copy)
- `translations export` (the Site's copy)
- `translations import` (the Site's copy)
- `member list` (the Site's copy)
- `member add` (the Site's copy)
- `role set` (the Site's copy)
- `grant show` (the Site's copy)
- `grant set` (the Site's copy)
- `grant remove` (the Site's copy)
- `grant team` (the Site's copy)
- `locale list` (the Site's copy)
- `locale add` (the Site's copy)
- `locale del` (the Site's copy)
- `locale default` (the Site's copy)
- `addon list` (the Site's copy)
- `addon config` (the Site's copy)
- `addon commands` (the Site's copy)
- `addon command` (the Site's copy)
- `addon request` (the Site's copy)
- `addon request withdraw` (the Site's copy)
- `addon requests` (the Site's copy)
- `cdn list` (the Site's copy)
- `cdn publish` (the Site's copy)
- `cdn withdraw` (the Site's copy)
- `media import` (the Site's copy)
<!-- commands:end -->

### Setting up

`phis-site credential generate [<key>] [--out <file>]` writes a new key, 0600, to
`config/phis-site-credential` or `<file>`, and prints its SHA-256. On the Core host:
`phis site credential add --site <key> --sha256 <hash>`. An existing file is never replaced.

`phis-site init <key> --api-base-url <url> [--package-manager pnpm|npm|yarn|bun] [--install]` asks Core for the
Site and Core's version with the key (`GET /api/v1/site`, `GET /api/v1/site/build-report`) and writes the
scaffold of that Major.Minor. A refusal writes nothing; a disabled Site answers 404, and the operator enables it
with `phis site enable --key <key>`. The directory may hold only the Site's secret files before. An `init` that
was interrupted leaves `.phis/init-pending`; run the same `init` again to finish it (`reconcile` refuses until
then).

`phis-site reconcile [<key>] [--package-manager ...] [--install]` needs the npm registry only. It adds what the
scaffold has and the Site lacks (`package.json` is added to, never reset), repairs files the scaffold owns, and
appends to an existing `.gitignore` the lines for the member token, `current`, `current@*`, `.phis/build/`,
`.phis/release-history.json`, `.phis/switch.lock`, `.phis/npm-cache/` and `.phis/home/`. It refuses a
scaffold manifest that names a path outside the Site, and writes nothing through a linked directory or file.
`--install` installs, the Site's copy of `phis-site` among the dependencies. The package manager caches in
`.phis/npm-cache` unless `npm_config_cache` is set; an account without a writable home gets `.phis/home`.

### Building

`phis-site update [<key>] [--use] [--package-manager ...]` reconciles, installs, writes `src/generated/` from
the Module list and the installed packages (so a fresh clone builds with its Modules), hands the Modules' pictures and
product proposals to Core, typechecks, builds, keeps the result in `.phis/releases/<id>/` and adds its build
files to the static pool. Before it installs it checks that it may write the pool, that every
instance link leads to a release, and the versions. The release's `release.json` names `siteCliVersion` and the
Module packages with their installed versions. After the build Core is told (`build-report`, no instance runs
the new release yet). `--use` then switches all instances as `release use` does.

Where the host file names a `buildUnit`, `update` writes `.phis/build/request.json` and starts that unit
(`systemctl start --no-ask-password`); the unit runs the internal command `build-run <key>`, which waits for a
free build slot, builds and writes `result.json` and `build.log` (0600). Without one (development) the command
builds itself, behind the same lock: `flock` on `build-<n>.lock` in `buildLockDirectory`, `concurrentBuilds`
slots (one by default). A killed build frees its slot. Interrupting `update` does not stop the unit: the next
`update` says that the earlier build is still running and waits for it before it asks for its own.

A build needs the Site's key, because `next build` runs the Site's code, which asks Core. The build unit loads it
(`LoadCredential`, rendered by `phis site config systemd` from Core 0.18.1 on). A build that `update` runs itself
gets `CREDENTIALS_DIRECTORY=<site>/config`, the directory of `config/phis-site-credential`, unless the variable
is set already; without that file `update` stops before it installs. `next dev` and `next start` run by hand
need the variable set the same way.

Where the unit answers with no release, `update` asks `systemctl show -p Result` of it. On `oom-kill` the build
was ended for lack of memory -- by `buildMemoryMaxMb`, the Site's slice or the host -- and `update` says so,
naming `buildMemoryMaxMb`. A build switches nothing: the running Site is not touched.

### Releases and instances

`phis-site release list` shows the releases on this host, newest first.

`phis-site release use <id> [--instance <n>] [--drain-wait <seconds>]`, per instance, one after another:

1. The release is complete; its build files are in the static pool. An instance link that leads nowhere is
   named and left out here: switching is how it is left.
2. What every instance runs is written to `.phis/release-history.json`.
3. With several instances the instance is drained first and given `--drain-wait` seconds (10).
4. `current@<n>.next` is written and renamed over the link.
5. `systemctl restart --no-ask-password <unit>`.
6. Up to 120 s for `GET 127.0.0.1:<port>/api/site/ready` to say `ready: true` with `release` = the new id.
7. Otherwise the link goes back, the unit is restarted, the command fails; the other instances keep theirs.
8. Core is told. If only that fails, the switch holds and the exit code is 3.

SIGINT, SIGTERM and SIGHUP during a switch do the same as step 7 and print the state the instance is left in.
Where putting back fails too, the command prints what is left to do by hand, and an instance it could not
verify stays drained where there are several. A first switch that fails (no release to go back to) leaves the
unit running what did not come up: `systemctl stop <unit>` as root.

One `release use`, `rollback`, `restart` or `release prune` of a Site runs at a time on a host; a second one is
refused at once. A build that finishes meanwhile waits up to 15 minutes for it before it prunes the static pool,
and leaves the pool as it is after that (`release use` adds the release's files itself).

`phis-site release rollback [--instance <n>]` puts every instance back to what it ran before the last `release
use` or `rollback`. An instance already there (its switch had failed) is left alone and named. A second
`rollback` therefore returns to the release just left.

`phis-site release prune --keep <n>` removes releases that are not among the newest `n`, run nowhere, are not
what `rollback` leads to and are not in the static pool, and staging directories older than a day that cut-short
builds left.

`phis-site restart [--instance <n>] [--drain-wait <seconds>]` restarts the units one after another, draining
where there are several, and waits until each is ready.

`phis-site report [--development]` tells Core what this host holds (host id from `/etc/phis/host.json`, else the
machine's name). `--development` reports the installed Module packages of a development server. Releases built
before 0.18 name no packages and are left out, with a note. While an instance runs such a release, nothing is
reported (exit code 3): a report without it would tell Core that what it serves is not there. A report larger
than Core takes leaves out the oldest releases that no instance runs, with a note.

`phis-site drain [--instance <n>]` / `undrain` create or remove the `drain` file in the instance's runtime
directory; readiness answers 503 while it is there. All instances without `--instance`.

`phis-site static sync [--release <id>]...` adds the named releases, or the running ones, to the static pool and
prunes it (the newest `staticPoolReleases`, every running release and the ones just added are kept).
`phis-site static list` shows the pool.

`phis-site actions-key rotate` replaces `config/next-server-actions-key`; it takes effect once every instance
runs a release built after it.

### Modules

`module list`, `add --package <@scope/name> [--spec <spec>]`, `del --package <name> [--force]`, `sync`,
`check [--package <name>]`. The list is `config/phis-modules.json`; `add`, `del` and `sync` write the
projection under `src/generated/`. `del` asks Core where the Module's blocks stand on published pages
(`GET /api/v1/site/module-usage`) and refuses while there are any, or while Core cannot be asked, unless
`--force`.

`module media sync | list | bind --package <name> --key <name> (--asset <id> | --folder <id> | --reset)`
and `module products sync | list` move the pictures and product proposals the packages declare to Core with the
Site's key. Proposed products are taken when a Site Admin activates the package in the Builder.

### Checking

`phis-site check [--url <base url>]` reports the three versions and Core, the Modules the running Site had to
deactivate (asked of the Site with its key, at the first instance or `--url`), Module pictures missing, and
running releases the static pool lacks. Exit code 1 where something is wrong. `--url` takes https, or http on
this host only, since the Site's key is sent to it.

## Member-token commands

These act as a person. They speak to the running Site on this host
(`http://127.0.0.1:<port>/api/site`, the first instance of the host file) or at `--url <address>`, with the
person's member token and the Site's key; the Site relays to Core, and the person's own rights apply, narrowed by the token's scopes.
`--json` prints what the route answers. Text a server sends is printed with control characters removed.

A development machine has no host file (`/etc/phis/sites/<key>.json`): name the Site's directory with `--path`
(or run inside it) and its address with `--url http://127.0.0.1:<port>`. `--url` follows the rule of `check`:
any `https:` address, or `http:` on this host only (loopback), because the Site's key and the member token
travel in the request. Every command takes it except `token set`; `token remove` needs it only with `--revoke`.

Every command takes `--token-file <file>` to read another token file than `config/phis-member-token`. Each is
run by the Site's copy and compares only that copy with the Site's `@phis/ui` (Major.Minor); no extra call
asks Core for its version. A Site that does not run is named with its port and `phis-site restart`; nothing is
retried. A refusal for a missing scope says which scopes the token lacks.

A write ends in one of three ways: written (Core said so), refused (Core answered that it did not write), or
unknown: a `504`, a `5xx` that is not Core's answer, a connection lost or a wait given up after the request was
sent. For an unknown outcome the command names the route and the parts concerned and where to look; Core may
still be writing, so do not restart the Site, and look before running the command again. What earlier calls of
the same command wrote is always listed. `phis-site` waits at most 290 s for one answer and says so when it is
the one that gave up.

A member token is made in the person's account on the Site; only `token set|show|remove` manage its file.

| Command | Scopes | Routes below `/api/site` |
|---|---|---|
| `token set` | none | none |
| `token show`, `token remove --revoke` | any | `GET`/`DELETE token` |
| `export`, `area show`, `theme list` | Read | `POST cms/export` |
| `import` (parts other than settings, translations) | Structure; with `--publish` also Content, Publish | `POST cms/import`, `cms/import/publish` |
| `import` of translations / settings | Content, Publish / Settings | `POST cms/import/translations`, `cms/import/settings` |
| `publish` | Structure, Publish; Pages and structure also Content; a structure without `--preset` also Read | `POST cms/*/publish`, `cms/export` |
| `area modules`, `area set` | Read, and as `import` | `cms/export`, `cms/import*` |
| `area revert` | Structure; with `--publish` as `publish` | `POST cms/revisions/restore`, `cms/area*/publish` |
| `theme use` | Read, Structure, Publish | `GET cms/theme`, `POST cms/theme/publish` |
| `page list` / `page reset` | Read / Read, Structure, Publish | `GET cms/pages`, `DELETE cms/page/override` |
| `translations status`, `export` / `import` | Read / Content, Publish | `GET`, `PATCH editor/translations` |
| `member list`, `member add`, `role set` | Members | `admin/users` |
| `grant show`, `set`, `remove`, `team` | Members | `admin/users`, `grants/*` |
| `locale list`, `add`, `del`, `default` | Settings | `admin/locales` |
| `addon list`, `commands` | Read | `addons`, `addons/*/*/commands` |
| `addon config` | Settings | `addons/*/*/settings` |
| `addon command` | Commands | `POST addons/*/*/commands/*` |
| `addon request`, `request withdraw`, `requests` | Settings | `admin/addon-requests` |
| `cdn list` | Read | `GET admin/cdn` |
| `cdn publish`, `withdraw` | Media, Publish | `admin/cdn/uploads*`, `admin/cdn/files/*/withdraw` |
| `media import` | Media; a `--folder` path also Read | `media/folders`, `media/uploads/*`, `PATCH media/*` |

### The token

`phis-site token set [--file <file>]` reads the token from standard input (hidden at a terminal) or from a
file, checks its form and writes it 0600, without asking the Site. It is never an argument or an environment
value. `token show` prints label, member, roles, scopes and expiry, never the token. `token remove` deletes
the file; `--revoke` asks Core first and keeps the file where that fails.

### Export, import, publish

`phis-site export --out <file.json> [--parts <part,...>] [--only <scope>]...` writes a transfer file (the same
format as `phis site export`; without `--parts` all but `settings`), whole or not at all, 0640.
`--only pages:public/about --only theme:main` cuts it to single things; an import writes only what stands in a
file and deletes nothing, so one Page or Theme can be changed this way.
Text and images written on a Module's Page or on a header and footer the Site never saved travel too, in the
`pages` and `structure` parts; `--only pages:<area>@<module>#<preset>` and `--only structure:<area>` name them.
An import writes them on the same Widgets (drafts; live with `--publish`), prints one line a Page
(`... content(s) on no stored tree`) and lists each in `--json` (`contents`, `contentsApplied`). A draft of one
has no Page Draft for `phis-site publish`: publish it in the Editor, or import with `--publish`. A file written
by an earlier PhiS (version 1) is refused; export the Site again.

`phis-site import --file <file.json> [--parts <part,...>] [--dry-run] [--publish] [--force]
[--ignore-module-fingerprint]` splits the file over the import routes, since each asks another right. Every
route is first asked with a dry run; only when all of them would write, the parts are written in the order
settings, Builder parts, translations. One refusal in that round and nothing is written. A later write that
fails leaves the earlier ones, which are listed, followed by the route whose outcome is unknown and the ones not
sent. Without `--publish` the Builder parts become Working Drafts; settings and translations are live at once.
`--force` writes over open Drafts. `--ignore-module-fingerprint` skips the refusal of a file whose Module
packages differ from the Site's, the refusal where no host has reported a release (`no_build_report`) and, then,
the "Module not built" check; the Site's own validation of Widget configs still runs. A part larger than the
Site takes (32 MiB for Builder parts, 10 MiB for translations and settings) is refused before sending: cut the
file down. The routes are planned separately, so translations into a locale that the same file's settings add
are refused until the settings are imported (`--parts settings`). `--json` adds `routes`, one entry per route;
`publish` is what the command was asked.

A file holds one value per Widget, the one that was exported: the published one, else the current one. An import
writes a Widget's text or picture only where the file's value differs from what the Site would export for it.
Where it is the same, nothing is written: a newer edit that is not published stays as it is, and `--publish` does
not put it live. Where the file does carry a different value for a Widget, the file wins: it is written as a new
current version, over an unpublished edit too. The earlier versions stay stored, but no command or page lists or
restores them: to keep such an edit, publish it on the Site and put it into the file (export again) before you
import.

`phis-site publish --only <scope>... [--revision <id>] [--preset <module id>#<preset key>]
[--texts-by-others publish|keep]` publishes the open Working Drafts of the named scopes, as a publish in the
Builder does. That is not the same as `import --publish`: a Page or structure goes live with every text of its
tree that is not published yet, also ones the source of an import never published, and texts the source had
withdrawn are not taken off the live Site. The answer says how many texts were published and how many withdrawn
ones stay offline. A structure Draft is named by the shell the published structure stands on (read with the
export, which needs Read); `--preset` names another. Publishing a Theme makes it the live one. The first failure
stops the command and it says what is live by then.

Where texts of the tree were last changed by somebody else, nothing of that scope is published and they are
listed (Widget, writer, date, words). `--texts-by-others publish` publishes exactly the versions listed in that
answer, `keep` leaves them drafts with the published versions live. Should the texts change in between, they are
listed again and nothing is published.

### Areas, Themes, Pages, translations

`area show|modules|set|revert` and `theme use` take the flags of `phis area` and `phis theme use`.
`area set` changes a node's config, not a Widget's content: a patch of the field that holds a Widget's text or
picture is refused (change it in the Builder or the Editor, or in the value of an export that you import). The
content of every Widget is left as it is, so a text or picture with a newer edit that is not published keeps that
edit, and `--publish` does not put it live.
`area revert --publish` publishes a structure as the Builder does: every text of that tree that is not published
yet goes live with it, which `phis area revert --publish` on the Core host does not do. It takes
`--texts-by-others` as `publish`; where it stops, the reverted tree stays a Draft and the command names the
`publish` line that takes it live. `theme list`
shows the stored published Themes. `page list` lists what the Site stores; `page reset --area <area> --preset
<key> [--module <id>]` deletes the Site's version of a Module's Page (`--force`; without it only a report).
`phis page reset --path` has no counterpart: `--path` names the Site's directory here.

`translations status|export|import` work on the Site's own store, not the global one (`phis translations`).
The route takes 200 translations a call, so a longer file is sent in slices, all checked with a dry run first;
each call is its own transaction.

### Members, grants, locales

`member list [--search <text>] [--type staff|customer] [--page <n>] [--page-size <n>]`; `member add` needs
`--first-name` and `--last-name` (the route asks for both). `role set --user <email|id> --roles <list|none>`
reads the member's record and saves it with the named roles; a member without first and last name is refused
by the Site. A member token never changes an address or sends a password mail. `grant show|set|remove|team`
as `phis grant`, under the rules of the grant routes (nobody grants to themselves). Naming a person by e-mail
searches the member list; a ladder Manager without the right to it uses the user id. `role set` and `grant team`
read the record and save it whole, and the routes take no version: an edit made in between is overwritten. `locale
list|add|del|default --locale <code>`.

A member token cannot change an Admin or Maintainer, or make anybody one (`403 member_token_role_reserved`): the
rule covers the roles of a person, granting, revoking and disabling. A token with the Members right may still
change a Team's grants (`grant team`), and with them the Core roles and ladder levels every member of that Team
holds through it, a Maintainer among them. A Team can never hold Admin, Maintainer or Staff.

### Add-ons, CDN, Media

`addon config` sets a value as the setting's declared type. `addon command` runs a command as yourself; the
answer is JSON, exit code 1 where the Add-on refused. `addon request --addon <@scope/name> [--note <text>]`
asks the operator, `addon requests` shows the requests and answers, `addon request withdraw --id <id>` takes an
open one back.

`cdn list|publish|withdraw` work on public files; Private files and `withdraw --delete` are the operator's
(`phis cdn`). `publish` hashes the file part by part, sends the parts the storage lacks through the Site,
completes and waits until Core has hashed the file. Running the same command again carries a failed upload on;
where an earlier run had completed it, the command waits for Core or, once the file is published with the same
size and SHA-256, says so and ends well (finding a published file needs Read).

`media import` runs the Site's upload for each file: a session, the bytes (through the Site, or straight to the
signed address of an S3 storage, which gets no Site or member key), a report where they fail, finalize. Bytes
already in the library are answered as `existing`. An interrupted multipart upload is carried on by running
the command again. A refused file does not stop the others; the exit code is 1. A failure that stops the whole
run (the token is over, the Site does not answer, an unknown finalize) prints the report of the files done so
far, with their ids and the Folders made, before the error; with `--json` as `{ok: false, files, madeFolders,
stoppedAt, notTried}`.
