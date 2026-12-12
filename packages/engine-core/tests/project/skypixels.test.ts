import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildSync } from "esbuild";
import {
  chromeLaunchArgs,
  findChromeExecutable,
} from "../../../../scripts/shared/chrome";

const chrome = findChromeExecutable();
assert.ok(chrome, "Sky pixel checks require Chrome or Chromium");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ashfox-skypixels-"));
try {
  buildSync({
    entryPoints: [path.resolve(__dirname, "../support/skypixels.ts")],
    bundle: true,
    loader: { ".glsl": "text" },
    outfile: path.join(dir, "sky.js"),
  });
  const page = path.join(dir, "sky.html");
  fs.writeFileSync(page, '<body><script src="sky.js"></script></body>');
  const args = chromeLaunchArgs({
    profile: path.join(dir, "profile"),
    width: 320,
    height: 240,
    url: pathToFileURL(page).href,
    extraArgs: ["--dump-dom"],
  });
  const html = execFileSync(chrome, args, { encoding: "utf8", stdio: "pipe" });
  assert.match(html, /<body>All sky pixels opaque<\/body>/);
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
