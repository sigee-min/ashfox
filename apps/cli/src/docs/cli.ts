import {
  SKILL_INSTALL_TARGETS,
  DOCS_TOPICS,
  DOCS_TOPIC_IDS,
  findDocsTopic,
  suggestionText,
} from '@ashfox/internal-contracts';
import { BuildFailure } from '@ashfox/asset-build';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { inflateRawSync } from 'node:zlib';
import { writeTree } from './write';
import { emit, formatCliResult } from '../onboarding/cli';
import { renderSchema } from './schema';

declare const ASHFOX_DOCS: string;
declare const ASHFOX_VERSION: string;
interface Catalogue {
  docs: Record<string, string>;
  skill: { path: string; clients?: string[]; content: string }[];
}
const catalogue = (): Catalogue =>
  JSON.parse(inflateRawSync(Buffer.from(ASHFOX_DOCS, 'base64')).toString());

const parse = (args: readonly string[]) => {
  try {
    const value = { type: 'string' } as const;
    const parsed = parseArgs({
      args: args.slice(1),
      allowPositionals: true,
      tokens: true,
      options: {
        json: { type: 'boolean' },
        replace: { type: 'boolean' },
        scope: value,
        client: value,
        out: value,
      },
    });
    const names = new Set<string>();
    for (const token of parsed.tokens) {
      if (token.kind !== 'option') continue;
      if (names.has(token.name)) throw new Error('Duplicate --' + token.name);
      names.add(token.name);
    }
    return parsed;
  } catch (error) {
    throw new BuildFailure(
      'cli.arguments',
      error instanceof Error ? error.message : String(error),
      2,
    );
  }
};

export const runSkillsCommand = (args: readonly string[]) => {
  const {
    values: { json = false, client, scope, replace, out },
    positionals,
  } = parse(args);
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
    emit(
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
    emit('skills', { name: 'ashfox', version, markdown }, json, markdown);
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
  const changed = writeTree(relative, files, { base, version, replace: replace ?? false });
  emit(
    'skills',
    { version, client, scope, directory, files: Object.keys(files), changed },
    json,
    `${changed ? 'Installed' : 'Already installed'} ashfox ${version} in ${directory}\n`,
  );
};

export const runDocsCommand = (args: readonly string[]): void => {
  if (args[1] === 'schema') {
    process.stdout.write(renderSchema(args.slice(2)));
    return;
  }
  const {
    values: { json = false, out, scope, client, replace },
    positionals,
  } = parse(args);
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
    emit(
      'docs',
      { directory: out, version: ASHFOX_VERSION, files: Object.keys(docs) },
      json,
      'Exported documentation to ' + out + '\n',
    );
    return;
  }
  if (!topic) {
    if (json) {
      process.stdout.write(formatCliResult('docs', true, { topics: DOCS_TOPICS }));
      return;
    }
    const width = Math.max(...DOCS_TOPICS.map((t) => t.topic.length), 10);
    process.stdout.write(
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
  if (json) {
    process.stdout.write(
      formatCliResult('docs', true, {
        topic: entry.topic,
        title: entry.title,
        description: entry.description,
        source: entry.source,
        markdown: content,
      }),
    );
    return;
  }
  process.stdout.write(content.endsWith('\n') ? content : `${content}\n`);
};
