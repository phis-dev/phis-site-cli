import {
  buildPhiSiteReleaseArtifact,
  type PhiSiteScaffoldPackageManager,
  type runPhiSitePackageCommand,
} from "./scaffold.mts";
import { describeModuleMediaOutcome, syncModuleMediaWithWarnings, type PhisSiteCoreOpener } from "./module-media.mts";
import { describeModuleProductOutcome, syncModuleProducts } from "./module-products.mts";

/** Called after installation: media failures defer dependent proposals and still allow the build. */
export async function runSiteUpdateAfterInstall(input: {
  siteKey: string;
  siteRoot: string;
  packageNames: readonly string[];
  manager: PhiSiteScaffoldPackageManager;
  core: PhisSiteCoreOpener;
  siteCliVersion: string;
  /** The Site's Server Actions key, for the build only (instances.mts). */
  serverActionsKey: string;
  /** What else the build itself needs, outside the build unit: where the Site's key is (keys.mts). */
  buildEnv?: Record<string, string>;
  runPackage: typeof runPhiSitePackageCommand;
  out: (line: string) => void;
  warn: (line: string) => void;
  /** Takes what the package manager prints (the build unit's log). */
  output?: (chunk: Buffer) => void;
}) {
  const moduleMedia = await syncModuleMediaWithWarnings(input, input.warn);
  for (const item of moduleMedia?.items.filter((entry) => entry.status !== "unchanged") ?? []) {
    input.out(`  module media: ${describeModuleMediaOutcome(item)}`);
  }
  // Product proposals may name missing pictures; do not mutate them after an incomplete media import.
  const mediaFailed = moduleMedia === null || moduleMedia.refused.length > 0;
  const moduleProducts = mediaFailed ? null : await syncModuleProducts(input);
  if (mediaFailed) {
    const sourceArg = `'${input.siteRoot.replace(/'/g, "'\\''")}'`;
    input.warn(`Warning: Module product proposals deferred because Module media sync did not finish successfully. After fixing media, run phis-site module products sync --site ${input.siteKey} --path ${sourceArg}. Continuing with the Site build.`);
  }
  for (const item of moduleProducts?.items.filter((entry) => entry.status !== "taken") ?? []) {
    input.out(`  module products: ${describeModuleProductOutcome(item)}`);
  }
  await input.runPackage(input.siteRoot, input.manager, ["run", "typecheck"], {}, input.output);
  await input.runPackage(input.siteRoot, input.manager, ["run", "build"], {
    ...input.buildEnv,
    NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: input.serverActionsKey,
  }, input.output);
  const release = await buildPhiSiteReleaseArtifact(input.siteRoot, { siteCliVersion: input.siteCliVersion });
  return { moduleMedia, moduleProducts, release };
}
