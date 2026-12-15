import assert from 'node:assert/strict';
import type { TypedComponent } from '../../../src/compiler/program/asset/contract';
import { instantiateAsset } from '../../../src/compiler/program/asset/instantiate';
import { body, compileWorkspace, frame, mount, root } from './parserfixture';

const addSockets = (source: string, bone: string, count: number) => {
  const ids = Array.from({ length: count }, (_, i) => `out_${i}`);
  return source.replace(
    '    geometry {',
    [
      ...ids.map((id) => `provides socket ${id}: r.WingMount capacity = many;`),
      ...ids.map((id) => `bind socket ${id} to bone ${bone} { ${frame} }`),
      'geometry {',
    ].join('\n'),
  );
};

const assembly = (count: number, uses: number) => {
  const mounts = Array.from({ length: uses }, (_, i) => `mount_${i}`);
  const instances = mounts.map((id) => `use ${id} : m.Mount { skin = s.scales; }`);
  const connections = mounts.map(
    (id, i) => `connect ${mounts[i - 1] ?? 'body'}.out_${count - 1} -> ${id}.wing;`,
  );
  return (
    root.slice(0, root.indexOf('  use mount : m.Mount')) +
    [...instances, ...connections, '}'].join('\n')
  );
};

const checkEndpoints = (count: number, uses: number) => {
  const result = compileWorkspace(assembly(count, uses), {
    body: addSockets(body.replaceAll('bone root', 'bone base'), 'base', count),
    mount: addSockets(mount, 'anchor', count),
  });
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  let portReads = 0;
  let jointReads = 0;
  const watch = (component: TypedComponent): TypedComponent => ({
    ...component,
    ports: component.ports.map((port) => ({
      ...port,
      get id() {
        portReads++;
        return port.id;
      },
    })),
    jointBindings: component.jointBindings.map((joint) => ({
      ...joint,
      get geometryBone() {
        jointReads++;
        return joint.geometryBone;
      },
    })),
  });
  const components = Object.fromEntries(
    Object.entries(result.hir.components).map(([key, component]) => [key, watch(component)]),
  );
  const built = instantiateAsset({ ...result.hir, components });
  assert.ok(built.ok, built.ok ? '' : JSON.stringify(built.diagnostics));
  assert.equal(built.ir.connections.length, uses);
  for (const instance of built.ir.instances) {
    const bone = instance.id === 'body' ? 'root' : `${instance.id}/anchor`;
    assert.equal(instance.socketEndpoints.length, count + 1);
    for (const endpoint of instance.socketEndpoints) {
      assert.equal(endpoint.geometryBoneId, bone);
      assert.equal(endpoint.contract.name, 'WingMount');
    }
  }
  for (const link of built.ir.connections) {
    assert.equal(link.targetBoneId, `${link.toInstance}/anchor`);
    assert.equal(
      link.parentBoneId,
      link.fromInstance === 'body' ? 'root' : `${link.fromInstance}/anchor`,
    );
  }
  assert.equal(portReads, 2 * (count + 1), 'Read each socket port once across all uses');
  assert.equal(jointReads, 1, 'Geometry and sockets must share the rig joint index');
};

checkEndpoints(32, 2);
checkEndpoints(64, 5);

// A missing endpoint in the placement input must never select the first socket.
const checkMissingProvider = () => {
  const result = compileWorkspace(root);
  assert.ok(result.ok);
  const { hir } = result;
  const asset = Object.values(hir.assets)[0]!;
  const connections = asset.connections.map((connection) => ({
    ...connection,
    fromInstance: 'body',
    fromPort: 'missing',
  }));
  const built = instantiateAsset({
    ...hir,
    assets: { [asset.symbol.key]: { ...asset, connections } },
  });
  assert.ok(!built.ok);
  assert.deepEqual(
    built.diagnostics.map((d) => d.code),
    ['asset.connection-order'],
  );
};

checkMissingProvider();

const invalid = compileWorkspace(root, { body: addSockets(body, 'private', 1) });
assert.ok(!invalid.ok);
assert.ok(invalid.diagnostics.some((d) => d.code === 'asset.socket-placement-authority'));

const checkDependencyOrder = () => {
  const result = compileWorkspace(assembly(1, 100), {
    body: addSockets(body.replaceAll('bone root', 'bone base'), 'base', 1),
    mount: addSockets(mount, 'anchor', 1),
  });
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  const { hir } = result;
  const asset = Object.values(hir.assets)[0]!;
  const build = (connections: typeof asset.connections) =>
    instantiateAsset({
      ...hir,
      assets: { [asset.symbol.key]: { ...asset, connections } },
    });

  const run = (edges: typeof asset.connections) => {
    const attempts = edges.map(() => 0);
    const built = build(
      edges.map((edge, index) => ({
        ...edge,
        get toPort() {
          attempts[index]++;
          return edge.toPort;
        },
      })),
    );
    assert.ok(built.ok, built.ok ? '' : JSON.stringify(built.diagnostics));
    assert.equal(built.ir.connections.length, 100);
    assert.ok(
      attempts.every((count) => count === 1),
      'Resolve each target port once',
    );
    return built.ir;
  };
  const forward = run(asset.connections);
  const reversed = run([...asset.connections].reverse());
  assert.deepEqual(forward.connections, reversed.connections);
  assert.deepEqual(forward.instances, reversed.instances);

  // An unresolved root blocks its descendants without evaluating their ports.
  let downstreamReads = 0;
  const broken = build(
    asset.connections.map((edge) =>
      edge.fromInstance === 'body'
        ? { ...edge, fromPort: 'missing' }
        : {
            ...edge,
            get toPort() {
              downstreamReads++;
              return edge.toPort;
            },
          },
    ),
  );
  assert.ok(!broken.ok);
  assert.equal(downstreamReads, 0);
  assert.deepEqual(
    broken.diagnostics.map((d) => d.code),
    Array(100).fill('asset.connection-order'),
  );
};

checkDependencyOrder();

const checkSkeletonAlias = () => {
  const result = compileWorkspace(root.replace('use body : b.Body', 'use skeleton : b.Body'));
  assert.ok(result.ok);
  const { hir } = result;
  const asset = Object.values(hir.assets)[0]!;
  let targetReads = 0;
  const connections = asset.connections.map((edge) => ({
    ...edge,
    get toPort() {
      targetReads++;
      return edge.toPort;
    },
  }));
  const built = instantiateAsset({
    ...hir,
    assets: { [asset.symbol.key]: { ...asset, connections } },
  });
  assert.ok(built.ok);
  assert.equal(targetReads, 1);
  assert.equal(built.ir.connections.length, 1);
};

checkSkeletonAlias();
