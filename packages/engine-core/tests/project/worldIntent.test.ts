import assert from 'node:assert/strict';
import * as wi from '../../src/project/world/intent';
import { registerTest } from '../support/pending';

const K = 'terrain water surface prop look navigation interaction life audio'.split(' ');
const P0 = JSON.parse(
  '[{"id":"p","cell":[0,0,0],"outward":{"dx":0,"dz":1},"widthBlocks":2,"heightTicks":4,"exterior":true}]',
) as wi.WorldExteriorPort[];
const un = (id: string, ports = P0) => ({ kind: 'structure', name: 'unit', id, ports }) as const;
const mk = (path: string, p: string, x: wi.WorldPackExport[] = []): wi.WorldPackModule => {
  const ks = K.map((k) => ({ kind: k, name: k === 'surface' ? 'paving' : k, id: `${p}_${k}` }));
  const ex = [
    { kind: 'terrain', name: 'surface', id: `${p}_sf` },
    { kind: 'prop', name: 'light', id: `${p}_lt` },
  ];
  return { path, exports: [...ks, ...ex, un(`${p}_unit`), ...x] as wi.WorldPackExport[] };
};
const rf = (path: string, a: string, to: string, id: string): wi.WorldPackModule => ({
  path,
  imports: { [a]: to },
  exports: [{ kind: 'structure', name: 'unit', id, ref: `${a}.unit` }],
});
const [P, A] = [mk('./kit.ashfox', 's'), mk('./alt.ashfox', 'a')];
const B = `ashfox 1\nworld w { import "./kit.ashfox" as k; import "./alt.ashfox" as a; seed = 1; block = 1m;\n look = k.look; navigation = k.navigation; interaction = k.interaction; life = k.life; audio = k.audio;\n terrain g { preset = k.terrain; size = (128m, 128m); water = k.water; datum = 0m; at = (0m, 0m, 0m); frame = world; } terrain g2 { preset = k.terrain; size = (128m, 128m); }\n zone z { on = g; scale = medium; density = 0.5; size = (64m, 64m); at = (0b, 0b); frame = terrain; } zone z2 { on = g; scale = medium; density = 0.5; }\n plaza q { in = z; size = (16b, 16b); at = (0b, 0b); frame = zone; links = [p]; surface = k.paving; } plaza q2 { in = z; size = (16b, 16b); }\n path p { in = z; rank = local; from = q; to = q; links = [q]; surface = k.paving; } path p2 { in = z; rank = local; }\n place h { in = z; use = k.unit; count = 2; front = p; connect = nearest; interaction = k.interaction; }\n populate d { along = p; use = k.prop; spacing = 8b; } populate d2 { in = z; use = k.prop; density = 0.2; } populate d3 { in = z; use = k.prop; count = 4; } }`;
const LK = new Set('symbol on in front along from to'.split(' '));
const DK = new Set('span name alias packPath id'.split(' '));
const go = (src: string, ps: readonly wi.WorldPackModule[] = [P], path = 't.ashfox') => {
  const { draft, diagnostics } = wi.parseWorldIntent(src, path);
  return draft ? wi.resolveWorldIntent(draft, ps) : { intent: null, diagnostics };
};
const norm = (w: wi.WorldIntent) => {
  const m = new Map<string, string>();
  const id = (s: string) => m.get(s) ?? (m.set(s, `S${m.size}`), m.get(s)!);
  const f = (k: string, v: unknown) => (DK.has(k) ? undefined : LK.has(k) ? id(v as string) : v);
  return JSON.stringify(w, (k, v) => (k === 'links' ? v.map(id) : f(k, v)));
};
const V =
  'int=2|number=0.7|length=2m|height=-0.5m|dist=10b|size2=(256m,128m)|coord2=(2b,2b)|coord3=(2m,1m,-2m)';
const VAL = new Map(V.split('|').map((x) => x.split('=') as [string, string]));
const alt = (sp: wi.WorldFieldSpec, c: string): string => {
  if (sp.enumValues) return sp.enumValues.find((v) => v !== c)!;
  if (sp.localRefs) return sp.valueKind === 'refList' ? `[${c.slice(1, -1)}2]` : `${c}2`;
  if (sp.valueKind === 'size2' && sp.units?.[0] === 'block') return '(20b,16b)';
  const v = VAL.get(sp.valueKind)!;
  return v === c ? (sp.valueKind === 'int' ? '3' : '0.4') : v;
};
const BAD =
  'path spine~widget spine~world.unknown-block|(512m, 512m)~(512, 512)~world.missing-unit|12b~12block~program.invalid-number-unit|12b~12s~world.invalid-unit|(512m, 512m)~(512b, 512b)~world.unexpected-unit|seed = 17;~seed = 17; seed = 18;~world.duplicate-field|kit.unit~nope.unit~world.unknown-pack|on = ground;~on = nope;~world.dangling-ref|rank = local;~rank = highway;~world.invalid-enum|rank = local;~rank = central;~world.illegal-rank|count = 8;~count = 0;~world.out-of-range|count = 8;~count = 2.5;~world.invalid-int|block = 1m;~block = 3m;~world.invalid-block-size|spacing = 12b;~~world.missing-field|size = (512m, 512m);~size = (512m, 512m); at = (0m, 0m, 0m);~world.missing-frame|size = (512m, 512m);~size = (512m, 512m); frame = world;~world.orphan-frame|density = 0.35;~density = 0.35; at = (0b, 0b);~world.missing-frame|density = 0.35;~density = 0.35; frame = terrain;~world.orphan-frame|path spine {~plaza spine { in = core; size = (4b, 4b); } path spine {~world.duplicate-block|rank = local;~rank = local; from = spine;~world.self-ref|along = spine; use = kit.light; spacing = 12b;~in = core; use = kit.light;~world.missing-field|along = spine; use = kit.light; spacing = 12b;~in = core; use = kit.light; density = 0.2; count = 2;~world.invalid-populate|along = spine; use = kit.light; spacing = 12b;~along = spine; in = core; use = kit.light; spacing = 12b;~world.invalid-populate|along = spine; use = kit.light; spacing = 12b;~along = spine; in = core; use = kit.light; spacing = 12b; density = 0.2;~world.invalid-populate'
    .split('|')
    .map((r) => r.split('~') as [string, string, string]);
const G = 'medieval_harbor modern_city desert_outpost orbital_base forest unseen'.split(' ');
const run = async (): Promise<void> => {
  const card = wi.formatWorldGrammarCard();
  const S = card.split('\nExample:\n')[1]!;
  const [s, s2] = [go(S), go(S, [P], 'b/w.ashfox')];
  const rn = S.replace(/world delta|as kit|= kit\.|\b(ground|core|spine|homes|lights)\b/g, (t) =>
    t === 'world delta' ? 'world o' : t === 'as kit' ? 'as pk' : t === '= kit.' ? '= pk.' : `${t}9`,
  );
  assert.ok(!s.diagnostics.length && s.intent!.blocksPerTile === 64 && Object.isFrozen(s.intent));
  const [a, b] = [s.intent!, s2.intent!];
  assert.equal(a.symbol + a.places[0]!.symbol, b.symbol + b.places[0]!.symbol);
  assert.equal(norm(a), norm(go(rn).intent!));
  for (const g of G) {
    const r = go(S.replace('./kit.ashfox', `./${g}.ashfox`), [mk(`./${g}.ashfox`, g)]);
    assert.ok(!r.diagnostics.length && r.intent!.places[0]!.use.id === `${g}_unit`, g);
  }
  const fj = JSON.stringify(go(B, [P, A]).intent);
  assert.equal(go(B.replace('0m;', '-0.5m;'), [P, A]).intent!.terrains[0]!.datum, -1);
  for (const [blk, fs] of Object.entries(wi.WORLD_FIELD_TABLE)) {
    for (const [n, sp] of Object.entries(fs as Record<string, wi.WorldFieldSpec>)) {
      const re = new RegExp(`(${blk} [^{]+\\{[^}]*?\\b${n}\\s*=\\s*)([^;]+)(;)`);
      const nx = sp.packRefs
        ? B.replace(`${n} = k.`, `${n} = a.`)
        : B.replace(re, `$1${alt(sp, B.match(re)![2]!.trim())}$3`);
      const r = go(nx, [P, A]);
      assert.ok(card.includes(n) && !r.diagnostics.length && JSON.stringify(r.intent) !== fj);
    }
  }
  assert.ok(go(S.replace('seed', 'sead')).diagnostics.some((d) => d.hint?.includes('seed')));
  const [nu, lt] = [P.exports.slice(0, -1), P.exports.find((e) => e.name === 'light')!];
  const np = [{ path: P.path, exports: [...nu, un('u', [])] }];
  assert.ok(!go(S.replace('nearest', 'none'), np).diagnostics.length);
  const cy = [rf(P.path, 'b', './b.ashfox', 'u'), rf('./b.ashfox', 'k', P.path, 'v')];
  const bad: [string, string, readonly wi.WorldPackModule[]][] = [
    ...BAD.map(([x, y, z]) => [S.replace(x, y), z, [P]] as [string, string, wi.WorldPackModule[]]),
    [B.replace('(16b, 16b)', '(16b, 16m)'), 'world.inconsistent-units', [P, A]],
    [B.replace('frame = zone;', ''), 'world.missing-frame', [P, A]],
    [B.replace('at = (0b, 0b); frame = zone;', 'frame = zone;'), 'world.orphan-frame', [P, A]],
    [S, 'world.missing-exterior-port', np],
    [S, 'world.pack-cyclic-export', cy],
    [S, 'world.pack-conflicting-export', [mk(P.path, 's', [{ ...lt, id: 'd' }])]],
    [S, 'world.pack-ambiguous-export', [mk(P.path, 's', [lt])]],
    [S, 'world.pack-missing-export', [{ path: P.path, exports: nu }]],
  ];
  for (const [src, code, ps] of bad) {
    const ok = go(src, ps).diagnostics.some((d) => d.code === code && d.path && d.span && d.hint);
    assert.ok(ok, code);
  }
};
registerTest(run());
