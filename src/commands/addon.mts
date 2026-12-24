import { readFileSync } from "node:fs";

import {
  PHIS_SITE_ADDON_REQUEST_NOTE_MAX,
  PhisSiteAddonRequestFlag,
  type PhisAddonSettingsResponse,
  type PhisAddonSettingView,
  type PhisSiteAddonCommandAnswer,
  type PhisSiteAddonCommandListAnswer,
  type PhisSiteAddonRequestListAnswer,
  type PhisSiteAddonRequestView,
} from "@phis/contracts/addon";

import type { PhisSiteCommand, PhisSiteInput } from "../command.mts";
import type { PhisSiteContext } from "../context.mts";
import { PhisHttpError } from "../http.mts";
import {
  memberCommand,
  openPhisSiteMember,
  PHIS_SITE_ANSWER_TIMEOUT_MS,
  printSafeJson,
  readPhisStdin,
  resolveFromCwd,
  say,
  type PhisSiteMember,
} from "../member.mts";
import { PhisSiteRefusal } from "../refusal.mts";

/** What Core takes of a command's input. */
const COMMAND_INPUT_MAX = 1024 * 1024;

function addonPath(addonId: string) {
  const match = /^(@[^/\s]+)\/([^/\s]+)$/u.exec(addonId);
  if (!match) throw new PhisSiteRefusal(`"${addonId}" is not an Add-on id (@scope/name).`);
  return `/addons/${encodeURIComponent(match[1]!)}/${encodeURIComponent(match[2]!)}`;
}

async function listAddons(member: PhisSiteMember) {
  return (await member.request<{ addons: { id: string; name: string }[] }>("/addons")).body.addons;
}

async function listCommands(member: PhisSiteMember, addonId: string) {
  return (await member.request<PhisSiteAddonCommandListAnswer>(`${addonPath(addonId)}/commands`)).body.commands;
}

function formatSetting(setting: PhisAddonSettingView) {
  const source = setting.value === null
    ? setting.required ? "(required, not set) " : "(not set) "
    : setting.value === setting.default ? "(default) " : "";
  const value = `${source}${setting.value === null ? "" : String(setting.value)}`.trim();
  return [setting.name, setting.type, value, setting.description ? `-- ${setting.description}` : ""].filter(Boolean).join("  ");
}

/** `--value` as the setting's declared type; an empty value is a value. */
function typedValue(setting: PhisAddonSettingView, value: string) {
  if (setting.type === "integer") {
    if (!/^-?\d+$/u.test(value)) throw new PhisSiteRefusal(`${setting.name} is a whole number.`);
    return Number(value);
  }
  if (setting.type === "boolean") {
    if (value !== "true" && value !== "false") throw new PhisSiteRefusal(`${setting.name} is true or false.`);
    return value === "true";
  }
  return value;
}

/** `--input <json|@file|->`; absent is null. */
async function readCommandInput(ctx: PhisSiteContext, input: PhisSiteInput): Promise<unknown> {
  const raw = input.flag("input");
  if (raw === undefined) return null;
  let text = raw;
  if (raw === "-") {
    text = await readPhisStdin(ctx);
  } else if (raw.startsWith("@")) {
    try {
      text = readFileSync(resolveFromCwd(ctx, raw.slice(1)), "utf8");
    } catch (error) {
      throw new PhisSiteRefusal(`${raw.slice(1)} cannot be read: ${(error as Error).message}`);
    }
  }
  if (Buffer.byteLength(text) > COMMAND_INPUT_MAX) throw new PhisSiteRefusal("The command input is larger than 1 MiB.");
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new PhisSiteRefusal(`--input is not JSON: ${(error as Error).message}`);
  }
}

function requestState(request: PhisSiteAddonRequestView) {
  const closed = Object.entries(PhisSiteAddonRequestFlag).filter(([, bit]) => (request.flags & bit) !== 0).map(([name]) => name.toLowerCase());
  if (closed.length > 0) return closed.join(", ");
  return request.closedAt ? "closed" : "open";
}

export const PHIS_SITE_ADDON_COMMANDS: readonly PhisSiteCommand[] = [
  memberCommand({
    name: "addon list",
    usage: `phis-site addon list
  The Add-ons installed for the Site.`,
    async run(ctx, input) {
      const member = openPhisSiteMember(ctx, input);
      const addons = await listAddons(member);
      if (input.json) return void printSafeJson(ctx, { ok: true, action: "addon.list", site: member.target.key, addons });
      if (addons.length === 0) say(ctx, "No Add-on is installed.");
      for (const addon of addons) say(ctx, `${addon.id}  ${addon.name}`);
    },
  }),
  memberCommand({
    name: "addon config",
    usage: `phis-site addon config --addon <@scope/name> [--name <setting> [--value <value> | --clear]]
  Shows an Add-on's settings, or sets or clears one.`,
    flags: { addon: "string", name: "string", value: "string", clear: "boolean" },
    async run(ctx, input) {
      const addonId = input.requireFlag("addon");
      const route = `${addonPath(addonId)}/settings`;
      const name = input.flag("name");
      // An empty value is one, which `input.flag` cannot tell from none.
      const value = input.switch("clear") ? undefined : input.raw("value");
      if (input.switch("clear") && input.raw("value") !== undefined) throw new PhisSiteRefusal("Pass --value or --clear, not both.");
      if (!name && (value !== undefined || input.switch("clear"))) throw new PhisSiteRefusal("--value and --clear need --name.");
      const member = openPhisSiteMember(ctx, input);
      let { settings } = (await member.request<PhisAddonSettingsResponse>(route)).body;
      const find = () => {
        const found = settings.find((setting) => setting.name === name);
        if (!found) throw new PhisSiteRefusal(`${addonId} declares no setting named "${name}".`);
        return found;
      };
      if (name) {
        const setting = find();
        if (value !== undefined || input.switch("clear")) {
          const next = input.switch("clear") ? null : typedValue(setting, value!);
          settings = (await member.request<PhisAddonSettingsResponse>(route, { method: "PUT", json: { [name]: next }, look: "phis-site addon config" })).body.settings;
        }
      }
      const base = { ok: true, addon: addonId, site: member.target.key };
      if (input.json) return void printSafeJson(ctx, name ? { ...base, setting: find() } : { ...base, settings });
      if (name) say(ctx, formatSetting(find()));
      else if (settings.length === 0) say(ctx, `${addonId} declares no settings.`);
      else for (const setting of settings) say(ctx, formatSetting(setting));
    },
  }),
  memberCommand({
    name: "addon commands",
    usage: `phis-site addon commands [--addon <@scope/name>]
  The commands the Site's Add-ons offer, and whether you may run each.`,
    flags: { addon: "string" },
    async run(ctx, input) {
      const only = input.flag("addon");
      if (only !== undefined) addonPath(only);
      const member = openPhisSiteMember(ctx, input);
      const ids = only !== undefined ? [only] : (await listAddons(member)).map((addon) => addon.id);
      const addons = [];
      for (const addonId of ids) {
        try {
          addons.push({ addonId, commands: await listCommands(member, addonId) });
        } catch (error) {
          // Installed on the server but not there for this Site: nothing to list, unless it was named.
          if (only !== undefined || !(error instanceof PhisHttpError) || error.status !== 404) throw error;
        }
      }
      if (input.json) return void printSafeJson(ctx, { ok: true, action: "addon.commands", addons });
      for (const addon of addons.filter((entry) => only !== undefined || entry.commands.length > 0)) {
        say(ctx, addon.addonId);
        if (addon.commands.length === 0) say(ctx, "  (no commands)");
        for (const entry of addon.commands) {
          say(ctx, `  ${entry.id}  ${entry.description}${entry.permitted ? "" : "  (not permitted)"}`);
          if (entry.input) say(ctx, `      input: ${entry.input}`);
        }
      }
      if (only === undefined && addons.every((entry) => entry.commands.length === 0)) say(ctx, "No installed Add-on offers commands.");
    },
  }),
  memberCommand({
    name: "addon command",
    usage: `phis-site addon command --addon <@scope/name> --command <command id> [--input <json|@file|->]
  Runs one of an Add-on's commands as you. The answer is printed as JSON; exit code 1 where it was refused.`,
    flags: { addon: "string", command: "string", input: "string" },
    async run(ctx, input) {
      const addonId = input.requireFlag("addon");
      const commandId = input.requireFlag("command");
      const route = `${addonPath(addonId)}/commands/${encodeURIComponent(commandId)}`;
      const value = await readCommandInput(ctx, input);
      const member = openPhisSiteMember(ctx, input);
      // 422: the command ran and refused; its answer is the outcome.
      const { body } = await member.request<PhisSiteAddonCommandAnswer>(route, {
        method: "POST",
        json: { input: value },
        accept: [422],
        look: "what the Add-on itself shows; the command may still be running",
        timeoutMs: PHIS_SITE_ANSWER_TIMEOUT_MS,
      });
      printSafeJson(ctx, body);
      return body.ok ? 0 : 1;
    },
  }),
  memberCommand({
    name: "addon request",
    usage: `phis-site addon request --addon <@scope/name> [--note <text>]
  Asks the operator for an Add-on.`,
    flags: { addon: "string", note: "string" },
    async run(ctx, input) {
      const addonId = input.requireFlag("addon");
      addonPath(addonId);
      const note = input.flag("note");
      if (note !== undefined && note.length > PHIS_SITE_ADDON_REQUEST_NOTE_MAX) {
        throw new PhisSiteRefusal(`--note is at most ${PHIS_SITE_ADDON_REQUEST_NOTE_MAX} characters.`);
      }
      const member = openPhisSiteMember(ctx, input);
      const { body } = await member.request<PhisSiteAddonRequestView>("/admin/addon-requests", {
        method: "POST",
        json: { addonId, ...(note === undefined ? {} : { note }) },
        look: "phis-site addon requests",
      });
      if (input.json) return void printSafeJson(ctx, body);
      say(ctx, `Asked the operator for ${body.addonId} (request ${body.id}).`);
    },
  }),
  memberCommand({
    name: "addon request withdraw",
    usage: `phis-site addon request withdraw --id <request id>
  Takes an open request back; phis-site addon requests names the ids.`,
    flags: { id: "string" },
    async run(ctx, input) {
      const id = input.requireFlag("id");
      const member = openPhisSiteMember(ctx, input);
      await member.request(`/admin/addon-requests?${new URLSearchParams({ id })}`, {
        method: "DELETE",
        look: "phis-site addon requests",
      });
      if (input.json) return void printSafeJson(ctx, { ok: true, action: "addon.request.withdraw", site: member.target.key, id });
      say(ctx, `Withdrew request ${id}.`);
    },
  }),
  memberCommand({
    name: "addon requests",
    usage: `phis-site addon requests
  What the Site asked for, newest first, with the operator's answers.`,
    async run(ctx, input) {
      const member = openPhisSiteMember(ctx, input);
      const { body } = await member.request<PhisSiteAddonRequestListAnswer>("/admin/addon-requests");
      if (input.json) return void printSafeJson(ctx, body);
      if (body.requests.length === 0) say(ctx, "The Site has asked for no Add-on.");
      for (const request of body.requests) {
        say(ctx, `${request.addonId}  ${requestState(request)}  ${request.createdAt}  ${request.id}`);
        if (request.note) say(ctx, `    note: ${request.note}`);
        if (request.answer) say(ctx, `    answer: ${request.answer}`);
      }
    },
  }),
];
