// This probe runs in the same browser bundle as the generated Three SDK.
function check(condition, message) {
  if (!condition) throw new Error(message);
}

function draw(renderer, scene, distance, size, columns = 1) {
  const camera = new THREE.OrthographicCamera(-columns, columns, 1, -1, 0.1, 200);
  camera.position.z = distance;
  const target = new THREE.WebGLRenderTarget(size * columns, size);
  const pixels = new Uint8Array(4 * size * size * columns);
  try {
    renderer.setRenderTarget(target);
    renderer.render(scene, camera);
    renderer.readRenderTargetPixels(target, 0, 0, target.width, size, pixels);
    return pixels;
  } finally {
    renderer.setRenderTarget(null);
    target.dispose();
  }
}

// Compare every aligned block (including both sides of every slot boundary)
// against a box filter of the original straight-alpha GPU upload.
function blockMean(base, width, x, y, span) {
  const mean = [0, 0, 0, 0];
  for (let j = 0; j < span; j++)
    for (let i = 0; i < span; i++) {
      const index = 4 * ((y + j) * width + x + i);
      for (let c = 0; c < 4; c++) mean[c] += base[index + c];
    }
  return mean.map((sum) => sum / (span * span));
}

function verifyLevel(base, filtered, masked, width, level) {
  const span = 2 ** level;
  let covered = 0;
  for (let y = 0; y < width; y += span)
    for (let x = 0; x < width; x += span) {
      const index = 4 * ((y / span) * (width / span) + x / span);
      const expected = blockMean(base, width, x, y, span);
      const alpha = filtered[index + 3];
      const label = `mip ${level}, pixel ${x},${y}`;
      check(Math.abs(alpha - expected[3]) <= level, 'coverage ' + label);
      if (alpha > 0) {
        for (let c = 0; c < 3; c++)
          check(
            Math.abs(filtered[index + c] - expected[c]) <= 1 + level * 2,
            'slot color ' + label + ' observed ' + filtered[index + c] + ' expected ' + expected[c],
          );
      }
      const visible = masked[index + 3] !== 0;
      const passesCutoff = alpha >= 128;
      check(visible === passesCutoff, 'cutoff ' + label);
      if (visible) covered++;
    }
  return covered;
}

// Inspect the actual map lookup just before the material's alpha test.
// The normal render above the cutoff runs with the unmodified SDK hook.
function verifyMips(renderer, scene, material) {
  const width = material.map.image.width;
  const render = (level) => draw(renderer, scene, 4, width >> level);
  const levels = [0, 1, 2, 3, 4];
  const masks = levels.map(render);
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey;
  function inspect(expression) {
    material.onBeforeCompile = function (shader, r) {
      compile.call(this, shader, r);
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <color_fragment>',
        `gl_FragColor = ${expression}; return;`,
      );
    };
    material.customProgramCacheKey = () => key.call(material) + expression;
    material.needsUpdate = true;
  }
  try {
    inspect('textureLod(map, vMapUv, 0.0)');
    const base = render(0);
    inspect('diffuseColor');
    const samples = levels.map(render);
    const counts = levels.map((level) =>
      verifyLevel(base, samples[level], masks[level], width, level),
    );
    // A 32px footprint must still pick a single aligned mip-4 block.
    const distant = render(5);
    const size = width >> 5;
    for (let i = 0; i < distant.length; i++) {
      const x = Math.floor(i / 4) % size;
      const y = Math.floor(i / (4 * size));
      const source = 4 * ((2 * y + 1) * 2 * size + 2 * x + 1) + (i % 4);
      check(distant[i] === samples[4][source], 'sample beyond isolated mip chain');
    }
    check(counts[0] > 0 && counts[0] < width * width, 'missing cutout');
    return counts;
  } finally {
    material.onBeforeCompile = compile;
    material.customProgramCacheKey = key;
    material.needsUpdate = true;
  }
}

function verifyShadows(renderer, scene, card, env) {
  const sun = new THREE.DirectionalLight(0xffffff, 3);
  sun.position.set(0, 5, 5);
  sun.castShadow = true;
  sun.shadow.bias = -0.002;
  const ambient = new THREE.HemisphereLight(0xdce8ff, 0x606060, 0.55);
  const blocker = new THREE.Mesh(
    new THREE.BoxGeometry(2.2, 2.2, 0.2),
    new THREE.MeshBasicMaterial(),
  );
  blocker.position.set(-1, 2.5, 2.5);
  blocker.castShadow = true;
  card.position.x = -1;
  const twin = card.clone();
  twin.position.x = 1;
  scene.add(sun, ambient, blocker, twin);
  function measure() {
    const pixels = draw(renderer, scene, 6, 128, 2);
    const light = [0, 0];
    for (let i = 0; i < pixels.length; i += 4)
      light[Math.floor(i / (4 * 128)) % 2] += pixels[i] + pixels[i + 1] + pixels[i + 2];
    return light;
  }
  try {
    const [shade, lit] = measure();
    blocker.castShadow = false;
    const [left, right] = measure();
    check(left > 0 && Math.abs(left - right) < right * 0.01, 'unequal control cards');
    check(shade > 0 && shade < lit * 0.8 && lit > right * 0.95, 'shadow did not isolate left card');
    // Without scene ambient or sun light, foliage must not self-glow with hardcoded green ambient.
    const prevSun = env.sunColor.value.clone();
    ambient.intensity = 0;
    sun.intensity = 0;
    env.sunColor.value.setRGB(0, 0, 0);
    const [darkShade] = measure();
    env.sunColor.value.copy(prevSun);
    check(darkShade === 0, `hardcoded green ambient remained: dark=${darkShade}`);
    return shade / lit;
  } finally {
    scene.remove(sun, ambient, blocker, twin);
    card.position.x = 0;
    sun.dispose();
    ambient.dispose();
    blocker.geometry.dispose();
    blocker.material.dispose();
  }
}

function verifyFade(renderer, scene, geometry) {
  geometry.setAttribute(
    'uv1',
    new THREE.Float32BufferAttribute([128, 1, 128, 1, 128, 0, 128, 0], 2),
  );
  const counts = [94, 112.5, 131].map((distance) => {
    const pixels = draw(renderer, scene, distance, 256);
    let n = 0;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) n++;
    return n;
  });
  const [near, mid, far] = counts;
  check(near > mid && mid > 0 && far === 0, 'distance fade ' + counts);
  return counts;
}

function verifyLeafCutoutShadowAndMotion(renderer, mesh, timeUniform, env) {
  const { material, customDepthMaterial } = mesh;
  check(customDepthMaterial && customDepthMaterial.isMeshDepthMaterial, 'missing sway depth mat');
  check(customDepthMaterial.map === material.map, 'depth mat shares live atlas map');
  check(customDepthMaterial.alphaTest === material.alphaTest, 'depth mat shares alphaTest');
  check(customDepthMaterial.side === THREE.DoubleSide, 'depth mat is double-sided');

  const scene = new THREE.Scene();
  const sun = new THREE.DirectionalLight(0xffffff, 3);
  sun.position.set(0, 0, 8);
  sun.castShadow = true;
  sun.shadow.camera.left = -2;
  sun.shadow.camera.right = 2;
  sun.shadow.camera.top = 2;
  sun.shadow.camera.bottom = -2;
  sun.shadow.camera.near = 0.5;
  sun.shadow.camera.far = 20;
  sun.shadow.mapSize.set(256, 256);
  const receiver = new THREE.Mesh(
    new THREE.PlaneGeometry(4, 4),
    new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0 }),
  );
  receiver.receiveShadow = true;
  const casterGeo = new THREE.PlaneGeometry(1.4, 1.4);
  // Sample a single leaf tile rect from the exported mesh geometry so pores are genuine leaf cutouts.
  const srcUv = mesh.geometry.getAttribute('uv');
  let u0 = 1,
    v0 = 1,
    u1 = 0,
    v1 = 0;
  for (let i = 0; i < Math.min(4, srcUv.count); i++) {
    u0 = Math.min(u0, srcUv.getX(i));
    v0 = Math.min(v0, srcUv.getY(i));
    u1 = Math.max(u1, srcUv.getX(i));
    v1 = Math.max(v1, srcUv.getY(i));
  }
  casterGeo.setAttribute(
    'uv',
    new THREE.Float32BufferAttribute([u0, v1, u1, v1, u0, v0, u1, v0], 2),
  );
  casterGeo.setAttribute(
    'uv1',
    new THREE.Float32BufferAttribute([512, 0.35, 512, 0.35, 512, 0.35, 512, 0.35], 2),
  );
  casterGeo.setAttribute(
    'color',
    new THREE.Float32BufferAttribute(new Float32Array(12).fill(1), 3),
  );
  const caster = new THREE.Mesh(casterGeo, material);
  caster.customDepthMaterial = customDepthMaterial;
  caster.castShadow = true;
  caster.position.z = 2;
  scene.add(sun, receiver, caster);

  const measureShadow = () => {
    caster.visible = true;
    const withCaster = draw(renderer, scene, 5, 128);
    // Hide caster only from color pass via off-camera check? Measure shadow on receiver by reading
    // receiver pixels outside vs inside caster footprint, or hide caster after shadow map update:
    renderer.shadowMap.autoUpdate = false;
    caster.visible = false;
    const shadowOnly = draw(renderer, scene, 5, 128);
    renderer.shadowMap.autoUpdate = true;
    caster.visible = true;
    return { withCaster, shadowOnly };
  };

  try {
    env.windSpeed = 3.0;
    timeUniform.value = 0.0;
    const t0 = measureShadow().shadowOnly;
    timeUniform.value = 1.6;
    const t1 = measureShadow().shadowOnly;

    let dark0 = 0;
    let lit0 = 0;
    let movedPx = 0;
    for (let i = 0; i < t0.length; i += 4) {
      const l0 = t0[i] + t0[i + 1] + t0[i + 2];
      const l1 = t1[i] + t1[i + 1] + t1[i + 2];
      if (l0 < 120) dark0++;
      else lit0++;
      if (Math.abs(l0 - l1) > 40) movedPx++;
    }
    check(
      dark0 > 80 && lit0 > 80,
      `leaf cutout shadow missing or solid: dark=${dark0} lit=${lit0}`,
    );
    check(movedPx > 10, `leaf shadow did not sway with wind: movedPx=${movedPx}`);

    // Double-sided back-face attenuation check: front face brighter than back face, back face visible.
    const backScene = new THREE.Scene();
    const fill = new THREE.HemisphereLight(0xffffff, 0x808080, 1.2);
    const key = new THREE.DirectionalLight(0xffffff, 2.0);
    key.position.set(0, 0, 5);
    const card = new THREE.Mesh(casterGeo, material);
    backScene.add(fill, key, card);
    timeUniform.value = 0;
    env.windSpeed = 0;
    const frontPx = draw(renderer, backScene, 4, 64);
    card.rotation.y = Math.PI;
    const backPx = draw(renderer, backScene, 4, 64);
    const sumLum = (px) => {
      let s = 0;
      for (let i = 0; i < px.length; i += 4) if (px[i + 3] > 0) s += px[i] + px[i + 1] + px[i + 2];
      return s;
    };
    const frontLum = sumLum(frontPx);
    const backLum = sumLum(backPx);
    check(
      frontLum > 0 && backLum > 0,
      `double-sided leaf culled: front=${frontLum} back=${backLum}`,
    );
    check(backLum < frontLum * 0.9, `back face not attenuated: back=${backLum} front=${frontLum}`);
    return { dark0, movedPx, backRatio: backLum / frontLum };
  } finally {
    env.windSpeed = 0;
    timeUniform.value = 0;
    casterGeo.dispose();
    receiver.geometry.dispose();
    receiver.material.dispose();
    sun.dispose();
  }
}

function verifyCard(renderer, mesh, ground, env) {
  const { material } = mesh;
  if (ground) {
    check(mesh.receiveShadow && !mesh.castShadow, 'ground flora receives without casting');
    check(!mesh.customDepthMaterial, 'ground flora has no depth material');
  } else {
    check(mesh.receiveShadow && mesh.castShadow, 'LOD0 leaf block receives and casts shadows');
    check(material.side === THREE.DoubleSide, 'leaf block material is double-sided');
  }
  check(material.alphaTest === 0.5 && !material.transparent, 'mask cutoff');
  check(material.map.image.width === 512 && material.map.image.height === 512, 'wrong atlas');
  check(
    material.map.generateMipmaps && material.map.minFilter === THREE.NearestMipmapLinearFilter,
    'missing mips',
  );
  const scene = new THREE.Scene();
  const geometry = new THREE.PlaneGeometry(2, 2);
  geometry.setAttribute('uv1', new THREE.Float32BufferAttribute(new Float32Array(8), 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(12).fill(1), 3));
  const card = new THREE.Mesh(geometry, material);
  card.receiveShadow = mesh.receiveShadow;
  card.castShadow = mesh.castShadow;
  scene.add(card);
  try {
    const mips = verifyMips(renderer, scene, material);
    const shadowRatio = verifyShadows(renderer, scene, card, env);
    const fade = ground ? verifyFade(renderer, scene, geometry) : undefined;
    return { mips, shadowRatio, fade };
  } finally {
    geometry.dispose();
  }
}

globalThis.checkFoliage = async (url) => {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptModule.MeshoptDecoder);
  const { scene } = await loader.loadAsync(url);
  const timeUniform = { value: 0 };
  const env = {
    windSpeed: 0,
    sunColor: { value: new THREE.Color(1, 1, 1) },
    alphaToCoverage: false,
  };
  bindChunkFloraMeshes(scene, timeUniform, new Map(), undefined, env);
  const renderer = new THREE.WebGLRenderer({ alpha: true });
  renderer.shadowMap.enabled = true;
  renderer.debug.onShaderError = (gl, program, vert, frag) => {
    throw new Error(
      gl.getProgramInfoLog(program) + gl.getShaderInfoLog(vert) + gl.getShaderInfoLog(frag),
    );
  };
  const result = {};
  try {
    const allMeshes = scene.getObjectsByProperty('isMesh', true);
    const groundMesh = allMeshes.find((o) => o.material.name === 'world_flora_mask');
    const lod0Leaf = allMeshes.find(
      (o) => o.material.name === 'world_leaf_block' && o.userData?.ashfoxCastShadow === true,
    );
    const lod2Leaf = allMeshes.find(
      (o) => o.material.name === 'world_leaf_block' && o.userData?.ashfoxCastShadow === false,
    );
    check(groundMesh, 'missing GLB material world_flora_mask');
    check(lod0Leaf, 'missing shadow-casting LOD0/LOD1 world_leaf_block');
    check(lod2Leaf && !lod2Leaf.castShadow && !lod2Leaf.customDepthMaterial, 'LOD2 leaf excluded');

    result.world_flora_mask = verifyCard(renderer, groundMesh, true, env);
    result.world_leaf_block = verifyCard(renderer, lod0Leaf, false, env);
    result.leafShadow = verifyLeafCutoutShadowAndMotion(renderer, lod0Leaf, timeUniform, env);

    // Repeated chunk unload & reload: disposing replaced chunk textures must release cached depth
    // materials so FLORA_DEPTH_MATS never grows unboundedly, and each reload binds its live map.
    let prevDepth = lod0Leaf.customDepthMaterial;
    let prevMap = lod0Leaf.material.map;
    for (let cycle = 0; cycle < 3; cycle++) {
      prevMap.dispose();
      const reloaded = await loader.loadAsync(url);
      bindChunkFloraMeshes(reloaded.scene, timeUniform, new Map(), undefined, env);
      const reloadedLeaf = reloaded.scene
        .getObjectsByProperty('isMesh', true)
        .find(
          (o) => o.material.name === 'world_leaf_block' && o.userData?.ashfoxCastShadow === true,
        );
      check(
        reloadedLeaf &&
          reloadedLeaf.customDepthMaterial &&
          reloadedLeaf.customDepthMaterial.map === reloadedLeaf.material.map &&
          reloadedLeaf.customDepthMaterial !== prevDepth &&
          prevDepth.map === null,
        `chunk unload/reload cycle ${cycle} releases old depth material and binds live map`,
      );
      prevDepth = reloadedLeaf.customDepthMaterial;
      prevMap = reloadedLeaf.material.map;
    }
    prevMap.dispose();
    check(prevDepth.map === null, 'final unload clears depth material map ref');
    result.reloaded = true;
    return result;
  } finally {
    renderer.dispose();
  }
};
