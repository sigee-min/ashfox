/** Splits a multi-section `.glsl` file tagged with `// @section <name>` headers. */
export function parseGlslSections(source: string): Record<string, string> {
  const sections: Record<string, string> = Object.create(null);
  let current = '';
  let lines: string[] = [];
  for (const rawLine of source.replace(/\r\n/g, '\n').split('\n')) {
    const match = /^\/\/\s*@section\s+([a-zA-Z0-9_]+)\s*$/.exec(rawLine);
    if (match) {
      if (current) sections[current] = lines.join('\n').trim();
      current = match[1]!;
      lines = [];
    } else {
      lines.push(rawLine);
    }
  }
  if (current) sections[current] = lines.join('\n').trim();
  return sections;
}
