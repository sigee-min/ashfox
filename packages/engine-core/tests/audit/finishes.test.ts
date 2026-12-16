import assert from 'node:assert/strict';
import { evaluateAssetQuality } from '../../src';
import * as compose from '../../src/compiler/program/asset/texture/compose';
import type { PreparedTexture } from '../../src/compiler/program/asset/texture/prepare';
import type { ProgramChartStatement } from '../../src/project/program/syntax/contract';
import { parseSurfaceColor } from '../../src/textures/color';
import { hexToOklch } from '../../src/textures/oklch';
import { compileDirectoryWorkspace } from '../support/camera';
import { loadSlicedShowcaseWorkspace, loadStdLibsCached } from '../support/showcasecache';
import { observe } from './namecapture';

const organic = ['climbing_gecko', 'gliding_ray', 'tideline_heron'];
const manufactured = ['clockwork_tram', 'orchard_automaton'];

function saturation(hex: string) {
  const { r, g, b } = parseSurfaceColor(hex);
  const high = Math.max(r, g, b);
  const low = Math.min(r, g, b);
  return high === low ? 0 : (high - low) / (255 - Math.abs(high + low - 255));
}

function checkPalette(texture: PreparedTexture, natural: boolean) {
  for (const name of ['ink', 'coat', 'shade', 'trim', 'light', 'signal', 'amber']) {
    const role = texture.palette.get(name);
    if (name === 'amber' && !role) continue;
    assert.ok(role, name);
    const hex = role.kind === 'color' ? role.color : role.base;
    const s = saturation(hex);
    const label = name + ' ' + hex;
    assert.ok(s <= 0.65, label);
    if (name === 'signal' || name === 'amber') continue;
    assert.ok(hexToOklch(hex).c <= 0.11, label);
    if (name === 'light') assert.ok(s <= 0.45, label);
    else if (name === 'ink' && !natural) assert.equal(s, 0, label);
    else assert.ok(s >= 0.3 && s <= 0.55, label);
  }
}

function checkPaint(
  statements: readonly ProgramChartStatement[],
  texture: PreparedTexture,
  fill: string,
) {
  const ramp = texture.palette.get(fill);
  assert.ok(ramp?.kind === 'ramp');
  for (const item of statements) {
    if (item.kind === 'face') checkPaint(item.statements, texture, fill);
    if (item.kind === 'pattern') assert.notEqual(item.algorithm, 'border', 'cross-role border');
    const fields =
      item.kind === 'pattern' ? item.properties : item.kind === 'property' ? [item] : [];
    for (const field of fields) {
      if (!['paint', 'from', 'to', 'fill'].includes(field.name)) continue;
      assert.equal(field.value.kind, 'name');
      const paint = texture.palette.get(field.value.value);
      assert.ok(
        paint?.kind === 'ramp' && paint.tones.every((tone) => ramp.tones.includes(tone)),
        fill,
      );
    }
  }
}

function checkCharts(texture: PreparedTexture, natural: boolean) {
  let thin = 0;
  let metal = 0;
  for (const { chart, regions, pbr, fillRole } of texture.charts) {
    if (chart.layout === 'flat') continue;
    checkPaint(chart.statements, texture, fillRole);
    thin += regions.filter((r) => Math.min(r.width, r.height) < 3).length;
    const patterns = chart.statements.flatMap((s) => (s.kind === 'pattern' ? [s.algorithm] : []));
    assert.ok(!patterns.includes('edge') && patterns.includes('ao'), chart.id);
    if (natural) {
      assert.equal(pbr.metallic, 0);
      assert.ok(chart.statements.some((s) => s.kind === 'property' && s.name === 'metallic'));
      assert.ok(
        chart.statements.some(
          (s) =>
            s.kind === 'property' &&
            s.name === 'grain' &&
            s.value.kind === 'name' &&
            ['soft', 'fur'].includes(s.value.value),
        ),
      );
      assert.ok(
        !chart.statements.some(
          (s) =>
            s.kind === 'face' &&
            s.direction === 'down' &&
            s.statements.some((p) => p.kind === 'pattern' && p.algorithm === 'gradient'),
        ),
      );
    } else if (fillRole === 'trim') {
      assert.equal(pbr.metallic, 0.76);
      metal++;
    }
  }
  assert.ok(thin > 0);
  assert.equal(metal > 0, !natural);
}

function compile(names: string[], natural: boolean, custom = '') {
  const { cfg, files } = loadSlicedShowcaseWorkspace({ models: names });
  const libs = new Map(loadStdLibsCached());
  // Resolve the entire organic dependency graph without access to enamel.
  if (natural) assert.ok(libs.delete('std/core/material/metal'));
  const sources = custom
    ? files.map((file) => ({
        ...file,
        source: file.source
          .replace('enamel_coat,enamel_ink', 'enamel_coat,enamel_trim,enamel_ink')
          .replace('export surface hero_paint', custom + '\nexport surface hero_paint')
          .replace('chart sill:enamel_coat', 'chart sill:custom_finish'),
      }))
    : files;
  const textures = new Map<string, PreparedTexture>();
  const result = observe(
    compose,
    'composeTextureCharts',
    (original) =>
      (...args) => {
        textures.set(args[2], args[0]);
        return original(...args);
      },
    () => compileDirectoryWorkspace(cfg, sources, libs),
  );
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  assert.equal(result.products.length, names.length);
  for (const product of result.products) {
    assert.equal(product.kind, 'model');
    const { model, telemetry } = product;
    for (const [owner, output] of Object.entries(model.textures)) {
      const texture = textures.get(owner);
      assert.ok(texture);
      checkPalette(texture, natural);
      checkCharts(texture, natural);
      if (custom)
        assert.equal(texture.charts.find((c) => c.chart.id === 'sill')?.pbr.roughness, 0.61);
      if (natural) {
        const orm = output.pbr?.metallicRoughness;
        assert.ok(orm);
        for (let i = 2; i < orm.rgba.length; i += 4) assert.equal(orm.rgba[i], 0, model.name);
      }
    }
    const audit = evaluateAssetQuality({ model, telemetry });
    assert.ok(audit.passed, JSON.stringify(audit.hardGates.filter((g) => !g.passed)));
  }
}

compile(organic, true);
compile(manufactured, false);
const userStyle = 'style custom_finish : enamel_trim { fill = coat; roughness = 0.61;';
compile(['clockwork_tram'], false, userStyle + ' }');
assert.throws(
  () =>
    compile(
      ['clockwork_tram'],
      false,
      userStyle + ' face up { pattern border { paint = shade; width = 1px; edges = top; } } }',
    ),
  /cross-role border/,
);
