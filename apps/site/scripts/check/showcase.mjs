import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { exists, walk } from './fs.mjs';

export const checkHeroAndWorkspaces = async ({
  siteRoot,
  outputRoot,
  outputFiles,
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
  for (const ext of ['KHR_mesh_quantization', 'EXT_meshopt_compression']) {
    if (!heroJson.extensionsRequired?.includes(ext)) {
      failures.push(`Landing GLB must require ${ext}`);
    }
  }

  const publishedGriffinGlbPath = path.join(outputRoot, 'showcase/griffin.glb');
  if (!(await exists(publishedGriffinGlbPath))) {
    failures.push('published Griffin GLB is missing');
  } else {
    const publishedGriffinGlb = await readFile(publishedGriffinGlbPath);
    if (!publishedGriffinGlb.equals(heroModel)) {
      failures.push('published Griffin GLB must be byte-identical to compiled catalog GLB');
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
    !/data-stage-model="\/media\/catalog\/goblin-wolf-rider\.glb\?v=[a-f0-9]{12}"/.test(
      landingHtml,
    ) ||
    !landingHtml.includes(
      '/blob/main/showcase/packs/sellswords/assets/models/goblin_wolf_rider.ashfox"',
    )
  ) {
    failures.push('Landing must offer the actual model and example source');
  }
};

export const checkReadmeShowcase = async (repositoryRoot, failures) => {
  const rootReadme = await readFile(path.join(repositoryRoot, 'README.md'), 'utf8');
  for (const requiredReadmeReference of [
    'showcase/assets/models/griffin_boss.ashfox',
    'showcase/',
    'https://ashfox.io/assets/',
    'https://ashfox.io/docs/guides/cli/',
  ]) {
    if (!rootReadme.includes(requiredReadmeReference)) {
      failures.push(`README showcase reference is missing: ${requiredReadmeReference}`);
    }
  }
  for (const forbidden of [
    'assets/showcase/',
    'assets/exports/',
    'assets/docs/',
    'assets/readme/',
  ]) {
    if (rootReadme.includes(forbidden)) {
      failures.push(`README still links to deleted binary media: ${forbidden}`);
    }
  }
};
