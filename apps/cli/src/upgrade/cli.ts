import { BuildFailure } from '@ashfox/asset-build';
import { compare } from './contract';
import { ReleaseResolver, validTag } from './ReleaseResolver';
import { verifyPackage } from './ChecksumVerifier';
import { AtomicInstaller } from './AtomicInstaller';

declare const ASHFOX_VERSION: string;
function options(args: readonly string[]) {
  const bootstrap = args[0] === 'install-direct';
  if (!bootstrap && (args.length === 1 || (args.length === 2 && args[1] === '--check')))
    return { bootstrap, check: args.length === 2 };
  if (args.length === 3 && args[1] === '--version' && validTag(args[2]))
    return { bootstrap, tag: args[2] };
  throw new BuildFailure(
    'cli.arguments',
    'See ashfox ' + args[0] + ' --help. Use an exact tag such as v2.1.0.',
    2,
  );
}

export async function runUpgrade({
  args,
  executable,
  signal,
}: {
  args: readonly string[];
  executable: string;
  signal: AbortSignal;
}) {
  const { bootstrap, check, tag } = options(args);
  const installed = ASHFOX_VERSION;
  const installer = check ? undefined : new AtomicInstaller();
  const owner = () => installer!.ownership(executable, installed, bootstrap, tag);
  if (installer) owner();
  const release = await new ReleaseResolver(signal).resolve(tag);
  const { version } = release;
  const order = compare(installed, version);
  if (!installer || (!bootstrap && (installed === version || (!tag && order >= 0)))) {
    const label = tag ? 'selected' : 'latest stable';
    const status = order === 0 ? 'equal' : order > 0 ? 'ahead' : 'behind';
    process.stdout.write(`Installed ${installed} · ${label} ${version} · ${status}\n`);
    return;
  }
  const bytes = await verifyPackage(release);
  try {
    const { file, clients } = await installer.install(bytes, version, signal, owner);
    process.stdout.write(
      `Activated Ashfox ${version} at ${file}\nEmbedded ashfox skill ${version} · clients ${clients}\n` +
        'ashfox skills install ashfox --client <id> --scope project|user --replace\n',
    );
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof BuildFailure) throw error;
    throw new BuildFailure(
      'upgrade.installation',
      error instanceof Error ? error.message : 'Direct installation failed',
      1,
    );
  }
}
