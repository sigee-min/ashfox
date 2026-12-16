const fs = require('fs'),
  path = require('path'),
  http = require('http'),
  puppeteer = require('puppeteer-core'),
  sharp = require('sharp'),
  d = __dirname;
const out = d + '/evidence';
fs.mkdirSync(out, { recursive: true });
const base = process.cwd() + '/docs/showcase/dist/coastal_gallery/bundles/',
  hash = (f) => JSON.parse(fs.readFileSync(d + '/' + f)).result.bundleHash;
const roots = {
  parent: d + '/base/docs/showcase/dist/coastal_gallery/bundles/' + hash('parent-build'),
  candidate: base + hash('build2'),
  parentControl: d + '/control/dist/control/bundles/' + hash('ctl'),
  candidateControl: d + '/control/dist/control/bundles/' + hash('ctl2'),
};
const server = http.createServer((req, res) => {
  let [, name, ...parts] = req.url.split('/');
  if (!roots[name] || parts.includes('..')) return res.end('');
  res.end(fs.readFileSync(path.join(roots[name], 'game-assets', ...parts)));
});
server.listen(0, '127.0.0.1', async () => {
  const browser = await puppeteer.launch({
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'],
  });
  try {
    for (const group of ['parent', 'candidate']) {
      const page = await browser.newPage();
      await page.setViewport({ width: 1408, height: 768, deviceScaleFactor: 1 });
      await page.goto('http://127.0.0.1:' + server.address().port);
      let code = require(process.cwd() + '/node_modules/esbuild').buildSync({
        stdin: {
          contents:
            "import * as THREE from 'three';import './packages/library/sdk/three/adapters/v185/adapter'; import {createSpriteHandlers} from './packages/library/sdk/three/core/sprite';Object.assign(window,{THREE,createSpriteHandlers})",
          resolveDir: group === 'parent' ? d + '/base' : process.cwd(),
        },
        bundle: true,
        loader: { '.glsl': 'text' },
        write: false,
      }).outputFiles[0].text;
      await page.addScriptTag({ content: code });
      const result = await page.evaluate(async (g) => {
        const r = new THREE.WebGLRenderer({ preserveDrawingBuffer: true });
        r.setSize(1408, 768);
        document.body.append(r.domElement);
        const gl = r.getContext(),
          ext = gl.getExtension('WEBGL_debug_renderer_info');
        const cam = new THREE.OrthographicCamera(-704, 704, 384, -384, 0.1, 100);
        cam.position.z = 10;
        const scene = new THREE.Scene(),
          names = [],
          meshes = [],
          frames = [];
        for (const folder of [g, g + 'Control']) {
          const manifestUrl = new URL('/' + folder + '/assets.json', location.href).href,
            manifest = await fetch(manifestUrl).then((r) => r.json());
          const loader = createSpriteHandlers({ manifestUrl }, async () => manifest, fetch);
          const assets = manifest.assets
            .filter((a) => a.kind === 'sprite')
            .sort(
              (a, b) =>
                ['sprites.enamel_meter', 'sprites.shell_badge', 'sprites.moss_brick'].indexOf(
                  b.id,
                ) -
                ['sprites.enamel_meter', 'sprites.shell_badge', 'sprites.moss_brick'].indexOf(a.id),
            );
          for (let a of assets) {
            let { texture, width } = await loader.loadSprite(a.id);
            names.push([a.id, width, a.filter]);
            meshes.push(
              new THREE.Mesh(
                new THREE.PlaneGeometry(1, 1),
                new THREE.MeshBasicMaterial({ map: texture, transparent: true }),
              ),
            );
          }
        }
        for (const bg of ['light', 'dark'])
          for (const view of ['full', 'native', 'gallery']) {
            scene.clear();
            scene.background = new THREE.Color(bg === 'light' ? 0xf2f3f5 : 0x171c24);
            const ids = view === 'gallery' ? meshes.map((_, i) => i) : [2, 1, 0, 10];
            for (let [j, i] of ids.entries()) {
              let m = meshes[i],
                s = view === 'gallery' ? 192 : view === 'native' ? names[i][1] : 320;
              m.position.set(
                view === 'gallery' ? ((j % 6) - 2.5) * 228 : (j - 1.5) * 352,
                view === 'gallery' ? 224 - 224 * Math.floor(j / 6) : 0,
                0,
              );
              m.scale.set(s, s, 1);
              scene.add(m);
              if (view === 'gallery') {
                const small = m.clone();
                small.scale.set(names[i][1], names[i][1], 1);
                small.position.set(((j % 6) - 2.5) * 228, -186 - Math.floor(j / 6) * 132, 0);
                scene.add(small);
              }
            }
            const samples = [],
              pixel = new Uint8Array(4);
            for (let i = 0; i < 25; i++) {
              const start = performance.now();
              r.render(scene, cam);
              gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
              if (i >= 5) samples.push(performance.now() - start);
            }
            frames.push({
              bg,
              view,
              calls: r.info.render.calls,
              ms: samples,
              png: r.domElement.toDataURL(),
            });
          }
        return {
          renderer: gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),
          version: gl.getParameter(gl.VERSION),
          names,
          frames,
        };
      }, group);
      for (let f of result.frames) {
        let img = sharp(Buffer.from(f.png.split(',')[1], 'base64'));
        delete f.png;
        if (f.view === 'native') img = img.extract({ left: 0, top: 320, width: 1408, height: 128 });
        await img.png().toFile(out + '/' + group + '-' + f.bg + '-' + f.view + '.png');
      }
      fs.writeFileSync(out + '/' + group + '.json', JSON.stringify(result, null, 2));
      console.log(group, result.names, result.renderer);
      await page.close();
    }
  } finally {
    await browser.close();
    server.close();
  }
});
