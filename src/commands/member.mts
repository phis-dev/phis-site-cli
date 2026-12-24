import { PHI_BASE_ROLE_OPTIONS } from "@phis/contracts/access";

import type { PhisSiteCommand, PhisSiteInput } from "../command.mts";
import { memberCommand, openPhisSiteMember, printSafeJson, say } from "../member.mts";
import { resolvePhisMemberId, type PhisSiteUserPage } from "../members.mts";
import { PhisSiteRefusal } from "../refusal.mts";
import { namePhisRoleTags, readWholeNumberFlag } from "./shared.mts";

type UserDetail = {
  user: {
    id: number;
    email: string;
    firstName: string;
    lastName: string;
    companyName: string;
    roleTags: string[];
  };
};

function readRoles(input: PhisSiteInput) {
  const raw = input.requireFlag("roles");
  const roles = raw === "none" ? [] : raw.split(",").map((role) => role.trim().toLowerCase()).filter(Boolean);
  const known = PHI_BASE_ROLE_OPTIONS.map((option) => option.value) as readonly string[];
  const unknown = roles.filter((role) => !known.includes(role));
  if (unknown.length > 0) throw new PhisSiteRefusal(`No Core role "${unknown.join(", ")}"; the roles are ${known.join(", ")}, or none.`);
  return roles;
}

export const PHIS_SITE_MEMBER_COMMANDS: readonly PhisSiteCommand[] = [
  memberCommand({
    name: "member list",
    usage: `phis-site member list [--search <text>] [--type staff|customer] [--page <n>] [--page-size <n>]
  The Site's members, one page at a time.`,
    flags: { search: "string", type: "string", page: "string", "page-size": "string" },
    async run(ctx, input) {
      const type = input.flag("type");
      if (type !== undefined && type !== "staff" && type !== "customer") throw new PhisSiteRefusal("--type is staff or customer.");
      const query = new URLSearchParams({
        page: String(readWholeNumberFlag(input, "page", { min: 1, max: 1_000_000 }) ?? 1),
        pageSize: String(readWholeNumberFlag(input, "page-size", { min: 1, max: 100 }) ?? 50),
      });
      const search = input.flag("search");
      if (search !== undefined) query.set("search", search);
      if (type !== undefined) query.set("accountType", type);
      const member = openPhisSiteMember(ctx, input);
      const { body } = await member.request<PhisSiteUserPage>(`/admin/users?${query}`);
      if (input.json) return void printSafeJson(ctx, body);
      say(ctx, `${body.total} member(s) of ${member.target.key}, page ${body.page}:`);
      for (const row of body.rows) {
        say(ctx, `  ${row.id}  ${row.email}  ${row.name || "-"}  ${namePhisRoleTags(row.effectiveRoleTags)}${row.enabled ? "" : "  disabled"}`);
      }
    },
  }),
  memberCommand({
    name: "member add",
    usage: `phis-site member add --email <email> --first-name <name> --last-name <name>
  Makes a person a plain member of the Site, as the Users page does; a new account is mailed a setup link.`,
    flags: { email: "string", "first-name": "string", "last-name": "string" },
    async run(ctx, input) {
      const json = { email: input.requireFlag("email"), firstName: input.requireFlag("first-name"), lastName: input.requireFlag("last-name") };
      const member = openPhisSiteMember(ctx, input);
      const { body } = await member.request<{ userId: number; email: string; linkedExistingAccount?: boolean }>("/admin/users", {
        method: "POST",
        json,
        look: "phis-site member list",
      });
      if (input.json) return void printSafeJson(ctx, body);
      say(ctx, body.linkedExistingAccount
        ? `${body.email} (user ${body.userId}) has an account already and is now a member of ${member.target.key}.`
        : `Added ${body.email} (user ${body.userId}) to ${member.target.key}.`);
    },
  }),
  memberCommand({
    name: "role set",
    usage: `phis-site role set --user <email|user id> --roles <role,...|none>
  Sets a member's own Core roles to exactly these (admin, maintainer, builder, publisher, author, supporter,
  accountant, staff).`,
    flags: { user: "string", roles: "string" },
    async run(ctx, input) {
      const roles = readRoles(input);
      const who = input.requireFlag("user");
      const member = openPhisSiteMember(ctx, input);
      const userId = await resolvePhisMemberId(member, who);
      // The route saves the whole record, so what is not being changed goes back as it was read.
      const { user } = (await member.request<UserDetail>(`/admin/users?userId=${userId}`)).body;
      const { body } = await member.request<{ email: string; roleTags: string[]; coreRoleFlags: number }>("/admin/users", {
        method: "PUT",
        json: {
          userId,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          companyName: user.companyName,
          roles,
          staff: roles.includes("staff"),
        },
        look: "phis-site member list",
      });
      const result = {
        userId,
        email: body.email,
        coreRoleFlags: body.coreRoleFlags,
        roleTags: body.roleTags,
        previousRoleTags: user.roleTags,
      };
      if (input.json) return void printSafeJson(ctx, result);
      say(ctx, `${result.email} on ${member.target.key}: ${namePhisRoleTags(result.roleTags)} (was ${namePhisRoleTags(result.previousRoleTags)}).`);
    },
  }),
];
