import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import { BuildFailure } from '@ashfox/asset-build';
import {
  assets,
  assetUrl,
  cli,
  isStrictSemVer,
  repository,
  repositoryUrl,
  starter,
} from './contract';

const base = 'https://api.github.com/repos/' + repository + '/releases';
export function validTag(tag: string) {
  return (
    typeof tag === 'string' &&
    tag.startsWith('v') &&
    isStrictSemVer(tag.slice(1)) &&
    !tag.includes('+')
  );
}
interface Asset {
  id: number;
  name: string;
  state: string;
  size: number;
  url: string;
  browser_download_url: string;
  digest?: string | null;
}
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
function identify(
  data: {
    id: number;
    url: string;
    html_url: string;
    draft: boolean;
    immutable: boolean;
    published_at: string;
    tag_name: string;
    prerelease: boolean;
    assets: Asset[];
  },
  tag?: string,
) {
  const actual = data.tag_name;
  if (
    !validTag(actual) ||
    (tag !== undefined && actual !== tag) ||
    data.draft !== false ||
    data.immutable !== true ||
    typeof data.published_at !== 'string' ||
    !Number.isFinite(Date.parse(data.published_at)) ||
    !positive(data.id) ||
    data.url !== base + '/' + data.id ||
    data.html_url !== repositoryUrl + '/releases/tag/' + actual ||
    data.prerelease !== actual.includes('-') ||
    (!tag && data.prerelease) ||
    !Array.isArray(data.assets)
  )
    throw Error('Invalid or mutable GitHub release');
  const byName = new Map<string, Asset>();
  for (const name of assets) {
    const found = data.assets.filter((a) => a.name === name);
    const asset = found[0];
    if (
      found.length !== 1 ||
      asset.state !== 'uploaded' ||
      !positive(asset.id) ||
      !positive(asset.size) ||
      asset.url !== base + '/assets/' + asset.id ||
      data.assets.filter((a) => a.id === asset.id).length !== 1 ||
      asset.browser_download_url !== assetUrl(actual, name) ||
      (asset.digest != null &&
        (typeof asset.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)))
    )
      throw Error('Invalid asset ' + name);
    byName.set(name, asset);
  }
  return { version: actual.slice(1), byName };
}

function redirect(url: URL) {
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    !['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(
      url.hostname,
    )
  )
    throw Error('Rejected GitHub redirect');
  return url;
}

async function readBody(
  response: IncomingMessage,
  limit: number,
  asset?: Asset,
  consume?: (chunk: Buffer) => void,
) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > Math.min(limit, asset?.size ?? limit)) throw Error('Download too large');
    consume?.(chunk);
    chunks.push(chunk);
  }
  const declared = response.headers['content-length'];
  if (
    !response.complete ||
    (asset && size !== asset.size) ||
    (declared !== undefined && String(size) !== declared)
  )
    throw Error('Incomplete GitHub response');
  return Buffer.concat(chunks, size);
}

export class ReleaseResolver {
  private request: typeof https.get;
  private signal: AbortSignal;
  constructor(signal: AbortSignal, request = https.get) {
    this.request = request;
    this.signal = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
  }
  private async read(url: URL, limit: number, asset?: Asset, consume?: (chunk: Buffer) => void) {
    try {
      if (asset && asset.size > limit) throw Error('Asset exceeds download limit');
      for (let hop = 0; hop <= 3; hop++) {
        const response = await new Promise<IncomingMessage>((resolve, reject) => {
          this.request(
            url,
            {
              signal: this.signal,
              agent: false,
              rejectUnauthorized: true,
              headers: {
                'User-Agent': 'ashfox-cli',
                Accept: asset ? 'application/octet-stream' : 'application/vnd.github+json',
              },
            },
            resolve,
          ).on('error', reject);
        });
        try {
          const status = response.statusCode!;
          if (asset && [301, 302, 303, 307, 308].includes(status) && response.headers.location) {
            url = redirect(new URL(response.headers.location));
            continue;
          }
          if (status !== 200 || response.headers['content-encoding'])
            throw Error('GitHub response ' + status);
          return await readBody(response, limit, asset, consume);
        } finally {
          response.destroy();
        }
      }
      throw Error('Too many redirects');
    } catch (error) {
      if (this.signal.aborted && this.signal.reason?.name !== 'TimeoutError')
        this.signal.throwIfAborted();
      throw new BuildFailure(
        'upgrade.transport',
        error instanceof Error ? error.message : 'Download failed',
        1,
      );
    }
  }
  async resolve(tag?: string) {
    const bytes = await this.read(new URL(base + '/' + (tag ? 'tags/' + tag : 'latest')), 2 ** 20);
    try {
      const { version, byName } = identify(JSON.parse(bytes.toString()), tag);
      return {
        version,
        starterDigest: byName.get(starter)!.digest,
        download: async (name: string, consume: (chunk: Buffer) => void) => {
          const asset = byName.get(name)!;
          const bytes = await this.read(
            new URL(asset.browser_download_url),
            name === cli ? 64 * 2 ** 20 : 4096,
            asset,
            consume,
          );
          return { bytes, digest: asset.digest };
        },
      };
    } catch {
      throw new BuildFailure(
        'upgrade.verification',
        'Expected a published immutable release with matching tag and assets.',
        1,
      );
    }
  }
}
