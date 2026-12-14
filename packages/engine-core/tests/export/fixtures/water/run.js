'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const engines = {
  unity: {
    commands: [process.env.UNITY_EDITOR, 'Unity'],
    shader: 'AshfoxWorldWater.shader',
    expected: 'Unity 6 Editor',
  },
  godot: {
    commands: [process.env.GODOT_BIN, 'godot4', 'godot'],
    shader: 'ashfox_world_water.gdshader',
    expected: 'Godot 4',
  },
};

function vectors() {
  const { Vector3 } = require('three');
  const { reference: shared } = require('../../../support/watermotion');
  const { seamSamples } = require('../../../support/waterjoins');
  const { evalWaterGerstner } = require('../../../support/winding');
  function tangent(v, t, axis) {
    const point = (h) => new Vector3(...evalWaterGerstner({ ...v, [axis]: v[axis] + h }, t));
    return point(0.0001).sub(point(-0.0001));
  }
  const inputs = [
    ...seamSamples,
    ...[shared, { ...shared, depth: 0 }].map((vertex) => ({
      label: vertex.depth ? 'reference' : 'dry',
      vertex,
      reference: vertex,
    })),
  ];
  return [0, 0.73, 4.25, 61].flatMap((time) =>
    inputs.map(({ label, vertex: v, reference }) => ({
      label,
      time,
      origin: [v.x, v.y, v.z],
      wave: [v.fx, v.fz, v.depth * 64 + v.marine, v.motion[2]],
      motion: [v.motion[0], v.motion[1], v.cascX, v.cascY],
      position: evalWaterGerstner(reference, time),
      normal: tangent(reference, time, 'z')
        .cross(tangent(reference, time, 'x'))
        .normalize()
        .toArray(),
    })),
  );
}

// Keep the generated vertex body. Project three copies of one knot over the
// target, then read green only if both world-space outputs match the CPU oracle.
function unityProbe(source) {
  assert.match(source, /return o;/);
  assert.match(source, /float4 fragBuiltin/);
  return source
    .replace('Ashfox/WorldWater', 'Hidden/AshfoxWaterProbe')
    .replace('return o;', 'o.pos = float4(v.uv0, 0.5, 1.0); return o;')
    .replace(
      /float4 fragBuiltin.*$/m,
      `
      float3 _ExpectedPosition, _ExpectedNormal;
      float4 fragBuiltin(v2f i) : SV_Target {
        bool p = distance(i.worldPos, _ExpectedPosition) < 0.0002;
        bool n = distance(i.worldNormal, _ExpectedNormal) < 0.0002;
        return float4(p ? 0 : 1, p && n ? 1 : 0, n ? 0 : 1, 1);
      }`,
    );
}

function godotProbe(source, runtime) {
  const line = runtime.split('\n').find((row) => row.startsWith('const SSR_SHADER := '));
  const compute = JSON.parse(line.slice('const SSR_SHADER := '.length));
  const kernel = compute.match(
    /\/\/ @ashfox:generated-start ssr[\s\S]*?\/\/ @ashfox:generated-end ssr/,
  )[0];
  const receiver = JSON.parse(
    runtime
      .split('\n')
      .find((row) => row.startsWith('const SSR_RECEIVER := '))
      .slice('const SSR_RECEIVER := '.length),
  );
  const selection = receiver.match(/bool visibleWater[\s\S]*?vec4 waterReceiver[\s\S]*?\n}/)[0];
  const decode = compute.match(/vec4 decodeReceiver[\s\S]*?\n}/)[0];
  const end = source.indexOf('\n}', source.indexOf('void vertex()'));
  assert.ok(end > 0 && source.slice(0, end).includes('v_world_norm = wn;'));
  return (
    source
      .slice(0, end)
      .replace(/render_mode .*;/, 'render_mode unshaded, cull_disabled, fog_disabled;')
      .replace(
        'void vertex()',
        `${kernel}
      ${selection}
      ${decode}
      uniform vec3 expected_position;
      uniform vec3 expected_normal;
      varying vec3 actual;
      void vertex()`,
      ) +
    `
      actual = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
      POSITION = vec4(VERTEX_ID == 1 ? 3.0 : -1.0, VERTEX_ID == 2 ? 3.0 : -1.0, 0.5, 1.0);
    }
    void fragment() {
      bool p = distance(actual, expected_position) < 0.0002 && distance(v_world_pos, expected_position) < 0.0002;
      bool n = distance(v_world_norm, expected_normal) < 0.0002;
      vec4 sampleNR = vec4(0.5, 1.0, 0.5, 127.0 / 255.0);
      vec3 up = vec3(0.0, 1.0, 0.0);
      p = p && decodeReceiver(sampleNR, up).w == 0.0 && !visibleWater(0.6, 0.7, 0.0);
      if (visibleWater(0.6, 0.6, 0.0)) {
        vec3 wave = vec3(0.6, 0.8, 0.0);
        sampleNR = waterReceiver(wave, -up, 0.06);
        p = p && decodeReceiver(waterReceiver(wave, up, 0.06), up).w == 0.0;
      }
      float weight = decodeReceiver(sampleNR, up).w;
      float hit = weight * ashfoxSsrConfidence(vec2(0.08, 0.5), 0.06, 10.0, 0.125);
      float miss = weight * ashfoxSsrConfidence(vec2(0.0, 0.5), 0.0, 10.0, 1.0);
      vec3 trans = ashfoxWaterTransmittance(vec3(0.2, 0.4, 0.6), 1.5, 1.0);
      p = p && abs(hit - 0.125) <= 0.0001 && abs(miss) <= 0.0001;
      p = p && distance(trans, vec3(0.60653066, 0.36787944, 0.22313016)) <= 0.0001;
      ALBEDO = vec3(p ? 0.0 : 1.0, p && n ? 1.0 : 0.0, n ? 0.0 : 1.0);
    }`
  );
}

function prepare(dir, engine, shader) {
  require('../../../../../../scripts/tests/tsRegister');
  const { generateRuntimeSdk } = require('../../../../src');
  const sdk = generateRuntimeSdk(engine);
  const source = sdk.find((file) => file.fileName === shader).content;
  const copy = (src, dst) => fs.copyFileSync(path.join(__dirname, src), path.join(dir, dst));
  const write = (file, text) => fs.writeFileSync(path.join(dir, file), text);
  const samples = vectors();
  assert.ok(
    samples.length &&
      samples.every((s) =>
        Object.values(s)
          .flat()
          .every((v) => typeof v === 'string' || Number.isFinite(v)),
      ),
  );
  write('vectors.json', JSON.stringify({ samples }));
  if (engine === 'unity') {
    fs.mkdirSync(path.join(dir, 'Assets/Editor'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'ProjectSettings'));
    write('Assets/' + shader, source);
    write('Assets/Probe.shader', unityProbe(source));
    copy('WaterParity.cs', 'Assets/Editor/WaterParity.cs');
    return [
      '-batchmode',
      '-projectPath',
      dir,
      '-executeMethod',
      'WaterParity.Run',
      '-logFile',
      '-',
      '-quit',
    ];
  }
  write('project.godot', 'config_version=5\n[application]\nconfig/name="WaterParity"\n');
  write(shader, source);
  write(
    'probe.gdshader',
    godotProbe(source, sdk.find((file) => file.fileName === 'ashfox_runtime.gd').content),
  );
  copy('water.gd', 'water.gd');
  return ['--path', dir, '--resolution', '64x64', '--script', 'res://water.gd'];
}

function main(engine) {
  assert.ok(Object.hasOwn(engines, engine), 'Pass unity or godot');
  const { commands, shader, expected } = engines[engine];
  const binary = commands.filter(Boolean).find((cmd) => {
    const probe = spawnSync(cmd, [engine === 'unity' ? '-version' : '--version'], {
      encoding: 'utf8',
      timeout: 30000,
    });
    if (probe.error?.code === 'ENOENT') return false;
    if (probe.error) throw probe.error;
    assert.equal(probe.status, 0, probe.stderr);
    assert.match(probe.stdout, engine === 'unity' ? /6000\./ : /^4\./, expected);
    return true;
  });
  if (!binary) return console.log('SKIP water parity: missing ' + expected + ' binary');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-water-'));
  try {
    const args = prepare(dir, engine, shader);
    const result = spawnSync(binary, args, {
      cwd: dir,
      encoding: 'utf8',
      timeout: 240000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    const log = result.stdout + result.stderr;
    process.stdout.write(log);
    assert.equal(result.status, 0);
    assert.doesNotMatch(log, /SHADER ERROR|Shader error in|SCRIPT ERROR/i);
    assert.equal(fs.readFileSync(path.join(dir, 'passed'), 'utf8'), 'ok');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (require.main === module) main(process.argv[2]);
module.exports = { prepare };
