import { PhisHttpError } from "./http.mts";
import type { PhisSiteMember } from "./member.mts";
import { PhisSiteRefusal } from "./refusal.mts";

/** Naming a person of the Site by e-mail address or user id, for `role set` and `grant`. */

export type PhisSiteUserRow = {
  id: number;
  name: string;
  email: string;
  accountType: string;
  enabled: boolean;
  roleTags: string[];
  effectiveRoleTags: string[];
  lastLoginAt: string | null;
};

export type PhisSiteUserPage = { rows: PhisSiteUserRow[]; total: number; siteTotal: number; page: number; pageSize: number };

export async function resolvePhisMemberId(member: PhisSiteMember, who: string) {
  if (/^[1-9]\d*$/u.test(who)) return Number(who);
  const email = who.trim().toLowerCase();
  // The search matches parts of addresses and names, and the route has no exact filter: every page is read.
  for (let page = 1; ; page += 1) {
    const query = new URLSearchParams({ search: email, pageSize: "100", page: String(page) });
    let body: PhisSiteUserPage;
    try {
      ({ body } = await member.request<PhisSiteUserPage>(`/admin/users?${query}`));
    } catch (error) {
      if (!(error instanceof PhisHttpError) || error.status !== 403 || error.code?.startsWith("member_token_")) throw error;
      throw new PhisHttpError(
        `${error.message} Without the right to the member list, name the person by user id (--user <id>).`,
        error.status,
        error.body,
      );
    }
    const found = body.rows.find((row) => row.email === email);
    if (found) return found.id;
    if (body.rows.length === 0 || page * body.pageSize >= body.total) break;
  }
  throw new PhisSiteRefusal(`${who} is not a member of this Site.`);
}
