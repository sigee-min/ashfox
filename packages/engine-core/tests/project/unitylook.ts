import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { emitShaderCore } from '../../../library/sdk/shader-core/emit';
import assert from 'node:assert/strict';
import { LOOK_QUALITY_TIERS } from '../../../library/sdk/spec/look';
export function verifyUnityLook(
  unity: readonly { fileName: string; content: string }[],
  csRuntime: string,
  csSkyShader: string,
) {
  assert.match(csRuntime, /ConfigureWorldAtmosphere/);
  assert.match(csRuntime, /ConfigureWorldPostVolume/);
  const rows = csRuntime
    .split('\n')
    .filter((line) => line.includes(' Tiers LOOK_QUALITY_TIERS = '));
  assert.equal(rows.length, 1);
  const table = JSON.parse(JSON.parse(rows[0]!.split('FromJson<Tiers>(')[1]!.slice(0, -2)));
  for (const [id, tier] of Object.entries(LOOK_QUALITY_TIERS)) {
    for (const [key, value] of Object.entries(tier))
      assert.deepEqual(table[id][key], value, id + '.' + key);
    assert.equal(table[id].splits.length, tier.csmCascades);
  }
  assert.match(csRuntime, /GetMethod\("Add", new\[\] \{ typeof\(Type\), typeof\(bool\) \}\)/);
  assert.match(csRuntime, /add.Invoke\(profile, new object\[\] \{ type, false \}\)/);
  for (const name of ['Tonemapping', 'Bloom', 'ColorAdjustments', 'SplitToning', 'Vignette'])
    assert.ok(csRuntime.includes('Override(profile, "' + name + '")'));
  assert.match(csRuntime, /Enum.Parse\(mode, "ACES"\)/);
  assert.match(csRuntime, /AmbientMode\.Trilight/);
  assert.doesNotMatch(
    csRuntime,
    /(?:shadowDistance|shadowCascades|shadowCascade2Split|shadowBias|shadowNormalBias)\s*=\s*\d/,
  );
  assert.match(csRuntime, /"shadowDistance", \(float\)_tier.csmMaxFar/);
  assert.match(csRuntime, /"SetActive"\).Invoke\(feature, new object\[\] \{ _tier.gtaoScale > 0/);
  assert.match(csRuntime, /extras.ashfox.look/);
  assert.match(csSkyShader, /ashfoxEvalCloudLayers\(_CloudLayers,.*_CloudAltitude/);
  assert.match(csSkyShader, /ashfoxEvalPhysicalSky\(dir,.*_MieHalo, _Alpenglow/);
  const unityTerrain = unity.find((f) => f.fileName === 'AshfoxWorldTerrainArray.shader')!.content;
  assert.match(unityTerrain, /ashfoxPomAo\(ormh.r\)/);
  assert.match(unityTerrain, /min\(sun.shadowAttenuation, transmission\)/);
  assert.match(unityTerrain, /_AshfoxPomShadowSteps/);
  assert.match(unityTerrain, /o.bake = DecodeLight\(v.lightSt\)/);
  const leaf = unity.find((f) => f.fileName === 'AshfoxWorldLeafBlock.shader')!.content;
  assert.match(leaf, /UniversalForwardOnly[\s\S]*UniversalFragmentPBR[\s\S]*ShadowCaster/);
  assert.match(leaf, /UnpackNormalScale/);
  assert.match(csRuntime, /extras\?\.ashfoxTerrainArray/);
  assert.match(csRuntime, /mesh.SetUVs\(7, sky\)/);
  assert.match(csRuntime, /BindSurface\(material, tables\[i\]\)/);
  assert.match(unityTerrain, /LightingPhysicallyBased\(brdf, coat, sun/);
  assert.match(
    csRuntime,
    /prim.attributes._POM_BOUNDS[\s\S]*AtlasSlot\(rects, bounds, j\)[\s\S]*mesh.SetUVs\(3, slots\)/,
  );
  assert.match(leaf, /o.atlasSlot = v.atlasSlot;[\s\S]*surfaceAtlas\(i.atlasSlot,/);
  assert.match(leaf, /surfaceRects\[int\(source\)\]/);
  assert.doesNotMatch(leaf, /for\s*\([^)]*surfaceCount/);
  assert.match(
    leaf,
    /bool atlas = layer >= 0.0;[\s\S]*half4 c = Base\(i, atlas \? tex2Dgrad\(_MainTex, uv,/,
  );
  for (const map of [
    '_MainTex',
    '_MetallicGlossMap',
    '_OcclusionMap',
    '_EmissionMap',
    '_BumpMap',
  ]) {
    assert.ok(leaf.includes('tex2Dgrad(' + map + ','));
    assert.ok(leaf.includes('dx * ' + map + '_ST.xy, dy * ' + map + '_ST.xy'));
  }
  assert.match(
    unityTerrain,
    /ddx\(uv\)[\s\S]*ddy\(wp\)[\s\S]*normalize\(v\) \* tilt.y\) \* sign\(det\)/,
  );
  assert.match(
    unityTerrain,
    /faceUv = i.uv;[\s\S]*i.uv = surfaceUv[\s\S]*surfaceTilt\(tilt.xy, faceUv, i.worldPos\)/,
  );
  const core = readFileSync(
    resolve(__dirname, '../../../library/sdk/shader-core/surface.core.glsl'),
    'utf8',
  );
  const flat = (text: string) => text.replace(/^ +/gm, '');
  for (const shader of [leaf, unityTerrain]) {
    assert.ok(flat(shader).includes(flat(emitShaderCore('surface', core, 'hlsl'))));
    assert.equal(shader.match(/"LightMode"="UniversalForwardOnly"/g)?.length, 1);
    assert.match(shader, /surfaceFace\(v.lightSt.zw, v.skyEdge\)/);
    assert.match(shader, /surface.clearCoatMask = optics.z/);
    assert.match(shader, /surfaceFinish\(i.worldPos/);
  }
  assert.match(
    unity.find((f) => f.fileName === 'AshfoxWorldFoliageMask.shader')!.content,
    /AlphaToMask On/,
  );
}
