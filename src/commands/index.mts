import type { PhisSiteCommand } from "../command.mts";
import { PHIS_SITE_ADDON_COMMANDS } from "./addon.mts";
import { PHIS_SITE_AREA_COMMANDS } from "./area.mts";
import { PHIS_SITE_CDN_COMMANDS } from "./cdn.mts";
import { PHIS_SITE_GRANT_COMMANDS } from "./grant.mts";
import { PHIS_SITE_LOCALE_COMMANDS } from "./locale.mts";
import { PHIS_SITE_MEDIA_COMMANDS } from "./media.mts";
import { PHIS_SITE_MEMBER_COMMANDS } from "./member.mts";
import { PHIS_SITE_PAGE_COMMANDS } from "./page.mts";
import { PHIS_SITE_THEME_COMMANDS } from "./theme.mts";
import { PHIS_SITE_TOKEN_COMMANDS } from "./token.mts";
import { PHIS_SITE_TRANSFER_COMMANDS } from "./transfer.mts";
import { PHIS_SITE_TRANSLATIONS_COMMANDS } from "./translations.mts";
import { PHIS_SITE_CHECK_COMMANDS } from "./check.mts";
import { PHIS_SITE_CREDENTIAL_COMMANDS } from "./credential.mts";
import { PHIS_SITE_INSTANCE_COMMANDS } from "./instances.mts";
import { PHIS_SITE_MODULE_COMMANDS } from "./module.mts";
import { PHIS_SITE_RELEASE_COMMANDS } from "./release.mts";
import { PHIS_SITE_SCAFFOLD_COMMANDS } from "./scaffold.mts";
import { PHIS_SITE_UPDATE_COMMANDS } from "./update.mts";

/**
 * Every command of `phis-site`, in the order the help lists them. The one list a new group of commands is
 * added to (docs/DEVELOPING.md).
 */
export const PHIS_SITE_COMMANDS: readonly PhisSiteCommand[] = [
  ...PHIS_SITE_CREDENTIAL_COMMANDS,
  ...PHIS_SITE_SCAFFOLD_COMMANDS,
  ...PHIS_SITE_UPDATE_COMMANDS,
  ...PHIS_SITE_RELEASE_COMMANDS,
  ...PHIS_SITE_INSTANCE_COMMANDS,
  ...PHIS_SITE_MODULE_COMMANDS,
  ...PHIS_SITE_CHECK_COMMANDS,
  ...PHIS_SITE_TOKEN_COMMANDS,
  ...PHIS_SITE_TRANSFER_COMMANDS,
  ...PHIS_SITE_AREA_COMMANDS,
  ...PHIS_SITE_THEME_COMMANDS,
  ...PHIS_SITE_PAGE_COMMANDS,
  ...PHIS_SITE_TRANSLATIONS_COMMANDS,
  ...PHIS_SITE_MEMBER_COMMANDS,
  ...PHIS_SITE_GRANT_COMMANDS,
  ...PHIS_SITE_LOCALE_COMMANDS,
  ...PHIS_SITE_ADDON_COMMANDS,
  ...PHIS_SITE_CDN_COMMANDS,
  ...PHIS_SITE_MEDIA_COMMANDS,
];
