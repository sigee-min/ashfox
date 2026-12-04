import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { digestBytes, exists, walk } from './fs.mjs';

const EXPECTED_SHOWCASE_IDENTITIES = [
  'models/griffin_boss',
  'models/red_fox',
  'models/goblin_raider',
];

export const checkShowcaseManifest = (
  showcaseManifest,
  canonicalWorkspaceRelativePath,
  failures,
) => {
  const manifestIdentities =
    showcaseManifest.entries?.map((entry) => `${entry.packageName}/${entry.entryName}`) ?? [];
  if (
    showcaseManifest.format !== 'ashfox-showcase' ||
    showcaseManifest.version !== 1 ||
    showcaseManifest.workspace?.path !== canonicalWorkspaceRelativePath ||
    manifestIdentities.join('|') !== EXPECTED_SHOWCASE_IDENTITIES.join('|')
  ) {
    failures.push('showcase manifest must describe the canonical Griffin/Fox/Goblin replay set');
  }
};

export const checkHeroAndWorkspaces = async ({
  siteRoot,
  repositoryRoot,
  outputRoot,
  outputFiles,
  canonicalWorkspacePath,
  griffinGlbSourcePath,
  griffinGlbRelativePath,
  showcaseManifest,
  landingHtml,
  failures,
}) => {
  const heroModel = await readFile(path.join(outputRoot, 'media/catalog/griffin.glb'));
  if (heroModel.subarray(0, 4).toString('ascii') !== 'glTF') {
    failures.push('Live model must be a real GLB');
  }
  const heroJson = JSON.parse(heroModel.subarray(20, 20 + heroModel.readUInt32LE(12)).toString());
  for (const name of ['idle', 'wing_display', 'wing_flap']) {
    if (!heroJson.animations?.some((clip) => clip.name === name)) {
      failures.push(`Missing live motion: ${name}`);
    }
  }
  if (heroJson.extensionsRequired?.length) failures.push('Landing GLB must use portable encoding');

  const canonicalWorkspace = await readFile(canonicalWorkspacePath);
  if (digestBytes(canonicalWorkspace) !== showcaseManifest.workspace?.sha256) {
    failures.push('Showcase source receipt is stale');
  }
  const griffinGlb = await readFile(griffinGlbSourcePath);
  const publishedGriffinGlbPath = path.join(outputRoot, griffinGlbRelativePath);
  if (!(await exists(publishedGriffinGlbPath))) {
    failures.push('published Griffin GLB is missing');
  } else {
    const publishedGriffinGlb = await readFile(publishedGriffinGlbPath);
    if (!publishedGriffinGlb.equals(griffinGlb)) {
      failures.push('published Griffin GLB must be byte-identical and current');
    }
  }
  const publishedWorkspaceFiles = outputFiles.filter(
    (file) =>
      file.endsWith('.ashfoxworkspace') &&
      file.startsWith(path.join(outputRoot, 'assets/workspaces')),
  );
  if (publishedWorkspaceFiles.length)
    failures.push('Internal model snapshots must not be published');
  const committedPublicWorkspaces = (await walk(path.join(siteRoot, 'public'))).filter((file) =>
    file.endsWith('.ashfoxworkspace'),
  );
  if (committedPublicWorkspaces.length !== 0) {
    failures.push('apps/site/public must not own a workspace copy');
  }
  if (
    !/href="\/media\/catalog\/griffin\.glb\?v=[a-f0-9]{12}"/.test(landingHtml) ||
    !landingHtml.includes('href="/showcase/assets/models/griffin_boss.ashfox"')
  ) {
    failures.push('Landing must offer the actual model and example source');
  }
};

export const checkReadmeShowcase = async (repositoryRoot, landingMessages, failures) => {
  const rootReadme = await readFile(path.join(repositoryRoot, 'README.md'), 'utf8');
  for (const requiredReadmeReference of [
    'assets/showcase/shared-creatures/griffin-build-replay.gif',
    'assets/showcase/shared-creatures/fox-build-replay.gif',
    'assets/showcase/shared-creatures/goblin-build-replay.gif',
    'showcase/assets/models/griffin_boss.ashfox',
    'assets/exports/griffin/griffin.glb',
    'showcase/',
    'https://ashfox.io/#examples',
    'https://ashfox.io/docs/guides/cli/',
  ]) {
    if (!rootReadme.includes(requiredReadmeReference)) {
      failures.push(`README showcase reference is missing: ${requiredReadmeReference}`);
    }
  }
  if (!rootReadme.includes(landingMessages.provenance)) {
    failures.push('README must identify the replay as a reconstruction');
  }
  for (const readmeReplay of [
    'griffin-build-replay.gif',
    'fox-build-replay.gif',
    'goblin-build-replay.gif',
  ]) {
    if (
      !(await exists(path.join(repositoryRoot, 'assets/showcase/shared-creatures', readmeReplay)))
    ) {
      failures.push(`README replay target is missing: ${readmeReplay}`);
    }
  }
  if (!(await exists(path.join(repositoryRoot, 'assets/exports/griffin/griffin.glb')))) {
    failures.push('README Griffin GLB target is missing');
  }
};
