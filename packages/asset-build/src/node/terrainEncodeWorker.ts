import * as fs from 'node:fs';
import { findPackageJSON } from 'node:module';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as zlib from 'node:zlib';
import { layerMips, type RegionalImage } from '@ashfox/engine-core/exports/regional';
import { ktx2Blocks, writeKtx2Layer } from '../bundle/delivery/terrainArrays';
import {
  WORLD_TERRAIN_ARRAYS_ENCODER_ID,
  WORLD_TERRAIN_ARRAY_PROFILE,
} from '../../../library/sdk/spec/worldDelivery';

declare const ASHFOX_LOAD_KTX2_ENCODER:
  | (() => {
      readonly encoderId: string;
      readonly jsText: string;
      readonly wasmBinary: Uint8Array;
      readonly notice: string;
    })
  | undefined;

export interface TerrainEncodeRequest {
  readonly kind: 'encode-layer';
  readonly image: RegionalImage;
}

export interface TerrainEncodeResponse {
  readonly kind: 'encode-layer';
  readonly bytes: Uint8Array;
}

interface BasisEncoderInstance {
  setDebug(v: boolean): void;
  setStatusOutput(v: boolean): void;
  setCreateKTX2File(v: boolean): void;
  setTexType(v: number): void;
  setMipGen(v: boolean): void;
  setMipWrapping(v: boolean): void;
  setMipSRGB(v: boolean): void;
  setKTX2AndBasisSRGBTransferFunc(v: boolean): void;
  setPerceptual(v: boolean): void;
  setForceAlpha(v: boolean): void;
  setCheckForAlpha(v: boolean): void;
  setUASTC(v: boolean): void;
  setPackUASTCFlags(v: number): void;
  setKTX2UASTCSupercompression(v: boolean): void;
  setRDOUASTC(v: boolean): void;
  setRDOUASTCQualityScalar(v: number): void;
  setSliceSourceImage(i: number, data: Uint8Array, w: number, h: number, flags: number): boolean;
  encode(out: Uint8Array): number;
  delete(): void;
}

interface BasisModule {
  readonly BasisEncoder: new () => BasisEncoderInstance;
  readonly initializeBasis?: () => void;
}

const failTerrainEncode = (code: string, message: string, exitCode = 3): Error =>
  Object.assign(new Error(message), { code, exitCode });

let basisModulePromise: Promise<BasisModule> | undefined;
let encodeScratch = new Uint8Array(0);

// Avoid TypeScript/CJS lowering `import(url)` into `require(url)` for file:// and data: URLs.
const importEsmUrl = new Function('u', 'return import(u)') as (u: string) => Promise<{
  readonly default: (opts: { readonly wasmBinary: Uint8Array }) => Promise<BasisModule>;
}>;

const encoderAssets = () => {
  if (typeof ASHFOX_LOAD_KTX2_ENCODER === 'function') {
    const { encoderId, jsText, wasmBinary } = ASHFOX_LOAD_KTX2_ENCODER();
    if (encoderId !== WORLD_TERRAIN_ARRAYS_ENCODER_ID)
      throw failTerrainEncode(
        'export.terrain-arrays',
        `Expected ${WORLD_TERRAIN_ARRAYS_ENCODER_ID}, bundled ${encoderId}`,
      );
    const patched = jsText.replaceAll(
      'import.meta.url',
      JSON.stringify('file:///ashfox/basis_encoder.js'),
    );
    return {
      url: `data:text/javascript;base64,${Buffer.from(patched).toString('base64')}`,
      wasmBinary,
    };
  }
  const pkgPath =
    findPackageJSON('ktx2-encoder', pathToFileURL(__filename)) ??
    findPackageJSON('ktx2-encoder', pathToFileURL(path.join(process.cwd(), 'package.json')));
  if (!pkgPath) {
    throw failTerrainEncode(
      'export.terrain-arrays',
      `Unable to resolve required encoder ${WORLD_TERRAIN_ARRAYS_ENCODER_ID}`,
    );
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
    name?: string;
    version?: string;
  };
  if (`${pkg.name}@${pkg.version}` !== WORLD_TERRAIN_ARRAYS_ENCODER_ID) {
    throw failTerrainEncode(
      'export.terrain-arrays',
      `Expected ${WORLD_TERRAIN_ARRAYS_ENCODER_ID}, resolved ${String(pkg.name)}@${String(pkg.version)}`,
    );
  }
  const basisDir = path.join(path.dirname(pkgPath), 'dist', 'basis');

  return {
    url: pathToFileURL(path.join(basisDir, 'basis_encoder.js')).href,
    wasmBinary: fs.readFileSync(path.join(basisDir, 'basis_encoder.wasm')),
  };
};

const loadBasisModule = async () => {
  const { url, wasmBinary } = encoderAssets();
  const mod = await importEsmUrl(url);
  const inst = await mod.default({ wasmBinary });
  inst.initializeBasis?.();
  return inst;
};

const encodeLevel = (
  inst: BasisModule,
  srgb: boolean,
  { width, height, data }: ReturnType<typeof layerMips>[number],
): Uint8Array => {
  const { uastcLevel, rdoScalar } = WORLD_TERRAIN_ARRAY_PROFILE;
  const enc = new inst.BasisEncoder();
  try {
    enc.setDebug(false);
    enc.setStatusOutput(false);
    enc.setCreateKTX2File(true);
    enc.setTexType(1);
    enc.setMipGen(false);
    enc.setMipWrapping(true);
    enc.setMipSRGB(srgb);
    enc.setKTX2AndBasisSRGBTransferFunc(srgb);
    enc.setPerceptual(srgb);
    enc.setForceAlpha(true);
    enc.setCheckForAlpha(false);
    enc.setUASTC(true);
    enc.setPackUASTCFlags(uastcLevel);
    enc.setKTX2UASTCSupercompression(false);
    enc.setRDOUASTC(rdoScalar > 0);
    if (rdoScalar > 0) enc.setRDOUASTCQualityScalar(rdoScalar);
    if (!enc.setSliceSourceImage(0, data, width, height, 0)) {
      throw new Error('BasisEncoder setSliceSourceImage failed for slice 0');
    }
    let cap = Math.ceil(width * height * 4 * 1.5) + 1048576;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (encodeScratch.byteLength < cap) encodeScratch = new Uint8Array(cap);
      const len = enc.encode(encodeScratch);
      if (len > 0) return encodeScratch.slice(0, len);
      cap *= 2;
    }
    throw new Error('BasisEncoder encode failed');
  } finally {
    enc.delete();
  }
};

export const encodeTerrainLayer = async (
  msg: TerrainEncodeRequest,
): Promise<TerrainEncodeResponse> => {
  const inst = await (basisModulePromise ??= loadBasisModule());
  const levels = layerMips(msg.image, 0).map((level) => {
    const template = encodeLevel(inst, msg.image.slot === 'base', level);
    const raw = ktx2Blocks(template);
    // Each mip owns an independent Zstd frame, with no worker history.
    const data = zlib.zstdCompressSync(raw, {
      params: {
        [zlib.constants.ZSTD_c_compressionLevel]: WORLD_TERRAIN_ARRAY_PROFILE.zstdLevel,
      },
    });
    return { template, data, uncompressedLen: raw.length };
  });
  return { kind: msg.kind, bytes: writeKtx2Layer(levels[0]!.template, levels) };
};
