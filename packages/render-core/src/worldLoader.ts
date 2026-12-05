import * as THREE from 'three';
import {
  WORLD_FLORA_VERT_BODY,
  WORLD_FLORA_VERT_PARS,
  type WorldAtmoStateInput,
} from '@ashfox/engine-core/exports/worldSdk';

interface WorldManifestChunk {
  readonly cx: number;
  readonly cz: number;
}

interface WorldManifestPlacement {
  readonly structure: string;
  readonly alias?: string;
  readonly position: readonly [number, number, number];
  readonly facingDeg?: number;
}

interface WorldManifestDoc {
  readonly id?: string;
  readonly size?: number;
  readonly chunkSize?: number;
  readonly seaLevel?: number;
  readonly heightMin?: number;
  readonly heightMax?: number;
  readonly horizonFile?: string;
  readonly canopyFile?: string;
  readonly textureFiles?: readonly string[];
  readonly chunks?: readonly WorldManifestChunk[];
  readonly settlements?: readonly { readonly placements?: readonly WorldManifestPlacement[] }[];
  readonly worldState?: WorldAtmoStateInput;
}

interface LoadWorldOptions {
  readonly onProgress?: (progress: number) => void;
  readonly signal?: AbortSignal;
  readonly structures?: Readonly<Record<string, string>>;
  readonly loadGlb: (
    url: string,
    opts?: { readonly signal?: AbortSignal; readonly onProgress?: (p: number) => void },
  ) => Promise<{ readonly scene: THREE.Object3D }>;
}

interface LoadedWorldBundle {
  readonly scene: THREE.Group;
  readonly animations: readonly THREE.AnimationClip[];
  readonly manifest: WorldManifestDoc;
  readonly heightBins: Map<string, Uint16Array>;
}

const resolveRelativeUrl = (relPath: string, baseUrl: string): string => {
  if (/^(https?:|blob:|data:)/i.test(relPath)) return relPath;
  const rawOrigin = typeof window !== 'undefined' ? window.location.href : '';
  const origin = /^https?:/i.test(rawOrigin) ? rawOrigin : 'http://127.0.0.1/';
  const base = baseUrl ? new URL(baseUrl, origin) : new URL(origin);
  return new URL(relPath, base).href;
};

const collectWorldFiles = (manifest: WorldManifestDoc, manifestUrl: string) => {
  const items: { readonly name: string; readonly url: string }[] = [];
  const chunks = manifest.chunks ?? [];
  if (manifest.horizonFile) {
    items.push({
      name: 'world_horizon',
      url: resolveRelativeUrl(manifest.horizonFile, manifestUrl),
    });
  }
  if (manifest.canopyFile) {
    items.push({ name: 'world_canopy', url: resolveRelativeUrl(manifest.canopyFile, manifestUrl) });
  }
  for (const chunk of chunks) {
    items.push({
      name: `c_${chunk.cx}_${chunk.cz}`,
      url: resolveRelativeUrl(`chunks/c_${chunk.cx}_${chunk.cz}.glb`, manifestUrl),
    });
  }
  return items;
};

const loadPlayableMeta = async (glbUrl: string, signal?: AbortSignal): Promise<unknown> => {
  const u = new URL(glbUrl);
  if (!u.pathname.endsWith('.glb')) return null;
  u.pathname = `${u.pathname.slice(0, -'.glb'.length)}.structure.json`;
  const res = await fetch(u.href, { signal });
  return res.ok ? res.json() : null;
};

const LOD_TIER_RE = /(?:^|_)LOD([0-2])$/i;

const applyInitialLod0 = (root: THREE.Object3D): void => {
  root.traverse((obj) => {
    const m = LOD_TIER_RE.exec(obj.name || '');
    if (!m) return;
    obj.visible = m[1] === '0';
  });
};

const placeSettlementStructures = async (
  manifest: WorldManifestDoc,
  opts: LoadWorldOptions,
): Promise<THREE.Group> => {
  const group = new THREE.Group();
  group.name = 'settlement_structures';
  const placements = (manifest.settlements ?? []).flatMap((s) => s.placements ?? []);
  const ids = [...new Set(placements.map((p) => p.structure))].filter(
    (id) => opts.structures?.[id],
  );
  if (ids.length === 0) return group;
  const entries = await Promise.all(
    ids.map(async (id): Promise<[string, { scene: THREE.Object3D; playable: unknown }]> => {
      const url = resolveRelativeUrl(opts.structures![id]!, '');
      const [gltf, playable] = await Promise.all([
        opts.loadGlb(url, { signal: opts.signal }),
        loadPlayableMeta(url, opts.signal),
      ]);
      return [id, { scene: gltf.scene, playable }];
    }),
  );
  const templates = new Map(entries);
  for (const p of placements) {
    const tpl = templates.get(p.structure);
    if (!tpl) continue;
    const building = tpl.scene.clone(true);
    applyInitialLod0(building);
    if (tpl.playable) building.userData.playable = tpl.playable;
    building.name = `structure_${p.alias ?? p.structure}`;
    building.position.set(p.position[0], p.position[1], p.position[2]);
    building.rotation.y = THREE.MathUtils.degToRad(p.facingDeg ?? 0);
    building.userData.placement = p.alias;
    group.add(building);
  }
  return group;
};

const bindFloraMaterial = (mat: THREE.Material, floraUniforms: Set<{ value: number }>): void => {
  if (mat.name !== 'world_flora_mask') return;
  const cfg = (
    mat.userData as {
      ashfoxFlora?: { windSway?: boolean; swayAmplitude?: number; swayFrequency?: number };
    }
  )?.ashfoxFlora;
  if (!cfg?.windSway) return;
  const ud = mat.userData as Record<string, unknown>;
  const timeUniform = (ud.__ashfoxFloraTime ??= { value: 0 }) as { value: number };
  floraUniforms.add(timeUniform);
  if (ud.__ashfoxFloraBound) return;
  ud.__ashfoxFloraBound = true;
  const amp = typeof cfg.swayAmplitude === 'number' ? cfg.swayAmplitude : 0.08;
  const freq = typeof cfg.swayFrequency === 'number' ? cfg.swayFrequency : 1.6;
  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey;
  mat.customProgramCacheKey = () => `${prevKey ? prevKey.call(mat) : ''}|ashfox_flora_sway`;
  mat.onBeforeCompile = (shader, r) => {
    if (prevCompile) prevCompile.call(mat, shader, r);
    shader.uniforms.uFloraTime = timeUniform;
    shader.uniforms.uFloraAmp = { value: amp };
    shader.uniforms.uFloraFreq = { value: freq };
    shader.vertexShader = `${WORLD_FLORA_VERT_PARS}\n${shader.vertexShader}`;
    shader.vertexShader = shader.vertexShader.replace(
      '#include <begin_vertex>',
      WORLD_FLORA_VERT_BODY,
    );
  };
  mat.needsUpdate = true;
};

const attachFloraWindHook = (root: THREE.Object3D, floraUniforms: Set<{ value: number }>): void => {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      if (mat) bindFloraMaterial(mat, floraUniforms);
    }
  });
};

const loadHeightBins = async (
  manifest: WorldManifestDoc,
  manifestUrl: string,
  signal?: AbortSignal,
): Promise<Map<string, Uint16Array>> => {
  const heightBins = new Map<string, Uint16Array>();
  await Promise.all(
    (manifest.chunks ?? []).map(async (chunk) => {
      const url = resolveRelativeUrl(`chunks/c_${chunk.cx}_${chunk.cz}.height.bin`, manifestUrl);
      try {
        const binRes = await fetch(url, { signal });
        if (binRes.ok) {
          heightBins.set(`${chunk.cx}_${chunk.cz}`, new Uint16Array(await binRes.arrayBuffer()));
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') throw err;
      }
    }),
  );
  return heightBins;
};

const loadWorldGlbParts = async (
  files: readonly { readonly name: string; readonly url: string }[],
  opts: LoadWorldOptions,
) => {
  const progress = new Float64Array(Math.max(1, files.length));
  const emitProgress = (): void => {
    if (!opts.onProgress || files.length === 0) return;
    let sum = 0;
    for (let i = 0; i < files.length; i += 1) sum += progress[i]!;
    opts.onProgress(0.08 + 0.92 * (sum / files.length));
  };
  return Promise.all(
    files.map(async (item, index) => {
      const gltf = await opts.loadGlb(item.url, {
        signal: opts.signal,
        onProgress: (p) => {
          progress[index] = p;
          emitProgress();
        },
      });
      return { name: item.name, scene: gltf.scene };
    }),
  );
};

const isExteriorHorizonTri = (
  pos: THREE.BufferAttribute,
  norm: THREE.BufferAttribute | undefined,
  a: number,
  b: number,
  c: number,
  half: number,
): boolean => {
  const ax = pos.getX(a);
  const az = pos.getZ(a);
  const bx = pos.getX(b);
  const bz = pos.getZ(b);
  const cx = pos.getX(c);
  const cz = pos.getZ(c);
  const maxAbs = Math.max(
    Math.abs(ax),
    Math.abs(az),
    Math.abs(bx),
    Math.abs(bz),
    Math.abs(cx),
    Math.abs(cz),
  );
  if (maxAbs > half + 1e-3) return true;
  if (!norm) return false;
  const tx = (ax + bx + cx) / 3;
  const tz = (az + bz + cz) / 3;
  const onPerimeter = Math.abs(Math.abs(tx) - half) < 1e-2 || Math.abs(Math.abs(tz) - half) < 1e-2;
  return onPerimeter && norm.getX(a) * tx + norm.getZ(a) * tz < -1e-3;
};

const stripInteriorHorizonMesh = (mesh: THREE.Mesh, half: number): void => {
  const geo = mesh.geometry;
  const pos = geo.getAttribute('position') as THREE.BufferAttribute | undefined;
  const idx = geo.getIndex();
  if (!pos || !idx) return;
  const norm = geo.getAttribute('normal') as THREE.BufferAttribute | undefined;
  const kept: number[] = [];
  for (let i = 0; i < idx.count; i += 3) {
    const a = idx.getX(i);
    const b = idx.getX(i + 1);
    const c = idx.getX(i + 2);
    if (isExteriorHorizonTri(pos, norm, a, b, c, half)) kept.push(a, b, c);
  }
  if (kept.length === 0) mesh.visible = false;
  else if (kept.length !== idx.count) geo.setIndex(kept);
};

/** Half extent of the centred square the loaded chunks cover; the horizon fills the rest. */
const chunkCoverageHalf = (manifest: WorldManifestDoc, worldSize: number): number => {
  const chunkSize = manifest.chunkSize || worldSize / 4;
  let half = 0;
  for (const { cx, cz } of manifest.chunks ?? []) {
    const x0 = cx * chunkSize - worldSize * 0.5;
    const z0 = cz * chunkSize - worldSize * 0.5;
    half = Math.max(
      half,
      Math.abs(x0),
      Math.abs(x0 + chunkSize),
      Math.abs(z0),
      Math.abs(z0 + chunkSize),
    );
  }
  return half;
};

const stripInteriorHorizonOverlap = (root: THREE.Object3D, half: number): void => {
  root.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) stripInteriorHorizonMesh(obj as THREE.Mesh, half);
  });
};

const buildLoadedWorldGroup = (
  manifest: WorldManifestDoc,
  loaded: readonly { readonly name: string; readonly scene: THREE.Object3D }[],
  structures: THREE.Group,
): THREE.Group => {
  const root = new THREE.Group();
  root.name = `world_${manifest.id || 'scene'}`;
  const worldSize = manifest.size || 256;
  const hasChunks = (manifest.chunks?.length ?? 0) > 0;
  root.userData.worldMeta = {
    size: worldSize,
    seaLevel: manifest.seaLevel ?? 0,
    heightMin: manifest.heightMin ?? -20,
    heightMax: manifest.heightMax ?? 90,
    worldState: manifest.worldState || null,
  };
  const floraUniforms = new Set<{ value: number }>();
  for (const part of loaded) {
    part.scene.name = part.name;
    if (hasChunks && part.name === 'world_horizon') {
      stripInteriorHorizonOverlap(part.scene, chunkCoverageHalf(manifest, worldSize));
    }
    applyInitialLod0(part.scene);
    attachFloraWindHook(part.scene, floraUniforms);
    root.add(part.scene);
  }
  root.userData.updateFlora = (dt: number) => {
    if (!(dt > 0)) return;
    for (const u of floraUniforms) u.value += dt;
  };
  root.add(structures);
  return root;
};

const loadOptionalHeightTexture = (
  manifest: WorldManifestDoc,
  manifestUrl: string,
): Promise<THREE.Texture | null> => {
  const rel = manifest.textureFiles?.find((p) =>
    /(?:^|[_/])height\.png$|terrain_height\.png$/i.test(p),
  );
  if (!rel || typeof document === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    new THREE.TextureLoader().load(
      resolveRelativeUrl(rel, manifestUrl),
      (tex) => {
        tex.flipY = false;
        tex.colorSpace = THREE.NoColorSpace;
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.RepeatWrapping;
        resolve(tex);
      },
      undefined,
      () => resolve(null),
    );
  });
};

/** Loads a compiled `.world.json` manifest, chunks, canopy, height bins, and structures. */
export const loadWorldFromManifestUrl = async (
  manifestUrl: string,
  opts: LoadWorldOptions,
): Promise<LoadedWorldBundle> => {
  const res = await fetch(manifestUrl, { signal: opts.signal });
  if (!res.ok) {
    throw new Error(`Failed to fetch world manifest (${res.status}): ${manifestUrl}`);
  }
  const manifest = (await res.json()) as WorldManifestDoc;
  if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const files = collectWorldFiles(manifest, manifestUrl);
  opts.onProgress?.(0.08);
  const [heightBins, structures, loaded, heightTex] = await Promise.all([
    loadHeightBins(manifest, manifestUrl, opts.signal),
    placeSettlementStructures(manifest, opts),
    loadWorldGlbParts(files, opts),
    loadOptionalHeightTexture(manifest, manifestUrl),
  ]);
  const root = buildLoadedWorldGroup(manifest, loaded, structures);
  if (heightTex) root.userData.terrainHeightMap = heightTex;
  opts.onProgress?.(1);
  return { scene: root, animations: [], manifest, heightBins };
};
