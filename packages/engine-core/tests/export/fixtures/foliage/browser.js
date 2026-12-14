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

function verifyShadows(renderer, scene, card) {
  const sun = new THREE.DirectionalLight(0xffffff, 3);
  sun.position.set(0, 5, 5);
  sun.castShadow = true;
  const blocker = new THREE.Mesh(
    new THREE.BoxGeometry(2.2, 2.2, 0.2),
    new THREE.MeshBasicMaterial(),
  );
  blocker.position.set(-1, 2.5, 2.5);
  blocker.castShadow = true;
  card.position.x = -1;
  const twin = card.clone();
  twin.position.x = 1;
  scene.add(sun, blocker, twin);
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
    return shade / lit;
  } finally {
    scene.remove(sun, blocker, twin);
    card.position.x = 0;
    sun.dispose();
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

function verifyCard(renderer, mesh, ground) {
  const { material } = mesh;
  check(mesh.receiveShadow && !mesh.castShadow, 'receive without casting');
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
    const shadowRatio = verifyShadows(renderer, scene, card);
    const fade = ground ? verifyFade(renderer, scene, geometry) : undefined;
    return { mips, shadowRatio, fade };
  } finally {
    geometry.dispose();
  }
}

globalThis.checkFoliage = async (url) => {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptModule.MeshoptDecoder);
  const { scene } = await loader.loadAsync(url);
  scene.traverse((mesh) => {
    if (mesh.isMesh) mesh.castShadow = true;
  });
  bindChunkFloraMeshes(scene, { value: 0 }, new Map(), undefined, {
    windSpeed: 0,
    sunColor: { value: new THREE.Color() },
    alphaToCoverage: false,
  });
  const renderer = new THREE.WebGLRenderer({ alpha: true });
  renderer.shadowMap.enabled = true;
  renderer.debug.onShaderError = (gl, program, vert, frag) => {
    throw new Error(
      gl.getProgramInfoLog(program) + gl.getShaderInfoLog(vert) + gl.getShaderInfoLog(frag),
    );
  };
  const result = {};
  try {
    for (const name of ['world_flora_mask', 'world_leaf_block']) {
      const mesh = scene.getObjectsByProperty('isMesh', true).find((o) => o.material.name === name);
      check(mesh, 'missing GLB material ' + name);
      result[name] = verifyCard(renderer, mesh, name === 'world_flora_mask');
    }
    return result;
  } finally {
    renderer.dispose();
  }
};
