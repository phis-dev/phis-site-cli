import type { PhisSiteCommand } from "../command.mts";
import { memberCommand, openPhisSiteMember, printSafeJson, say, type PhisSiteMember } from "../member.mts";
import { PhisSiteRefusal } from "../refusal.mts";

type LocaleOption = string | { code: string };

type LocaleState = {
  site: { sourceLocale: string; defaultLocale: string; availableLocales: LocaleOption[] };
  platformLocales: { code: string }[];
};

const codeOf = (option: LocaleOption) => (typeof option === "string" ? option : option.code);

async function readLocales(member: PhisSiteMember) {
  const { body } = await member.request<LocaleState>("/admin/locales");
  return {
    sourceLocale: body.site.sourceLocale,
    defaultLocale: body.site.defaultLocale,
    availableLocales: body.site.availableLocales.map(codeOf),
    platformLocales: body.platformLocales.map(codeOf),
  };
}

/** The code as the platform spells it; one it does not offer is refused before anything is sent. */
function knownLocale(codes: readonly string[], given: string, what = "a locale of this installation (translation.supportedLocales)") {
  const found = codes.find((code) => code.toLowerCase() === given.toLowerCase());
  if (!found) throw new PhisSiteRefusal(`"${given}" is not ${what}: ${codes.join(", ")}.`);
  return found;
}

async function writeLocales(member: PhisSiteMember, defaultLocale: string, availableLocales: string[]) {
  const { body } = await member.request<{ site: { defaultLocale: string; availableLocales: LocaleOption[] } }>("/admin/locales", {
    method: "PATCH",
    json: { action: "site-locales", defaultLocale, availableLocales },
    look: "phis-site locale list",
  });
  return { defaultLocale: body.site.defaultLocale, availableLocales: body.site.availableLocales.map(codeOf) };
}

function change(name: "add" | "del" | "default", usage: string, apply: (
  state: Awaited<ReturnType<typeof readLocales>>,
  locale: string,
) => { defaultLocale: string; availableLocales: string[] }) {
  return memberCommand({
    name: `locale ${name}`,
    usage,
    flags: { locale: "string" },
    async run(ctx, input) {
      const given = input.requireFlag("locale");
      const member = openPhisSiteMember(ctx, input);
      const state = await readLocales(member);
      const next = apply(state, given);
      const written = await writeLocales(member, next.defaultLocale, next.availableLocales);
      if (input.json) {
        return void printSafeJson(ctx, { ok: true, action: `locale.${name}`, site: member.target.key, ...written });
      }
      say(ctx, `${member.target.key}: default ${written.defaultLocale}; offered ${written.availableLocales.join(", ")}.`);
    },
  });
}

export const PHIS_SITE_LOCALE_COMMANDS: readonly PhisSiteCommand[] = [
  memberCommand({
    name: "locale list",
    usage: `phis-site locale list
  The Site's locales and the ones this installation offers.`,
    async run(ctx, input) {
      const member = openPhisSiteMember(ctx, input);
      const state = await readLocales(member);
      if (input.json) return void printSafeJson(ctx, { ok: true, action: "locale.list", site: member.target.key, ...state });
      say(ctx, `${member.target.key}: source ${state.sourceLocale}, default ${state.defaultLocale}, offered ${state.availableLocales.join(", ")}.`);
      say(ctx, `  possible: ${state.platformLocales.join(", ")}`);
    },
  }),
  change("add", `phis-site locale add --locale <locale>
  Adds a locale to the Site's available locales.`, (state, given) => {
    const locale = knownLocale(state.platformLocales, given);
    if (state.availableLocales.includes(locale)) throw new PhisSiteRefusal(`The Site offers ${locale} already.`);
    return { defaultLocale: state.defaultLocale, availableLocales: [...state.availableLocales, locale] };
  }),
  change("del", `phis-site locale del --locale <locale>
  Takes a locale out of the Site's available locales; its translations stay stored.`, (state, given) => {
    const locale = knownLocale(state.availableLocales, given, "a locale the Site offers");
    if (locale === state.defaultLocale) throw new PhisSiteRefusal(`${locale} is the default locale; make another one the default first (locale default).`);
    return { defaultLocale: state.defaultLocale, availableLocales: state.availableLocales.filter((code) => code !== locale) };
  }),
  change("default", `phis-site locale default --locale <locale>
  Makes one of the Site's available locales the default.`, (state, given) => {
    const locale = knownLocale(state.availableLocales, given, "a locale the Site offers (locale add)");
    return { defaultLocale: locale, availableLocales: state.availableLocales };
  }),
];
