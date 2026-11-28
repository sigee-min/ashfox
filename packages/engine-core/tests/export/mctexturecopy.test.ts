import assert from 'node:assert/strict';

import { adaptProjectForExport } from '../../src/export/adapter';
import { createTextureCopy, minecraftTextureBinding } from '../../src/export/minecraft';
import { exportProject } from './fixture';

const project = exportProject();

// 1. Bedrock layout omits assets/<namespace>/ prefix
{
  const bedrockDoc = adaptProjectForExport(project.document, {
    target: 'bedrock',
    namespace: 'ashfox',
    modelPath: 'wolf',
  });
  const texture = Object.values(bedrockDoc.textures)[0]!;
  const file = createTextureCopy(bedrockDoc, texture, 'bedrock');
  assert.equal(file.kind, 'binary');
  assert.equal(file.role, 'texture');
  assert.equal(
    file.path,
    `textures/${texture.minecraft!.resource.path}.${texture.minecraft!.extension}`,
  );
  assert.equal(file.contentType, 'image/png');
  assert.ok(file.data.byteLength > 0);
}

// 2. Java / GeckoLib5 layout uses assets/<namespace>/textures/<path>.<ext>
{
  const javaDoc = adaptProjectForExport(project.document, {
    target: 'java_block',
    namespace: 'ashfox',
    modelPath: 'wolf',
  });
  const texture = Object.values(javaDoc.textures)[0]!;
  const expectedPath = `assets/${texture.minecraft!.resource.namespace}/textures/${texture.minecraft!.resource.path}.${texture.minecraft!.extension}`;
  const explicitJava = createTextureCopy(javaDoc, texture, 'java');
  const defaultJava = createTextureCopy(javaDoc, texture);
  assert.equal(explicitJava.kind, 'binary');
  assert.equal(explicitJava.path, expectedPath);
  assert.equal(defaultJava.path, expectedPath);
  assert.equal(minecraftTextureBinding(texture), texture.minecraft);
}

// 3. Blob-copy branch is preserved for external rasterless textures
{
  const javaDoc = adaptProjectForExport(project.document, {
    target: 'geckolib5',
    namespace: 'ashfox',
    modelPath: 'wolf',
  });
  const baseTexture = Object.values(javaDoc.textures)[0]!;
  const externalTexture = { ...baseTexture, raster: undefined };
  const file = createTextureCopy(javaDoc, externalTexture, 'java');
  assert.equal(file.kind, 'blob-copy');
  assert.equal(file.role, 'texture');
  assert.equal(file.source, baseTexture.source);
}

// 4. Missing Minecraft binding throws an explicit error
{
  const glbDoc = adaptProjectForExport(project.document, {
    target: 'glb',
    modelPath: 'wolf',
  });
  const texture = Object.values(glbDoc.textures)[0]!;
  assert.throws(
    () => minecraftTextureBinding(texture),
    new RegExp(`Texture "${texture.id}" has no Minecraft binding\\.`),
  );
  assert.throws(
    () => createTextureCopy(glbDoc, texture, 'bedrock'),
    new RegExp(`Texture "${texture.id}" has no Minecraft binding\\.`),
  );
}
