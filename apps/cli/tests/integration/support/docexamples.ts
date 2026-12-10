import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(__dirname, "../../../../..");
const CLI_DIST = path.join(__dirname, "../../../dist/ashfox.cjs");

const matchText = (source: string, pattern: RegExp): RegExpMatchArray => {
  const match = source.match(pattern);
  assert.ok(match, "Document contains the expected complete example");
  return match;
};

const runCli = (command: string, input: string) => {
  const child = spawnSync(process.execPath, [CLI_DIST, command, input], {
    encoding: "utf8",
    timeout: 120000,
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(child.status, 0, child.stdout + child.stderr);
  return JSON.parse(String(child.stdout)).result;
};

export const runDocLanguageExamples = (
  temp: string,
  includeFile: (file: string) => boolean,
): void => {
  for (const file of fs
    .readdirSync(path.join(ROOT, "docs/language"))
    .filter((name) => name.endsWith(".md") && includeFile(name))) {
    const markdown = fs.readFileSync(
      path.join(ROOT, "docs/language", file),
      "utf8",
    );
    const examples = [...markdown.matchAll(/```ashfox\n([\s\S]*?)```/g)];
    for (const [index, match] of examples.entries()) {
      // Module snippets are verified by doctest inside a probe workspace, not standalone CLI build.
      if (/^\s*module\s+\w+\s*\{/m.test(match[1]!)) continue;
      const folder = path.join(temp, `${file}-${index}`);
      fs.mkdirSync(folder);
      const entry = path.join(folder, "example.ashfox");
      fs.writeFileSync(entry, match[1]!);
      runCli("check", entry);
      runCli("build", entry);
      const id = matchText(
        match[1]!,
        /(?:sprite|sound|model|structure|world) (\w+) \{/,
      )[1]!;
      runCli("check", path.join(folder, "dist", id, "build"));
    }
  }
};

export const runDocGuideExamples = (temp: string): void => {
  for (const guide of ["sprites", "sounds", "precision-modeling"]) {
    const markdown = fs.readFileSync(
      path.join(ROOT, "docs/guides", `${guide}.md`),
      "utf8",
    );
    const source = [
      ...markdown.matchAll(/```(?:ashfox|text)\n(ashfox 1\n[\s\S]*?)```/g),
    ][0]?.[1];
    assert.ok(source, `${guide} must provide a complete source`);
    const folder = path.join(temp, guide);
    fs.mkdirSync(folder);
    const entry = path.join(folder, "example.ashfox");
    fs.writeFileSync(entry, source);
    runCli("check", entry);
    runCli("build", entry);
    const id = matchText(source, /(?:sprite|sound|model) (\w+) \{/)[1]!;
    runCli("check", path.join(folder, "dist", id, "build"));
  }
  const markdown = fs.readFileSync(
    path.join(ROOT, "docs/guides/workspace.md"),
    "utf8",
  );
  const config = JSON.parse(
    String(matchText(markdown, /```json\n([\s\S]*?)```/)[1]),
  );
  const folder = path.join(temp, "workspace");
  fs.mkdirSync(path.join(folder, "assets/sprites"), { recursive: true });
  fs.mkdirSync(path.join(folder, "assets/module"), { recursive: true });
  fs.writeFileSync(
    path.join(folder, "assets/module/shared.ashfox"),
    `ashfox 1
module shared {
  export material red_skin { ramp { mode = auto; base = #c94040; preset = organic; } }
  export material bark_wood { ramp { mode = auto; base = #734b34; preset = wood; } }
  export material glint_gold { ramp { mode = auto; base = #fff5e6; preset = warm; } }
  export mask stem {
    width = 16px; height = 20px;
    capsule body { from = (8px, 16px); to = (11px, 3px); radius = 3.2px; r2 = 2.5px; }
  }
}
`,
  );
  fs.writeFileSync(
    path.join(folder, "assets/sprites/apple.ashfox"),
    `ashfox 1
sprite apple {
  import "../module/shared.ashfox" as shared;
  profile = item;
  canvas = (128px, 128px);
  ellipse body {
    cx = 64px; cy = 72px; rx = 38px; ry = 34px;
    material = shared.red_skin;
    shade { form = round; model = glass; light = top_left; contrast = 2; specular = 2; }
    grain soft { amount = 1; seed = 23; }
  }
  part stem_top { mask = shared.stem; material = shared.bark_wood; at = (56px, 24px); shade { form = cylinder; light = top_left; contrast = 2; axis = [(4px, 0px), (12px, 20px)]; } }
  star shine { cx = 48px; cy = 54px; outer_r = 10px; inner_r = 3px; points = 4; material = shared.glint_gold; shade { form = flat; light = top_left; contrast = 1; specular = 2; } }
  outline rim { mode = sel_out; strength = 2; inner_rim = true; }
}
`,
  );
  const entry = path.join(folder, ".ashfoxworkspace");
  fs.writeFileSync(entry, JSON.stringify(config));
  runCli("check", entry);
  runCli("build", entry);
  runCli("check", path.join(folder, "build"));
};

export const withDocTemp = (fn: (temp: string) => void): void => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ashfox-doc-examples-"));
  try {
    fn(temp);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};
