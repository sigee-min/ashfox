import { readEmbeddedSource } from '../../src/sdk/library';
import { loadVoxelModule } from '../../../asset-build/src/bundle/sdk';
import fs from 'node:fs';
import path from 'node:path';
import { build, type Plugin } from 'esbuild';
import { ChromeRenderer } from '../../../../apps/cli/src/observe/chrome';
import {
  emitShaderCore,
  type ShaderCoreModule,
} from '../../../../packages/library/sdk/shader-core/emit';

const { sdkShaders } = require('../../../../scripts/shared/sdkLibrary') as {
  readonly sdkShaders: Plugin;
};
const REPO_ROOT = path.resolve(__dirname, '../../../..');

export const voxelModuleUrl = () =>
  'data:application/wasm;base64,' + Buffer.from(loadVoxelModule()).toString('base64');

export const gf = (n: number): string => {
  if (!Number.isFinite(n)) throw new RangeError(`Non-finite GLSL literal: ${n}`);
  const s = String(n);
  return s.includes('.') || s.includes('e') || s.includes('E') ? s : `${s}.0`;
};
export const gv = (v: readonly number[]): string => `vec${v.length}(${v.map(gf).join(', ')})`;
export const probeSwitch = (exprs: readonly string[]): string =>
  exprs
    .map((expr, i) => `${i === 0 ? '' : 'else '}if (id == ${i}) { _ashfoxOut = ${expr}; }`)
    .join('\n');

export const emitGlslCore = (...modules: readonly ShaderCoreModule[]): string =>
  modules
    .map((m) =>
      emitShaderCore(
        m,
        fs.readFileSync(
          path.join(REPO_ROOT, 'packages/library/sdk/shader-core', `${m}.core.glsl`),
          'utf8',
        ),
        'glsl',
      ),
    )
    .join('\n');

interface BrowserGlobal {
  __ashfoxCloseBrowser?: () => Promise<void>;
}

let sharedBrowser: ChromeRenderer | undefined;

export function getSharedChrome(): ChromeRenderer {
  if (!sharedBrowser) {
    sharedBrowser = new ChromeRenderer({ observerBundle: null });
    (globalThis as BrowserGlobal).__ashfoxCloseBrowser = closeSharedChrome;
  }
  return sharedBrowser;
}

export async function closeSharedChrome(): Promise<void> {
  const browser = sharedBrowser;
  sharedBrowser = undefined;
  if (browser) await browser.close();
}

/** Shared tiny assertions & WebGL2 helpers for browser-module test scripts. */
export const THREE_TEST_PRELUDE = `
const eq = (a: unknown, b: unknown, m: string) => { if (a !== b) throw new Error(m + ': ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b)); };
const ok = (c: unknown, m: string) => { if (!c) throw new Error(m); };
const b64Blob = (b64: string, type = 'model/gltf-binary') => {
  const bin = atob(b64), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return URL.createObjectURL(new Blob([out], { type }));
};
const failOnShaderError = (renderer: any) => {
  renderer.debug.checkShaderErrors = true;
  renderer.debug.onShaderError = (gl: any, p: any, v: any, f: any) => {
    throw new Error((gl.getProgramInfoLog(p) || '') + '\\n' + (gl.getShaderInfoLog(v) || '') + '\\n' + (gl.getShaderInfoLog(f) || ''));
  };
};
`;

// Inline the sibling module only in virtual test hosts with no SDK directory.
export const resolveSimulationModule = (source: string) =>
  source.replaceAll(
    './ashfox-simulation.mjs',
    () =>
      'data:text/javascript;base64,' +
      Buffer.from(readEmbeddedSource('ashfox-simulation.mjs')).toString('base64'),
  );

/** Bundles a browser module (with real `three`, SDK modules and shaders) that exports `run`. */
export const bundleBrowserModule = async (
  source: string,
  resolveDir = REPO_ROOT,
  define?: Record<string, string>,
): Promise<string> => {
  const bundle = await build({
    stdin: {
      contents: resolveSimulationModule(`${source}\nglobalThis.__ashfoxRun = run;`),
      loader: 'ts',
      resolveDir,
    },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    plugins: [sdkShaders],
    ...(define ? { define } : {}),
  });
  return bundle.outputFiles[0]!.text;
};

/**
 * Runs the exported `run(payload)` of a browser module inside an isolated tab of the shared
 * headless Chrome, with WebGL2 and `OfflineAudioContext`.
 * Fails loudly when Chrome or WebGL2 is unavailable (never skips).
 */
export async function runBrowserModule<TResult, TPayload = unknown>(
  source: string,
  payload?: TPayload,
  resolveDir = REPO_ROOT,
  define?: Record<string, string>,
): Promise<TResult> {
  const bundle = await bundleBrowserModule(source, resolveDir, define);
  const arg = payload === undefined ? 'undefined' : JSON.stringify(payload);
  return getSharedChrome().runPage<TResult>([bundle], `globalThis.__ashfoxRun(${arg})`);
}

export interface Webgl2ProbeProgram {
  readonly label: string;
  readonly glsl: string;
  readonly main: string;
  readonly count: number;
}

const WEBGL2_PROBE_RUNNER = `
(() => {
  const VERT = '#version 300 es\\nvoid main(){vec2 p=vec2((gl_VertexID&1)<<2,(gl_VertexID&2)<<1)-1.0;gl_Position=vec4(p,0.0,1.0);}';
  function compile(gl, type, source, label) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, source);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh) || 'shader compile failed';
      gl.deleteShader(sh);
      throw new Error(label + ' compile error: ' + log);
    }
    return sh;
  }
  globalThis.__ashfoxRunProbes = (programs) => {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: false });
    if (!gl) throw new Error('WebGL2 context unavailable in headless Chrome');
    if (!gl.getExtension('EXT_color_buffer_float')) {
      throw new Error('EXT_color_buffer_float unavailable in headless Chrome WebGL2');
    }
    const vs = compile(gl, gl.VERTEX_SHADER, VERT, 'fullscreen-vert');
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const fbo = gl.createFramebuffer();
    const out = [];
    try {
      for (const spec of programs) {
        const fragSrc = '#version 300 es\\nprecision highp float;\\nprecision highp int;\\nout vec4 _ashfoxOut;\\n'
          + spec.glsl + '\\nvoid main() { int id = int(gl_FragCoord.x); _ashfoxOut = vec4(0.0);\\n'
          + spec.main + '\\n}';
        const fs = compile(gl, gl.FRAGMENT_SHADER, fragSrc, spec.label);
        const prog = gl.createProgram();
        gl.attachShader(prog, vs);
        gl.attachShader(prog, fs);
        gl.linkProgram(prog);
        gl.deleteShader(fs);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
          const log = gl.getProgramInfoLog(prog) || 'program link failed';
          gl.deleteProgram(prog);
          throw new Error(spec.label + ' link error: ' + log);
        }
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, spec.count, 1);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        if (status !== gl.FRAMEBUFFER_COMPLETE) {
          throw new Error(spec.label + ' incomplete RGBA32F FBO: ' + status);
        }
        gl.viewport(0, 0, spec.count, 1);
        gl.useProgram(prog);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        const pixels = new Float32Array(spec.count * 4);
        gl.readPixels(0, 0, spec.count, 1, gl.RGBA, gl.FLOAT, pixels);
        const err = gl.getError();
        gl.deleteTexture(tex);
        gl.deleteProgram(prog);
        if (err !== gl.NO_ERROR) throw new Error(spec.label + ' WebGL2 error: ' + err);
        const rows = [];
        for (let i = 0; i < spec.count; i++) {
          rows.push([pixels[i * 4], pixels[i * 4 + 1], pixels[i * 4 + 2], pixels[i * 4 + 3]]);
        }
        out.push(rows);
      }
      return out;
    } finally {
      gl.deleteFramebuffer(fbo);
      gl.deleteVertexArray(vao);
      gl.deleteShader(vs);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  };
})();
`;

/**
 * Compiles and executes one or more real GLSL ES 300 shader programs in headless Chrome WebGL2
 * into RGBA32F framebuffers and reads back exact float32 pixel vectors.
 */
export async function runWebgl2Probes(
  programs: readonly Webgl2ProbeProgram[],
): Promise<readonly (readonly (readonly [number, number, number, number])[])[]> {
  return getSharedChrome().runPage(
    [WEBGL2_PROBE_RUNNER],
    `globalThis.__ashfoxRunProbes(${JSON.stringify(programs)})`,
  );
}
