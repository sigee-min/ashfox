'use strict';

const crypto = require('node:crypto');

const GLB_MAGIC = 0x46546c67;
const GLB_VERSION = 2;
const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;
const align4 = (n) => (n + 3) & ~3;

const COLOR_TEX_KEYS = new Set([
  'baseColorTexture',
  'emissiveTexture',
  'sheenColorTexture',
  'specularColorTexture',
]);
const DATA_TEX_KEYS = new Set([
  'metallicRoughnessTexture',
  'normalTexture',
  'occlusionTexture',
  'clearcoatTexture',
  'clearcoatRoughnessTexture',
  'clearcoatNormalTexture',
  'transmissionTexture',
  'thicknessTexture',
  'anisotropyTexture',
  'specularTexture',
  'iridescenceTexture',
  'iridescenceThicknessTexture',
  'bumpTexture',
]);

const isTexKey = (key) =>
  COLOR_TEX_KEYS.has(key) || DATA_TEX_KEYS.has(key) || key.endsWith('Texture');
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

const parseGlb = (input) => {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (bytes.byteLength < 20) throw new Error('Invalid GLB: too short');
  if (bytes.readUInt32LE(0) !== GLB_MAGIC || bytes.readUInt32LE(4) !== GLB_VERSION) {
    throw new Error('Invalid GLB header');
  }
  const total = Math.min(bytes.byteLength, bytes.readUInt32LE(8));
  let offset = 12;
  let doc = null;
  let bin = Buffer.alloc(0);
  while (offset + 8 <= total) {
    const len = bytes.readUInt32LE(offset);
    const type = bytes.readUInt32LE(offset + 4);
    const end = offset + 8 + len;
    if (end > total) throw new Error('Invalid GLB chunk bounds');
    if (type === JSON_CHUNK && !doc)
      doc = JSON.parse(bytes.subarray(offset + 8, end).toString('utf8'));
    else if (type === BIN_CHUNK && bin.byteLength === 0) bin = bytes.subarray(offset + 8, end);
    offset = end;
  }
  if (!doc) throw new Error('Invalid GLB: missing JSON chunk');
  return { doc, bin };
};

const encodeGlb = (doc, bin) => {
  const jsonRaw = Buffer.from(JSON.stringify(doc), 'utf8');
  const jsonLen = align4(jsonRaw.byteLength);
  const binLen = bin.byteLength > 0 ? align4(bin.byteLength) : 0;
  const total = 12 + 8 + jsonLen + (binLen > 0 ? 8 + binLen : 0);
  const out = Buffer.alloc(total);
  out.writeUInt32LE(GLB_MAGIC, 0);
  out.writeUInt32LE(GLB_VERSION, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jsonLen, 12);
  out.writeUInt32LE(JSON_CHUNK, 16);
  jsonRaw.copy(out, 20);
  out.fill(0x20, 20 + jsonRaw.byteLength, 20 + jsonLen);
  if (binLen > 0) {
    const off = 20 + jsonLen;
    out.writeUInt32LE(binLen, off);
    out.writeUInt32LE(BIN_CHUNK, off + 4);
    bin.copy(out, off + 8);
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
};

const walkMaterialTextures = (obj, onTex, roleHint = 'data') => {
  if (!isPlainObject(obj)) return;
  for (const [key, val] of Object.entries(obj)) {
    if (key === 'extras' || !val) continue;
    if (isTexKey(key) && isPlainObject(val) && Number.isInteger(val.index)) {
      const nextRole = COLOR_TEX_KEYS.has(key)
        ? 'color'
        : DATA_TEX_KEYS.has(key)
          ? 'data'
          : roleHint;
      onTex(val, nextRole);
    } else if (isPlainObject(val)) {
      walkMaterialTextures(val, onTex, roleHint);
    }
  }
};

const findTextureImageIndex = (tex) => {
  if (!tex) return [];
  const out = [];
  if (Number.isInteger(tex.source)) out.push(tex.source);
  if (isPlainObject(tex.extensions)) {
    for (const ext of Object.values(tex.extensions)) {
      if (isPlainObject(ext) && Number.isInteger(ext.source)) out.push(ext.source);
    }
  }
  return out;
};

const collectInteriorAndRigRoots = (doc) => {
  const nodes = doc.nodes || [];
  const interiorSubtree = new Set();
  const ancestors = new Set();
  const rigNodes = new Set();
  const markSubtree = (idx) => {
    if (interiorSubtree.has(idx) || !nodes[idx]) return;
    interiorSubtree.add(idx);
    for (const child of nodes[idx].children || []) markSubtree(child);
  };
  const visit = (idx, stack) => {
    const node = nodes[idx];
    if (!node) return;
    if (node.extras?.ashfoxRole === 'interior_props') {
      for (const a of stack) ancestors.add(a);
      markSubtree(idx);
      return;
    }
    stack.push(idx);
    for (const child of node.children || []) visit(child, stack);
    stack.pop();
  };
  const scenes = doc.scenes || [];
  const visitedRoots = new Set();
  for (const scene of scenes) {
    for (const root of scene.nodes || []) {
      visitedRoots.add(root);
      visit(root, []);
    }
  }
  if (interiorSubtree.size === 0) return null;

  const parentOf = new Map();
  nodes.forEach((node, i) => {
    for (const child of node.children || []) parentOf.set(child, i);
  });
  const addAncestors = (idx, target) => {
    let cur = parentOf.get(idx);
    while (cur !== undefined && !target.has(cur) && !interiorSubtree.has(cur)) {
      target.add(cur);
      cur = parentOf.get(cur);
    }
  };
  const skins = doc.skins || [];
  for (const idx of interiorSubtree) {
    const skinIdx = nodes[idx]?.skin;
    if (!Number.isInteger(skinIdx) || !skins[skinIdx]) continue;
    const skin = skins[skinIdx];
    for (const j of skin.joints || []) {
      if (!interiorSubtree.has(j)) rigNodes.add(j);
      addAncestors(j, rigNodes);
    }
    if (Number.isInteger(skin.skeleton)) {
      if (!interiorSubtree.has(skin.skeleton)) rigNodes.add(skin.skeleton);
      addAncestors(skin.skeleton, rigNodes);
    }
  }
  const keptNodes = new Set([...interiorSubtree, ...ancestors, ...rigNodes]);
  return { interiorSubtree, keptNodes };
};

const collectReachableGraph = (doc, interiorSubtree, keptNodes) => {
  const nodes = doc.nodes || [];
  const meshes = doc.meshes || [];
  const materials = doc.materials || [];
  const textures = doc.textures || [];
  const accessors = doc.accessors || [];
  const skins = doc.skins || [];
  const keptMeshes = new Set();
  const keptSkins = new Set();
  const keptMaterials = new Set();
  const keptTextures = new Set();
  const keptSamplers = new Set();
  const keptAccessors = new Set();
  const imageRoles = new Map();
  const keptAnimations = [];

  const markAcc = (i) => Number.isInteger(i) && accessors[i] && keptAccessors.add(i);
  const markTex = (texIdx, role) => {
    const tex = textures[texIdx];
    if (!tex) return;
    keptTextures.add(texIdx);
    if (Number.isInteger(tex.sampler)) keptSamplers.add(tex.sampler);
    for (const imgIdx of findTextureImageIndex(tex)) {
      let roles = imageRoles.get(imgIdx);
      if (!roles) {
        roles = { color: false, data: false };
        imageRoles.set(imgIdx, roles);
      }
      if (role === 'color') roles.color = true;
      else roles.data = true;
    }
  };

  for (const idx of interiorSubtree) {
    const node = nodes[idx];
    if (Number.isInteger(node.mesh) && meshes[node.mesh]) keptMeshes.add(node.mesh);
    if (Number.isInteger(node.skin) && skins[node.skin]) keptSkins.add(node.skin);
    const gpuAttrs = node.extensions?.EXT_mesh_gpu_instancing?.attributes;
    if (isPlainObject(gpuAttrs)) Object.values(gpuAttrs).forEach(markAcc);
  }
  for (const skinIdx of keptSkins) markAcc(skins[skinIdx].inverseBindMatrices);
  for (const meshIdx of keptMeshes) {
    for (const prim of meshes[meshIdx].primitives || []) {
      Object.values(prim.attributes || {}).forEach(markAcc);
      markAcc(prim.indices);
      for (const target of prim.targets || []) Object.values(target).forEach(markAcc);
      if (Number.isInteger(prim.material) && materials[prim.material]) {
        keptMaterials.add(prim.material);
      }
    }
  }
  for (const matIdx of keptMaterials) {
    walkMaterialTextures(materials[matIdx], (info, role) => markTex(info.index, role));
  }
  for (const anim of doc.animations || []) {
    const channels = (anim.channels || []).filter((ch) => keptNodes.has(ch.target?.node));
    if (channels.length === 0) continue;
    const samplerIds = new Set(channels.map((ch) => ch.sampler));
    for (const sId of samplerIds) {
      const s = anim.samplers?.[sId];
      if (s) {
        markAcc(s.input);
        markAcc(s.output);
      }
    }
    keptAnimations.push({ anim, channels, samplerIds });
  }
  return {
    keptMeshes,
    keptSkins,
    keptMaterials,
    keptTextures,
    keptSamplers,
    keptAccessors,
    imageRoles,
    keptAnimations,
  };
};

const readImageBytes = (doc, bin, img) => {
  if (Number.isInteger(img.bufferView)) {
    const bv = doc.bufferViews?.[img.bufferView];
    if (!bv || bv.buffer !== 0 || bv.extensions?.EXT_meshopt_compression) {
      throw new Error('Unsupported image bufferView layout');
    }
    const start = bv.byteOffset ?? 0;
    return bin.subarray(start, start + bv.byteLength);
  }
  if (typeof img.uri === 'string' && img.uri.startsWith('data:')) {
    const comma = img.uri.indexOf(',');
    if (comma < 0) return Buffer.from(img.uri, 'utf8');
    const meta = img.uri.slice(5, comma);
    const body = img.uri.slice(comma + 1);
    return meta.endsWith(';base64')
      ? Buffer.from(body, 'base64')
      : Buffer.from(decodeURIComponent(body), 'utf8');
  }
  return null;
};

const usesQuantizedAttribute = (doc) => {
  const accessors = doc.accessors || [];
  for (const mesh of doc.meshes || []) {
    for (const prim of mesh.primitives || []) {
      for (const [name, idx] of Object.entries(prim.attributes || {})) {
        const ct = accessors[idx]?.componentType;
        if (!ct || ct === 5126) continue;
        if (name === 'POSITION' || name === 'NORMAL' || name === 'TANGENT') return true;
        if (
          (name.startsWith('TEXCOORD_') || name.startsWith('COLOR_')) &&
          (ct === 5120 || ct === 5122)
        ) {
          return true;
        }
      }
    }
  }
  return false;
};

const buildUsedExtensions = (doc, hasMeshopt, sourceDoc) => {
  const present = new Set();
  if (hasMeshopt) present.add('EXT_meshopt_compression');
  if (
    usesQuantizedAttribute(doc) &&
    ((sourceDoc.extensionsUsed || []).includes('KHR_mesh_quantization') ||
      (sourceDoc.extensionsRequired || []).includes('KHR_mesh_quantization'))
  ) {
    present.add('KHR_mesh_quantization');
  }
  const scanExt = (obj) => {
    if (!isPlainObject(obj)) return;
    if (isPlainObject(obj.extensions)) {
      for (const k of Object.keys(obj.extensions)) present.add(k);
    }
  };
  for (const mat of doc.materials || []) {
    walkMaterialTextures(mat, (info) => scanExt(info));
  }
  for (const arr of [
    doc.scenes,
    doc.nodes,
    doc.materials,
    doc.textures,
    doc.samplers,
    doc.images,
    doc.meshes,
    doc.skins,
    doc.accessors,
    doc.bufferViews,
    doc.animations,
  ]) {
    for (const item of arr || []) scanExt(item);
  }
  for (const mesh of doc.meshes || []) for (const p of mesh.primitives || []) scanExt(p);
  const used = (sourceDoc.extensionsUsed || []).filter((e) => present.has(e));
  for (const k of present) if (!used.includes(k)) used.push(k);
  const req = (sourceDoc.extensionsRequired || []).filter((e) => present.has(e));
  return {
    ...(used.length ? { extensionsUsed: used } : {}),
    ...(req.length ? { extensionsRequired: req } : {}),
  };
};

const copyPhysicalSlice = (chunks, state, bufIdx, srcBuf, offset, length) => {
  if (bufIdx !== 0) throw new Error(`Unsupported external buffer index ${bufIdx}`);
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    offset + length > srcBuf.byteLength
  ) {
    throw new Error(`Out-of-bounds bufferView slice [${offset}, ${offset + length}]`);
  }
  const pad = align4(state.physLen) - state.physLen;
  if (pad > 0) {
    chunks.push(Buffer.alloc(pad));
    state.physLen += pad;
  }
  const dstOffset = state.physLen;
  chunks.push(srcBuf.subarray(offset, offset + length));
  state.physLen += length;
  return dstOffset;
};

const remapBufferViews = (doc, bin, neededViews, imgViewMap) => {
  const srcViews = doc.bufferViews || [];
  const chunks = [];
  const state = { physLen: 0, virtLen: 0 };
  const viewMap = new Map();
  const outViews = [];
  let hasMeshopt = false;

  const allocView = (oldIdx) => {
    if (viewMap.has(oldIdx)) return viewMap.get(oldIdx);
    const bv = srcViews[oldIdx];
    if (!bv) throw new Error(`Missing bufferView ${oldIdx}`);
    const ext = bv.extensions?.EXT_meshopt_compression;
    const dstIdx = outViews.length;
    viewMap.set(oldIdx, dstIdx);
    if (ext) {
      hasMeshopt = true;
      const physOff = copyPhysicalSlice(
        chunks,
        state,
        ext.buffer ?? 0,
        bin,
        ext.byteOffset ?? 0,
        ext.byteLength,
      );
      const virtOff = align4(state.virtLen);
      state.virtLen = virtOff + bv.byteLength;
      const next = structuredClone(bv);
      delete next.byteOffset;
      next.buffer = 1;
      next.extensions.EXT_meshopt_compression = { ...ext, buffer: 0, byteOffset: physOff };
      outViews.push(next);
      return dstIdx;
    }
    const physOff = copyPhysicalSlice(
      chunks,
      state,
      bv.buffer ?? 0,
      bin,
      bv.byteOffset ?? 0,
      bv.byteLength,
    );
    outViews.push({ ...structuredClone(bv), buffer: 0, byteOffset: physOff });
    return dstIdx;
  };

  for (const oldImgView of [...imgViewMap.keys()].sort((a, b) => a - b)) {
    imgViewMap.set(oldImgView, allocView(oldImgView));
  }
  const sorted = [...neededViews].sort((a, b) => a - b);
  // Group overlapping uncompressed views on buffer 0 so intra-slice aliasing stays intact.
  const plainZero = sorted.filter((i) => {
    if (viewMap.has(i)) return false;
    const bv = srcViews[i];
    return bv && (bv.buffer ?? 0) === 0 && !bv.extensions?.EXT_meshopt_compression;
  });
  plainZero.sort((a, b) => (srcViews[a].byteOffset ?? 0) - (srcViews[b].byteOffset ?? 0));
  let group = [];
  let groupEnd = -1;
  const flushGroup = () => {
    if (group.length === 0) return;
    if (group.length === 1) {
      allocView(group[0]);
      group = [];
      return;
    }
    const start = srcViews[group[0]].byteOffset ?? 0;
    const baseOff = copyPhysicalSlice(chunks, state, 0, bin, start, groupEnd - start);
    for (const oldIdx of group) {
      const bv = srcViews[oldIdx];
      viewMap.set(oldIdx, outViews.length);
      outViews.push({
        ...structuredClone(bv),
        buffer: 0,
        byteOffset: baseOff + ((bv.byteOffset ?? 0) - start),
      });
    }
    group = [];
  };
  for (const i of plainZero) {
    const bv = srcViews[i];
    const start = bv.byteOffset ?? 0;
    const end = start + bv.byteLength;
    if (group.length > 0 && start >= groupEnd) flushGroup();
    group.push(i);
    groupEnd = Math.max(groupEnd, end);
  }
  flushGroup();
  for (const i of sorted) allocView(i);

  const outBin = Buffer.concat(chunks);
  const buffers = [];
  if (outBin.byteLength > 0 || hasMeshopt) buffers.push({ byteLength: outBin.byteLength });
  if (hasMeshopt) buffers.push({ byteLength: align4(state.virtLen) });
  return { outViews, outBin, buffers, viewMap, hasMeshopt };
};

const validateClosedResourceGraph = (doc, binByteLength) => {
  const checkIdx = (val, arr, label) => {
    if (!Number.isInteger(val) || val < 0 || val >= (arr?.length ?? 0)) {
      throw new Error(`Dangling ${label} index: ${val}`);
    }
  };
  const buffers = doc.buffers || [];
  const views = doc.bufferViews || [];
  const accessors = doc.accessors || [];
  const images = doc.images || [];
  const samplers = doc.samplers || [];
  const textures = doc.textures || [];
  const materials = doc.materials || [];
  const meshes = doc.meshes || [];
  const skins = doc.skins || [];
  const nodes = doc.nodes || [];
  if (buffers.length > 0 && buffers[0].byteLength > binByteLength) {
    throw new Error(`Buffer 0 length ${buffers[0].byteLength} exceeds BIN size ${binByteLength}`);
  }
  for (const [i, bv] of views.entries()) {
    checkIdx(bv.buffer, buffers, `bufferView[${i}].buffer`);
    const ext = bv.extensions?.EXT_meshopt_compression;
    if (ext) {
      checkIdx(ext.buffer, buffers, `bufferView[${i}].meshopt.buffer`);
      if ((ext.byteOffset ?? 0) + ext.byteLength > buffers[ext.buffer].byteLength) {
        throw new Error(`bufferView[${i}] meshopt slice exceeds buffer`);
      }
    } else if ((bv.byteOffset ?? 0) + bv.byteLength > buffers[bv.buffer].byteLength) {
      throw new Error(`bufferView[${i}] exceeds buffer`);
    }
  }
  for (const [i, acc] of accessors.entries()) {
    if (acc.bufferView !== undefined) checkIdx(acc.bufferView, views, `accessor[${i}].bufferView`);
    if (acc.sparse) {
      checkIdx(acc.sparse.indices?.bufferView, views, `accessor[${i}].sparse.indices`);
      checkIdx(acc.sparse.values?.bufferView, views, `accessor[${i}].sparse.values`);
    }
  }
  for (const [i, img] of images.entries()) {
    if (img.bufferView !== undefined) checkIdx(img.bufferView, views, `image[${i}].bufferView`);
  }
  for (const [i, tex] of textures.entries()) {
    if (tex.source !== undefined) checkIdx(tex.source, images, `texture[${i}].source`);
    if (tex.sampler !== undefined) checkIdx(tex.sampler, samplers, `texture[${i}].sampler`);
    for (const src of findTextureImageIndex(tex)) checkIdx(src, images, `texture[${i}].ext.source`);
  }
  for (const [i, mat] of materials.entries()) {
    walkMaterialTextures(mat, (info) => checkIdx(info.index, textures, `material[${i}].texture`));
  }
  for (const [i, mesh] of meshes.entries()) {
    for (const p of mesh.primitives || []) {
      for (const a of Object.values(p.attributes || {})) checkIdx(a, accessors, `mesh[${i}].attr`);
      if (p.indices !== undefined) checkIdx(p.indices, accessors, `mesh[${i}].indices`);
      if (p.material !== undefined) checkIdx(p.material, materials, `mesh[${i}].material`);
      for (const t of p.targets || [])
        for (const a of Object.values(t)) checkIdx(a, accessors, `mesh[${i}].target`);
    }
  }
  for (const [i, skin] of skins.entries()) {
    if (skin.inverseBindMatrices !== undefined)
      checkIdx(skin.inverseBindMatrices, accessors, `skin[${i}].ibm`);
    if (skin.skeleton !== undefined) checkIdx(skin.skeleton, nodes, `skin[${i}].skeleton`);
    for (const j of skin.joints || []) checkIdx(j, nodes, `skin[${i}].joint`);
  }
  for (const [i, node] of nodes.entries()) {
    if (node.mesh !== undefined) checkIdx(node.mesh, meshes, `node[${i}].mesh`);
    if (node.skin !== undefined) checkIdx(node.skin, skins, `node[${i}].skin`);
    const attrs = node.extensions?.EXT_mesh_gpu_instancing?.attributes;
    if (isPlainObject(attrs)) {
      for (const a of Object.values(attrs)) checkIdx(a, accessors, `node[${i}].instancing`);
    }
    for (const c of node.children || []) checkIdx(c, nodes, `node[${i}].child`);
  }
  const color = new Uint8Array(nodes.length);
  const dfs = (i) => {
    if (color[i] === 1) throw new Error(`Cycle detected at node ${i}`);
    if (color[i] === 2) return;
    color[i] = 1;
    for (const c of nodes[i].children || []) dfs(c);
    color[i] = 2;
  };
  for (const sc of doc.scenes || [])
    for (const r of sc.nodes || []) (checkIdx(r, nodes, 'scene.node'), dfs(r));
  for (const [i, anim] of (doc.animations || []).entries()) {
    for (const s of anim.samplers || []) {
      checkIdx(s.input, accessors, `animation[${i}].sampler.input`);
      checkIdx(s.output, accessors, `animation[${i}].sampler.output`);
    }
    for (const ch of anim.channels || []) {
      checkIdx(ch.sampler, anim.samplers, `animation[${i}].channel.sampler`);
      if (ch.target?.node !== undefined)
        checkIdx(ch.target.node, nodes, `animation[${i}].channel.node`);
    }
  }
};

const extractInteriorProps = (inputBytes) => {
  const { doc, bin } = parseGlb(inputBytes);
  const rootSets = collectInteriorAndRigRoots(doc);
  if (!rootSets) return null;
  const { interiorSubtree, keptNodes } = rootSets;
  const g = collectReachableGraph(doc, interiorSubtree, keptNodes);

  // Deduplicate images by content digest and color/data interpretation.
  const imgMap = new Map();
  const imgKeyToOut = new Map();
  const outImages = [];
  const imgViewMap = new Map();
  let dedupedImages = 0;
  for (const oldIdx of [...g.imageRoles.keys()].sort((a, b) => a - b)) {
    const img = doc.images[oldIdx];
    const roles = g.imageRoles.get(oldIdx);
    const payload = readImageBytes(doc, bin, img);
    const interp = `${img.mimeType || ''}|c=${roles.color ? 1 : 0}|d=${roles.data ? 1 : 0}|e=${JSON.stringify(img.extensions ?? null)}`;
    const key = payload ? `${sha256(payload)}|${interp}` : `uri:${img.uri || oldIdx}|${interp}`;
    if (imgKeyToOut.has(key)) {
      imgMap.set(oldIdx, imgKeyToOut.get(key));
      dedupedImages += 1;
      continue;
    }
    const dstIdx = outImages.length;
    imgKeyToOut.set(key, dstIdx);
    imgMap.set(oldIdx, dstIdx);
    outImages.push(structuredClone(img));
    if (Number.isInteger(img.bufferView)) imgViewMap.set(img.bufferView, -1);
  }

  const neededViews = new Set(imgViewMap.keys());
  for (const accIdx of g.keptAccessors) {
    const acc = doc.accessors[accIdx];
    if (Number.isInteger(acc.bufferView)) neededViews.add(acc.bufferView);
    if (acc.sparse) {
      if (Number.isInteger(acc.sparse.indices?.bufferView))
        neededViews.add(acc.sparse.indices.bufferView);
      if (Number.isInteger(acc.sparse.values?.bufferView))
        neededViews.add(acc.sparse.values.bufferView);
    }
  }
  const { outViews, outBin, buffers, viewMap, hasMeshopt } = remapBufferViews(
    doc,
    bin,
    neededViews,
    imgViewMap,
  );
  for (const img of outImages) {
    if (Number.isInteger(img.bufferView)) img.bufferView = imgViewMap.get(img.bufferView);
  }

  const mapBySorted = (set) => {
    const m = new Map();
    [...set].sort((a, b) => a - b).forEach((oldIdx, newIdx) => m.set(oldIdx, newIdx));
    return m;
  };
  const nodeMap = mapBySorted(keptNodes);
  const meshMap = mapBySorted(g.keptMeshes);
  const skinMap = mapBySorted(g.keptSkins);
  const matMap = mapBySorted(g.keptMaterials);
  const texMap = mapBySorted(g.keptTextures);
  const sampMap = mapBySorted(g.keptSamplers);
  const accMap = mapBySorted(g.keptAccessors);

  const outSamplers = [...sampMap.keys()].map((i) => structuredClone(doc.samplers[i]));
  const outTextures = [...texMap.keys()].map((i) => {
    const t = structuredClone(doc.textures[i]);
    if (Number.isInteger(t.source)) t.source = imgMap.get(t.source);
    if (Number.isInteger(t.sampler)) t.sampler = sampMap.get(t.sampler);
    if (isPlainObject(t.extensions)) {
      for (const ext of Object.values(t.extensions)) {
        if (isPlainObject(ext) && Number.isInteger(ext.source)) ext.source = imgMap.get(ext.source);
      }
    }
    return t;
  });
  const outMaterials = [...matMap.keys()].map((i) => {
    const m = structuredClone(doc.materials[i]);
    walkMaterialTextures(m, (info) => {
      info.index = texMap.get(info.index);
    });
    return m;
  });
  const outAccessors = [...accMap.keys()].map((i) => {
    const a = structuredClone(doc.accessors[i]);
    if (Number.isInteger(a.bufferView)) a.bufferView = viewMap.get(a.bufferView);
    if (a.sparse) {
      a.sparse.indices.bufferView = viewMap.get(a.sparse.indices.bufferView);
      a.sparse.values.bufferView = viewMap.get(a.sparse.values.bufferView);
    }
    return a;
  });
  const outMeshes = [...meshMap.keys()].map((i) => {
    const m = structuredClone(doc.meshes[i]);
    m.primitives = (m.primitives || []).map((p) => {
      const attrs = {};
      for (const [k, v] of Object.entries(p.attributes || {})) attrs[k] = accMap.get(v);
      const next = { ...p, attributes: attrs };
      if (Number.isInteger(p.indices)) next.indices = accMap.get(p.indices);
      if (Number.isInteger(p.material)) next.material = matMap.get(p.material);
      if (p.targets) {
        next.targets = p.targets.map((t) =>
          Object.fromEntries(Object.entries(t).map(([k, v]) => [k, accMap.get(v)])),
        );
      }
      return next;
    });
    return m;
  });
  const outSkins = [...skinMap.keys()].map((i) => {
    const s = structuredClone(doc.skins[i]);
    if (Number.isInteger(s.inverseBindMatrices))
      s.inverseBindMatrices = accMap.get(s.inverseBindMatrices);
    if (Number.isInteger(s.skeleton)) s.skeleton = nodeMap.get(s.skeleton);
    s.joints = (s.joints || []).map((j) => nodeMap.get(j));
    return s;
  });
  const outNodes = [...nodeMap.keys()].map((oldIdx) => {
    const src = doc.nodes[oldIdx];
    const inInterior = interiorSubtree.has(oldIdx);
    const next = structuredClone(src);
    if (next.children) {
      next.children = next.children.filter((c) => keptNodes.has(c)).map((c) => nodeMap.get(c));
      if (next.children.length === 0) delete next.children;
    }
    if (!inInterior) {
      delete next.mesh;
      delete next.skin;
      delete next.camera;
      delete next.weights;
      if (next.extensions?.EXT_mesh_gpu_instancing) {
        delete next.extensions.EXT_mesh_gpu_instancing;
        if (Object.keys(next.extensions).length === 0) delete next.extensions;
      }
    } else {
      if (Number.isInteger(next.mesh)) next.mesh = meshMap.get(next.mesh);
      if (Number.isInteger(next.skin)) next.skin = skinMap.get(next.skin);
      const attrs = next.extensions?.EXT_mesh_gpu_instancing?.attributes;
      if (isPlainObject(attrs)) {
        for (const [k, v] of Object.entries(attrs)) attrs[k] = accMap.get(v);
      }
    }
    return next;
  });
  const outAnimations = g.keptAnimations.map(({ anim, channels, samplerIds }) => {
    const sMap = mapBySorted(samplerIds);
    return {
      ...(anim.name !== undefined ? { name: anim.name } : {}),
      ...(anim.extras !== undefined ? { extras: structuredClone(anim.extras) } : {}),
      samplers: [...sMap.keys()].map((si) => {
        const s = structuredClone(anim.samplers[si]);
        s.input = accMap.get(s.input);
        s.output = accMap.get(s.output);
        return s;
      }),
      channels: channels.map((ch) => ({
        sampler: sMap.get(ch.sampler),
        target: { ...ch.target, node: nodeMap.get(ch.target.node) },
      })),
    };
  });
  const outScenes = [];
  let defaultScene;
  (doc.scenes || []).forEach((sc, i) => {
    const roots = (sc.nodes || []).filter((r) => keptNodes.has(r)).map((r) => nodeMap.get(r));
    if (roots.length === 0) return;
    if (i === (doc.scene ?? 0)) defaultScene = outScenes.length;
    outScenes.push({ ...structuredClone(sc), nodes: roots });
  });
  const outDoc = {
    asset: structuredClone(doc.asset || { version: '2.0' }),
    ...(doc.extras !== undefined ? { extras: structuredClone(doc.extras) } : {}),
    ...(outScenes.length ? { scene: defaultScene ?? 0, scenes: outScenes } : {}),
    nodes: outNodes,
    ...(outMeshes.length ? { meshes: outMeshes } : {}),
    ...(outSkins.length ? { skins: outSkins } : {}),
    ...(outMaterials.length ? { materials: outMaterials } : {}),
    ...(outTextures.length ? { textures: outTextures } : {}),
    ...(outSamplers.length ? { samplers: outSamplers } : {}),
    ...(outImages.length ? { images: outImages } : {}),
    ...(outAccessors.length ? { accessors: outAccessors } : {}),
    ...(outViews.length ? { bufferViews: outViews } : {}),
    ...(buffers.length ? { buffers } : {}),
    ...(outAnimations.length ? { animations: outAnimations } : {}),
  };
  Object.assign(outDoc, buildUsedExtensions(outDoc, hasMeshopt, doc));
  validateClosedResourceGraph(outDoc, outBin.byteLength);
  const bytes = encodeGlb(outDoc, outBin);
  return {
    bytes,
    stats: {
      sourceBytes: inputBytes.byteLength,
      outputBytes: bytes.byteLength,
      nodesKept: outNodes.length,
      nodesTotal: (doc.nodes || []).length,
      meshesKept: outMeshes.length,
      meshesTotal: (doc.meshes || []).length,
      imagesKept: outImages.length,
      imagesDeduped: dedupedImages,
      hasMeshopt,
    },
  };
};

const extractInteriorPropsGlb = (inputBytes) => extractInteriorProps(inputBytes)?.bytes ?? null;

module.exports = {
  extractInteriorProps,
  extractInteriorPropsGlb,
  validateClosedResourceGraph,
};
