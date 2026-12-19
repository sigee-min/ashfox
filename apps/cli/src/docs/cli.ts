import {
  DOCS_TOPICS,
  DOCS_TOPIC_IDS,
  findDocsTopic,
  suggestionText,
} from '@ashfox/internal-contracts';
import { BuildFailure } from '@ashfox/asset-build';
import { formatCliResult } from '../onboarding/cli';
import { renderSchema } from './schema';

declare const ASHFOX_DOCS: Readonly<Record<string, string>> | undefined;

export const runDocsCommand = (args: readonly string[]): void => {
  if (args[1] === 'schema') {
    process.stdout.write(renderSchema(args.slice(2)));
    return;
  }
  let json = false;
  const positionals: string[] = [];
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--json') {
      if (json) throw new BuildFailure('cli.arguments', 'Duplicate --json', 2);
      json = true;
    } else if (arg.startsWith('--')) {
      throw new BuildFailure('cli.arguments', `Unknown option "${arg}" for ashfox docs`, 2);
    } else {
      positionals.push(arg);
    }
  }
  if (positionals.length > 1) {
    throw new BuildFailure('cli.arguments', 'Usage: ashfox docs [topic] [--json]', 2);
  }
  const topic = positionals[0];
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
  const content =
    typeof ASHFOX_DOCS === 'object' && ASHFOX_DOCS !== null ? ASHFOX_DOCS[entry.topic] : undefined;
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
