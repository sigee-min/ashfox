"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { unzipSync } = require("fflate");
const { ASHFOX_GENERATED_DIRS, sha256 } = require("../shared");

const GENERATED_PATTERN = new RegExp(
  `(^|/)(${ASHFOX_GENERATED_DIRS.filter((d) => d !== ".ashfox-cache")
    .map((d) => d.replace(".", "\\."))
    .join("|")})(/|$)`,
);

const execFileAsync = promisify(execFile);
const root = path.resolve(__dirname, "../..");
const delivery = path.join(root, "dist/docs-delivery");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ashfox-download-test-"));
const run = async (exe, args, cwd, options = {}) => {
  try {
    const { stdout } = await execFileAsync(exe, args, {
      cwd,
      timeout: 300000,
      maxBuffer: 48 * 1024 * 1024,
      encoding: "buffer",
      ...options,
    });
    return stdout;
  } catch (error) {
    const meta = `code=${error?.code ?? ""} signal=${error?.signal ?? ""} killed=${Boolean(error?.killed)}`;
    const out = `${error?.stderr || ""}${String(error?.stdout || "").slice(0, 1000)}`;
    assert.fail(
      out
        ? `${meta} ${out}`
        : `${meta} ${error?.message || `command failed: ${exe}`}`,
    );
  }
};

const extract = (name) => {
  const folder = path.join(temp, name);
  const files = unzipSync(fs.readFileSync(path.join(delivery, name + ".zip")));
  for (const [relative, bytes] of Object.entries(files)) {
    assert.ok(!GENERATED_PATTERN.test(relative), relative);
    assert.ok(!relative.split("/").includes(".."), relative);
    const file = path.join(folder, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
  return folder;
};

const install = (folder, offline = true) =>
  run(
    "npm",
    [
      "install",
      ...(offline ? ["--offline"] : []),
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--save-dev",
      path.join(delivery, "ashfox-cli.tgz"),
    ],
    folder,
  );

const cli = (folder, ...args) =>
  run(
    process.execPath,
    [path.join(folder, "node_modules/@ashfox/cli/dist/ashfox.cjs"), ...args],
    folder,
  );

const verifyStarterExports = async (starter) => {
  const buildSpecs = [
    ["assets/models/wall_lantern.ashfox", "wall_lantern.glb", "glTF"],
    ["assets/sprites/iron_sword.ashfox", "iron_sword.png", "\x89PNG"],
    ["assets/sounds/claw_hit.ashfox", "claw_hit/base.wav", "RIFF"],
  ];
  const captureSpecs = process.argv.includes("--capture")
    ? ["assets/models/wall_lantern.ashfox", "assets/sprites/iron_sword.ashfox"]
    : [];
  const [checkedRaw] = await Promise.all([
    run(
      "npx",
      [
        "--no-install",
        "ashfox",
        "check",
        "assets/sprites/iron_sword.ashfox",
        "--json",
      ],
      starter,
    ),
    ...buildSpecs.map(async ([source, artifact, magic]) => {
      const built = JSON.parse(
        (await cli(starter, "build", source, "--json")).toString("utf8"),
      ).result;
      const bytes = fs.readFileSync(
        path.join(built.exports[0].directory, artifact),
      );
      assert.equal(bytes.subarray(0, 4).toString("latin1"), magic);
    }),
    ...captureSpecs.map(async (source) => {
      const bytes = await cli(starter, "render", source);
      assert.equal(bytes.subarray(0, 4).toString("latin1"), "\x89PNG");
    }),
  ]);
  const checked = JSON.parse(checkedRaw.toString("utf8"));
  assert.equal(checked.ok, true);
  assert.equal(checked.result.kind, "sprite");
};

// CI runs each part in its own job through `--part`; with no flag one process runs every part.
const DOC_TEST_PARTS = Object.freeze(["starter", "showcase", "web-game"]);
const selectDocTestParts = (argv) => {
  const index = argv.indexOf("--part");
  if (index === -1) return DOC_TEST_PARTS;
  const part = argv[index + 1];
  if (!DOC_TEST_PARTS.includes(part)) {
    throw new Error(
      `Unknown docs test --part "${part}"; expected ${DOC_TEST_PARTS.join("|")}`,
    );
  }
  return [part];
};

const checkShowcase = async (starter, packagedCli) => {
  const showcaseDir = extract("showcase");
  const checkedShowcaseRaw = await run(
    process.execPath,
    [
      packagedCli,
      "check",
      path.join(showcaseDir, ".ashfoxworkspace"),
      "--json",
    ],
    starter,
    {
      env: { ...process.env, ASHFOX_JOBS: process.env.ASHFOX_JOBS || "1" },
      // Single-job check of the full showcase shares the CI runner with the parallel
      // quality gates; it already took ~540 s there before the CBD streetwall towers.
      timeout: 900000,
    },
  );
  const checkedShowcase = JSON.parse(checkedShowcaseRaw.toString("utf8"));
  assert.equal(checkedShowcase.ok, true);
  return showcaseDir;
};

const buildWebGame = async (packagedCli) => {
  const webGameDir = extract("web-game");
  for (const required of [
    "package.json",
    "build.mjs",
    "serve.mjs",
    "index.html",
    "main.js",
    "assets/.ashfoxworkspace",
  ]) {
    assert.ok(
      fs.existsSync(path.join(webGameDir, required)),
      `web-game missing ${required}`,
    );
  }
  await run(process.execPath, ["build.mjs"], webGameDir, {
    env: {
      ...process.env,
      ASHFOX_CLI: packagedCli,
    },
  });
  const webManifest = JSON.parse(
    fs.readFileSync(
      path.join(webGameDir, "public/game-assets/assets.json"),
      "utf8",
    ),
  );
  assert.equal(webManifest.format, "ashfox-game-assets");
  assert.ok(webManifest.assets.some((a) => a.id === "creature.griffin_boss"));
  assert.ok(webManifest.assets.some((a) => a.id === "item.iron_sword"));
  assert.ok(webManifest.assets.some((a) => a.id === "sfx.claw_hit"));
};

const main = async () => {
  try {
    const parts = selectDocTestParts(process.argv);
    const starter = extract("starter");
    await install(starter);
    const packagedCli = path.join(
      starter,
      "node_modules/@ashfox/cli/dist/ashfox.cjs",
    );
    assert.equal(
      sha256(fs.readFileSync(packagedCli)),
      sha256(fs.readFileSync(path.join(root, "apps/cli/dist/ashfox.cjs"))),
      "docs delivery must package the current CLI build",
    );
    const [, showcaseDir] = await Promise.all([
      parts.includes("starter") ? verifyStarterExports(starter) : null,
      parts.includes("showcase") ? checkShowcase(starter, packagedCli) : null,
      parts.includes("web-game") ? buildWebGame(packagedCli) : null,
    ]);
    console.log(
      `Downloaded CLI installs offline; docs delivery parts pass: ${parts.join(", ")}` +
        (process.argv.includes("--capture")
          ? "; stdio edit/cancel/capture PNG passes"
          : ""),
    );
    if (process.env.ASHFOX_KEEP_DOC_TEST && showcaseDir) {
      console.log("Retained test project: " + showcaseDir);
    }
  } finally {
    if (!process.env.ASHFOX_KEEP_DOC_TEST)
      fs.rmSync(temp, { recursive: true, force: true });
  }
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
