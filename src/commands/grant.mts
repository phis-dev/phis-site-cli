import { isPhiLadderKey, PHI_BASE_ROLE_OPTIONS, PHI_TEAM_GRANTABLE_ROLE_MASK } from "@phis/contracts/access";
import type { PhiTeamGrants, PhiUserStanding } from "@phis/contracts/levels";

import type { PhisSiteCommand, PhisSiteInput } from "../command.mts";
import { memberCommand, openPhisSiteMember, printSafeJson, say } from "../member.mts";
import { resolvePhisMemberId } from "../members.mts";
import { PhisSiteRefusal } from "../refusal.mts";
import { namePhisRoleTags } from "./shared.mts";

/** `PhiGroupMembershipFlags`: each level holds those below it. */
const LEVELS: Readonly<Record<string, number>> = { member: 1, author: 3, editor: 7, manager: 15 };

function readLevel(name: string | undefined, what: string) {
  const value = name ? LEVELS[name.toLowerCase()] : undefined;
  if (!value) throw new PhisSiteRefusal(`${what} must be member, author, editor or manager.`);
  return value;
}

function readDutyMask(list: string | undefined) {
  return (list ?? "").split(",").map((entry) => entry.trim()).filter(Boolean).reduce((mask, entry) => {
    const bit = Number(entry);
    if (!Number.isInteger(bit) || bit < 0 || bit > 4) throw new PhisSiteRefusal(`--duties takes duty bits 0 to 4, not "${entry}".`);
    return mask | (1 << bit);
  }, 0);
}

function readLadder(input: PhisSiteInput, name = "ladder") {
  const ladder = input.requireFlag(name);
  if (!isPhiLadderKey(ladder)) throw new PhisSiteRefusal(`--${name} must be a ladder key such as @scope/name.`);
  return ladder;
}

function readRoleFlags(list: string) {
  if (list === "none") return 0;
  return list.split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean).reduce((flags, key) => {
    const option = PHI_BASE_ROLE_OPTIONS.find((entry) => entry.value === key);
    if (!option) throw new PhisSiteRefusal(`--core-roles names "${key}", which is no Core role.`);
    return flags | option.flag;
  }, 0);
}

export const PHIS_SITE_GRANT_COMMANDS: readonly PhisSiteCommand[] = [
  memberCommand({
    name: "grant show",
    usage: `phis-site grant show --user <email|user id>
  A member's standing: Core roles and each ladder's level and duties, with where each comes from.`,
    flags: { user: "string" },
    async run(ctx, input) {
      const who = input.requireFlag("user");
      const member = openPhisSiteMember(ctx, input);
      const userId = await resolvePhisMemberId(member, who);
      const { body } = await member.request<{ standing: PhiUserStanding }>(`/grants/standing?userId=${userId}`);
      const { standing } = body;
      if (input.json) return void printSafeJson(ctx, { ok: true, action: "grant.show", site: member.target.key, userId, standing });
      const origin = (entry: { kind: string; groupId?: number; groupName?: string }) =>
        entry.kind === "personal" ? "own grant" : `through Team ${entry.groupName} (#${entry.groupId})`;
      if (standing.ladders.length === 0 && standing.coreRoles.origins.length === 0) {
        say(ctx, `User ${userId} holds no level and no role at ${member.target.key}.`);
        return;
      }
      for (const entry of standing.coreRoles.origins) {
        const roles = PHI_BASE_ROLE_OPTIONS.filter((option) => (entry.flags & option.flag) !== 0).map((option) => option.value);
        say(ctx, `Core roles ${namePhisRoleTags(roles)}  ${origin(entry.origin)}`);
      }
      for (const ladder of standing.ladders) {
        const from = ladder.origins.map((entry) => origin(entry.origin)).join(", ");
        say(ctx, `${ladder.ladder}  level ${ladder.level}  duties ${ladder.duties}  ${from}`
          + `${ladder.inactiveReason ? `  inactive (${ladder.inactiveReason})` : ""}`);
      }
    },
  }),
  memberCommand({
    name: "grant set",
    usage: `phis-site grant set --user <email|user id> --ladder <@scope/name> --level member|author|editor|manager [--duties <bit,...>]
  Grants a member's own level and duties on a ladder, replacing the earlier grant.`,
    flags: { user: "string", ladder: "string", level: "string", duties: "string" },
    async run(ctx, input) {
      const who = input.requireFlag("user");
      const grant = {
        ladder: readLadder(input),
        level: readLevel(input.flag("level"), "--level"),
        duties: readDutyMask(input.flag("duties")),
      };
      const member = openPhisSiteMember(ctx, input);
      const userId = await resolvePhisMemberId(member, who);
      const { body } = await member.request<{ grant: { level: number; duties: number } | null }>("/grants/personal", {
        method: "PUT",
        json: { userId, grant },
        look: "phis-site grant show",
      });
      if (input.json) return void printSafeJson(ctx, { ok: true, action: "grant.set", site: member.target.key, userId, grant: body.grant });
      say(ctx, `Granted ${grant.ladder} level ${body.grant?.level ?? grant.level}, duties ${body.grant?.duties ?? grant.duties} to user ${userId}.`);
    },
  }),
  memberCommand({
    name: "grant remove",
    usage: `phis-site grant remove --user <email|user id> --ladder <@scope/name>
  Takes a member's own grant on a ladder back.`,
    flags: { user: "string", ladder: "string" },
    async run(ctx, input) {
      const who = input.requireFlag("user");
      const ladder = readLadder(input);
      const member = openPhisSiteMember(ctx, input);
      const userId = await resolvePhisMemberId(member, who);
      await member.request("/grants/personal", { method: "DELETE", json: { userId, ladder }, look: "phis-site grant show" });
      if (input.json) return void printSafeJson(ctx, { ok: true, action: "grant.remove", site: member.target.key, userId, ladder });
      say(ctx, `User ${userId} holds no own grant on ${ladder}.`);
    },
  }),
  memberCommand({
    name: "grant team",
    usage: `phis-site grant team --group <id> [--core-roles <role,...>|none]
                [--ladder <@scope/name> --max-level member|author|editor [--duty <bit>:<team level>]...]
                [--remove-ladder <@scope/name>]
  What a Team carries for its members; without a change flag it is only shown.`,
    flags: { group: "string", "core-roles": "string", ladder: "string", "max-level": "string", duty: "list", "remove-ladder": "string" },
    async run(ctx, input) {
      const group = input.requireFlag("group");
      if (!/^[1-9]\d*$/u.test(group)) throw new PhisSiteRefusal("--group is a group id.");
      const groupId = Number(group);
      const coreRoles = input.flag("core-roles");
      const ladder = input.flag("ladder") === undefined ? undefined : readLadder(input);
      const removeLadder = input.flag("remove-ladder");
      const duties = input.list("duty").map((entry) => {
        const [bit, name] = entry.split(":");
        const duty = Number(bit);
        if (!Number.isInteger(duty) || duty < 0 || duty > 4) throw new PhisSiteRefusal(`--duty takes <bit>:<team level>, not "${entry}".`);
        return { duty, minTeamLevel: readLevel(name, `--duty ${entry}: the team level`) };
      });
      if (!ladder && (input.flag("max-level") !== undefined || duties.length > 0)) {
        throw new PhisSiteRefusal("--max-level and --duty belong to --ladder.");
      }
      const maxLevel = ladder ? readLevel(input.flag("max-level"), "--max-level") : 0;
      const roleFlags = coreRoles === undefined ? undefined : readRoleFlags(coreRoles);
      if (roleFlags !== undefined && (roleFlags & ~PHI_TEAM_GRANTABLE_ROLE_MASK) !== 0) {
        throw new PhisSiteRefusal("A Team never carries Admin, Maintainer or Staff.");
      }
      const member = openPhisSiteMember(ctx, input);
      let { team } = (await member.request<{ team: PhiTeamGrants }>(`/grants/teams?groupId=${groupId}`)).body;
      const changes = roleFlags !== undefined || ladder !== undefined || removeLadder !== undefined;
      if (changes) {
        let ladders: PhiTeamGrants["ladders"] = team.ladders.filter((entry) => entry.ladder !== removeLadder && entry.ladder !== ladder);
        if (ladder) ladders = [...ladders, { ladder, maxLevel, duties } as PhiTeamGrants["ladders"][number]];
        team = (await member.request<{ team: PhiTeamGrants }>("/grants/teams", {
          method: "PUT",
          json: { groupId, coreRoleFlags: roleFlags ?? team.coreRoleFlags, ladders },
          look: `phis-site grant team --group ${groupId}`,
        })).body.team;
      }
      if (input.json) return void printSafeJson(ctx, { ok: true, action: "grant.team", site: member.target.key, team });
      if (changes) say(ctx, `Team ${groupId} now carries:`);
      for (const line of JSON.stringify(team, null, 2).split("\n")) say(ctx, line);
    },
  }),
];
