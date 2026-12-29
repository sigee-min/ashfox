import {
  SKILL_INSTALL_TARGETS,
  DOCS_TOPICS,
  DOCS_TOPIC_IDS,
  findDocsTopic,
  suggestionText,
} from '@ashfox/internal-contracts';
import { BuildFailure, loadLibraryCatalog } from '@ashfox/asset-build';
import { describeVirtualModule } from '@ashfox/engine-core';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { parseCliArgs } from '../commands/args';
import { writeTree } from './write';
import { emitCliResult } from '../diagnostics';
import { renderSchema } from './schema';

declare const ASHFOX_DOCS: string;
declare const ASHFOX_VERSION: string;
interface Catalogue {
  docs: Record<string, string>;
  skill: { path: string; clients?: string[]; content: string }[];
}
const catalogue = (): Catalogue =>
  JSON.parse(inflateRawSync(Buffer.from(ASHFOX_DOCS, 'base64')).toString());

const DOCS_OPTIONS = {
  '--json': 'b',
  '--replace': 'b',
  '--scope': 's',
  '--client': 's',
  '--out': 's',
} as const;

export const runSkillsCommand = (args: readonly string[]) => {
  const { flags, values, positionals } = parseCliArgs(args, {
    options: DOCS_OPTIONS,
    nodeStyle: true,
  });
  const json = flags.has('--json');
  const replace = flags.has('--replace');
  const { '--client': client, '--scope': scope, '--out': out } = values;
  const { skill } = catalogue();
  const version = ASHFOX_VERSION;
  const [action, name] = positionals;
  const readOnly = out === undefined && client === undefined && scope === undefined && !replace;
  const selected = (id: string) =>
    skill.filter((file) => !file.clients || file.clients.includes(id));
  if (readOnly && !positionals.length) {
    const clients = SKILL_INSTALL_TARGETS.map((target) => ({
      ...target,
      files: selected(target.client).map((file) => file.path),
    }));
    emitCliResult(
      'skills',
      { name: 'ashfox', version, clients },
      json,
      [
        'ashfox ' + version,
        ...clients.map((t) => `${t.client}  ${t.project}  ${t.user}  ${t.files.join(', ')}`),
        'Run ashfox skills show ashfox or ashfox skills install ashfox --client <id> --scope project|user',
        '',
      ].join('\n'),
    );
    return;
  }
  if (readOnly && action === 'show' && name === 'ashfox' && positionals.length === 2) {
    const markdown = skill.find((file) => file.path === 'SKILL.md')!.content;
    emitCliResult('skills', { name: 'ashfox', version, markdown }, json, markdown);
    return;
  }
  const target = SKILL_INSTALL_TARGETS.find((t) => t.client === client);
  if (
    out !== undefined ||
    positionals.length !== 2 ||
    action !== 'install' ||
    name !== 'ashfox' ||
    !target ||
    (scope !== 'project' && scope !== 'user')
  )
    throw new BuildFailure(
      'cli.arguments',
      'See ashfox skills --help for supported commands and ashfox skills for clients.',
      2,
    );
  const base = scope === 'user' ? homedir() : process.cwd();
  const relative = scope === 'user' ? target.user.slice(2) : target.project;
  const directory = scope === 'user' ? join(base, relative) : relative;
  const files = Object.fromEntries(
    selected(target.client).map((file) => [file.path, file.content]),
  );
  const changed = writeTree(relative, files, {
    base,
    version,
    replace: replace ?? false,
  });
  emitCliResult(
    'skills',
    { version, client, scope, directory, files: Object.keys(files), changed },
    json,
    `${changed ? 'Installed' : 'Already installed'} ashfox ${version} in ${directory}\n`,
  );
};

const motionExpressions = () =>
  [...loadLibraryCatalog()].flatMap(([specifier, source]) => {
    if (!specifier.startsWith('std/model/')) return [];
    return describeVirtualModule(specifier, source)
      .exports.filter(({ expressions }) => expressions?.length)
      .map(({ name, target, expressions }) => ({ specifier, name, target, expressions }));
  });

export const runDocsCommand = (args: readonly string[]): void => {
  if (args[1] === 'schema') {
    process.stdout.write(renderSchema(args.slice(2)));
    return;
  }
  const { flags, values, positionals } = parseCliArgs(args, {
    options: DOCS_OPTIONS,
    nodeStyle: true,
  });
  const json = flags.has('--json');
  const replace = flags.has('--replace');
  const { '--out': out, '--scope': scope, '--client': client } = values;
  const topic = positionals[0];
  if (
    positionals.length > 1 ||
    scope !== undefined ||
    client !== undefined ||
    replace ||
    (out !== undefined && topic !== 'export')
  )
    throw new BuildFailure('cli.arguments', 'See ashfox docs --help', 2);
  if (topic === 'export') {
    if (!out)
      throw new BuildFailure('cli.arguments', 'Usage: ashfox docs export --out <directory>', 2);
    const { docs } = catalogue();
    writeTree(out, docs);
    emitCliResult(
      'docs',
      { directory: out, version: ASHFOX_VERSION, files: Object.keys(docs) },
      json,
      'Exported documentation to ' + out + '\n',
    );
    return;
  }
  if (!topic) {
    const width = Math.max(...DOCS_TOPICS.map((t) => t.topic.length), 10);
    emitCliResult(
      'docs',
      { topics: DOCS_TOPICS },
      json,
      [
        'Ashfox Documentation Topics:',
        '',
        ...DOCS_TOPICS.map((t) => `  ${t.topic.padEnd(width + 2)}${t.description}`),
        '',
        'Run: ashfox docs <topic> [--json]',
        'Export: ashfox docs export --out <directory>',
        'Grammar: ashfox docs schema --card <kind> or ashfox docs schema [name] --json',
        '',
      ].join('\n'),
    );
    return;
  }
  const entry = findDocsTopic(topic);
  if (!entry) {
    throw new BuildFailure(
      'docs.unknown-topic',
      `Unknown docs topic "${topic}".${suggestionText(topic, DOCS_TOPIC_IDS)}`,
      2,
      undefined,
      "Hint: run 'ashfox docs'",
    );
  }
  const content = catalogue().docs[entry.source];
  if (typeof content !== 'string') {
    throw new BuildFailure(
      'docs.unavailable',
      `Bundled documentation is unavailable for "${entry.topic}".`,
      3,
    );
  }
  emitCliResult(
    'docs',
    {
      topic: entry.topic,
      title: entry.title,
      description: entry.description,
      source: entry.source,
      markdown: content,
      ...(json && topic === 'animation' && { motions: motionExpressions() }),
    },
    json,
    content.endsWith('\n') ? content : `${content}\n`,
  );
};
