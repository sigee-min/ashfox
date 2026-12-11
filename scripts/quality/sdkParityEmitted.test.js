"use strict";

/**
 * Generator declarations adopt a uniform only through the shader output the
 * normal `generateRuntimeSdk` entrypoint actually emits: a canonical spec
 * interpolation in an unused template never counts, an emitted declaration
 * does, and a throwing generator is reported and adopts nothing.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { REQUIRED_INTERFACE_METHODS, runSdkParity } = require("./sdkParity");

const contract = {
  wetnessUniforms: {
    kind: "uniform",
    source: "WETNESS_UNIFORMS",
    symbols: ["uAshfoxRainIntensity"],
  },
};

const fixtures = [];
process.on("exit", () => {
  for (const root of fixtures)
    fs.rmSync(root, { recursive: true, force: true });
});

const writeFile = (root, rel, text) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const makeFixture = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ashfox-sdk-emitted-"));
  fixtures.push(root);
  return root;
};

{
  const uniformError = (engine) =>
    `${engine}: spec wetnessUniforms uniform 'uAshfoxRainIntensity' is not bound by the SDK and not staged`;
  const tuning =
    "const WETNESS_UNIFORMS = { rainIntensity: 'uAshfoxRainIntensity' };\n" +
    "export const unused = () => `uniform float ${WETNESS_UNIFORMS.rainIntensity};`;\n" +
    "export const used = () => `uniform float ${WETNESS_UNIFORMS.rainIntensity};\\nvoid f() {}`;\n";
  const fixtureWith = (emit) => {
    const root = makeFixture();
    writeFile(root, "packages/engine-core/src/sdk/godot/wetness.ts", tuning);
    writeFile(
      root,
      "packages/engine-core/src/sdk/index.ts",
      "import { used, unused } from './godot/wetness';\n" +
        "void used; void unused;\n" +
        `export const generateRuntimeSdk = (target: string) => ${emit};\n`,
    );
    return runSdkParity({ root, contract }).errors;
  };
  const godotOnly = (files) =>
    `target === 'godot' ? [${files.join(", ")}] : []`;

  // Negative: only the unused template interpolates the canonical constant.
  const unusedErrors = fixtureWith(
    godotOnly(["{ fileName: 'w.gdshader', content: 'void f() {}' }"]),
  );
  assert.ok(
    unusedErrors.includes(uniformError("godot")),
    unusedErrors.join("\n"),
  );
  // Negative: emitted, but only into a host-language file or a shader comment.
  for (const file of [
    "{ fileName: 'w.gd', content: used() }",
    "{ fileName: 'w.gdshader', content: '// ' + used() }",
  ]) {
    const errors = fixtureWith(godotOnly([file]));
    assert.ok(errors.includes(uniformError("godot")), file);
  }
  // Positive: the entrypoint emits the declaration into a shader file.
  const emittedErrors = fixtureWith(
    godotOnly(["{ fileName: 'w.gdshader', content: used() }"]),
  );
  assert.ok(
    !emittedErrors.includes(uniformError("godot")),
    emittedErrors.join("\n"),
  );
  // A throwing generator is reported and adopts nothing.
  const thrownErrors = fixtureWith("(() => { throw new Error('boom'); })()");
  assert.ok(thrownErrors.includes("godot: SDK generator failed: boom"));
  assert.ok(thrownErrors.includes(uniformError("godot")));
}

// Every uniform binding is present in standalone shader sources and only the
// generator entrypoint is missing: the gate fails explicitly, naming the
// generator source, instead of passing on the remaining bindings.
{
  const entrypointError =
    "packages/engine-core/src/sdk/index.ts: SDK generator source is missing generateRuntimeSdk";
  const fixtureWithBindings = () => {
    const root = makeFixture();
    const declaration = "uniform float uAshfoxRainIntensity;\nvoid f() {}\n";
    writeFile(
      root,
      "packages/engine-core/src/sdk/three/wetness.glsl",
      declaration,
    );
    writeFile(
      root,
      "packages/engine-core/src/sdk/godot/wetness.gdshader",
      declaration,
    );
    writeFile(
      root,
      "packages/engine-core/src/sdk/unity/wetness.hlsl",
      declaration,
    );
    return root;
  };
  // Control: with the entrypoint present the bindings alone satisfy the contract.
  const present = fixtureWithBindings();
  writeFile(
    present,
    "packages/engine-core/src/sdk/index.ts",
    "export const generateRuntimeSdk = (_target: string) => [];\n",
  );
  assert.deepEqual(runSdkParity({ root: present, contract }).errors, []);
  // Entrypoint file absent.
  const absentFile = fixtureWithBindings();
  assert.deepEqual(runSdkParity({ root: absentFile, contract }).errors, [
    entrypointError,
  ]);
  // Entrypoint file present but generateRuntimeSdk export absent.
  const absentExport = fixtureWithBindings();
  writeFile(
    absentExport,
    "packages/engine-core/src/sdk/index.ts",
    "export const other = 1;\n",
  );
  assert.deepEqual(runSdkParity({ root: absentExport, contract }).errors, [
    entrypointError,
  ]);
}

// Cross-engine required public interface gate: verified against emitted runtime/actor
// outputs, scoped to each method's actual public owner interface/class (rejecting missing,
// call-only, private/internal, unrelated/non-public/non-returned owners, and uncomposed
// declarations), and enforcing staged adoption in adoption.json (including setWetness).
{
  assert.ok(
    REQUIRED_INTERFACE_METHODS.three.some(
      (entry) =>
        entry.owner === "AshfoxWorldHandle" && entry.method === "setWetness",
    ),
  );
  assert.ok(
    REQUIRED_INTERFACE_METHODS.godot.some(
      (entry) =>
        entry.owner === "AshfoxWorldHandle" && entry.method === "set_wetness",
    ),
  );
  assert.ok(
    REQUIRED_INTERFACE_METHODS.unity.some(
      (entry) =>
        entry.owner === "AshfoxWorldHandle" && entry.method === "SetWetness",
    ),
  );

  const ifaceError = (engine, owner, method) =>
    `${engine}: required cross-engine interface method '${owner}.${method}' is missing from emitted SDK`;

  const runInterfaceFixture = (emittedByEngine, options = {}) => {
    const root = makeFixture();
    if (options.uncomposed) {
      for (const [rel, text] of Object.entries(options.uncomposed))
        writeFile(root, rel, text);
    }
    if (options.adoption) {
      writeFile(
        root,
        "library/sdk/spec/adoption.json",
        JSON.stringify(options.adoption),
      );
    }
    writeFile(
      root,
      "packages/engine-core/src/sdk/index.ts",
      `const EMITTED = ${JSON.stringify(emittedByEngine)};\n` +
        "export const generateRuntimeSdk = (target: string) => EMITTED[target as keyof typeof EMITTED] ?? [];\n",
    );
    return runSdkParity({
      root,
      contract: {},
      requiredInterface: options.requiredInterface ?? {
        three: [
          { owner: "AshfoxWorldHandle", method: "setTimeStage" },
          { owner: "AshfoxWorldHandle", method: "setWetness" },
          { owner: "AshfoxActor", method: "equip" },
        ],
        godot: [
          { owner: "AshfoxWorldHandle", method: "set_time_stage" },
          { owner: "AshfoxWorldHandle", method: "set_wetness" },
          { owner: "AshfoxActor", method: "equip" },
        ],
        unity: [
          { owner: "AshfoxWorldHandle", method: "SetTimeStage" },
          { owner: "AshfoxWorldHandle", method: "SetWetness" },
          { owner: "AshfoxAssetActor", method: "Equip" },
        ],
      },
    });
  };

  // Negative: missing, call-only, private/non-public, comment/string, unrelated owner,
  // non-returned Three handle, and non-public/nested C# or GDScript owners.
  const badSamples = {
    three: [
      "",
      "setTimeStage('noon'); world.setTimeStage('noon');",
      "export class AshfoxWorldHandle { private setTimeStage(s: string) {} protected setWeather() {} #setTimeStage() {} }",
      "function setTimeStage(s: string) {}",
      "export interface AshfoxWorldHandle { setTimeStage(s: string): void; }",
      '// setTimeStage(s) {}\nconst s = "setTimeStage(s) {}";',
      // Non-exported, non-returned object literal with matching method name.
      "const helper = { setTimeStage(stage: string) {} };",
      // Exported interface + unrelated object has method, but returned AshfoxWorldHandle lacks it.
      "export interface AshfoxWorldHandle { setTimeStage(stage: string): void; }\n" +
        "const unrelated = { setTimeStage(stage: string) {} };\n" +
        "export function createWorldHandle(): AshfoxWorldHandle { const handle: AshfoxWorldHandle = {} as AshfoxWorldHandle; return handle; }",
      // Typed as AshfoxWorldHandle, but never returned.
      "export interface AshfoxWorldHandle { setTimeStage(stage: string): void; }\n" +
        "function unused() { const decoy: AshfoxWorldHandle = { setTimeStage(stage) {} }; void decoy; }",
      // Non-exported interface with returned handle.
      "interface AshfoxWorldHandle { setTimeStage(stage: string): void; }\n" +
        "function createWorldHandle(): AshfoxWorldHandle { const h: AshfoxWorldHandle = { setTimeStage(stage) {} }; return h; }",
      // Nested sub-object on returned handle, not a top-level method on AshfoxWorldHandle.
      "export interface AshfoxWorldHandle { setTimeStage(stage: string): void; }\n" +
        "function createWorldHandle(): AshfoxWorldHandle { const h: AshfoxWorldHandle = { inner: { setTimeStage(stage) {} } } as unknown as AshfoxWorldHandle; return h; }",
      // Wrong public owner (AshfoxActor instead of AshfoxWorldHandle).
      "export interface AshfoxActor { setTimeStage(stage: string): void; }\n" +
        "function createActor(): AshfoxActor { const a: AshfoxActor = { setTimeStage(stage) {} }; return a; }",
    ],
    godot: [
      "",
      'set_time_stage("noon")\nworld.set_time_stage("noon")',
      "class_name AshfoxRuntime\nclass AshfoxWorldHandle:\n\tfunc _set_time_stage(stage: String) -> void:\n\t\tpass",
      'class_name AshfoxRuntime\nclass AshfoxWorldHandle:\n\t# func set_time_stage(stage: String) -> void:\n\tvar s := "func set_time_stage(stage: String):"',
      // Unrelated inner class has method; AshfoxWorldHandle does not.
      "class_name AshfoxRuntime\nclass HelperHandle:\n\tfunc set_time_stage(stage: String) -> Dictionary:\n\t\treturn {}\nclass AshfoxWorldHandle:\n\tpass",
      // Top-level method on AshfoxRuntime, not on AshfoxWorldHandle.
      "class_name AshfoxRuntime\nfunc set_time_stage(stage: String) -> Dictionary:\n\treturn {}\nclass AshfoxWorldHandle:\n\tpass",
      // Inner class inside a script without a public class_name.
      "extends Node\nclass AshfoxWorldHandle:\n\tfunc set_time_stage(stage: String) -> Dictionary:\n\t\treturn {}",
    ],
    unity: [
      "",
      'SetTimeStage("noon"); world.SetTimeStage("noon");',
      "public sealed class AshfoxWorldHandle {\n  private void SetTimeStage(string stage) {}\n  internal void SetTimeStage(string stage) {}\n  void SetTimeStage(string stage) {}\n}",
      'public sealed class AshfoxWorldHandle {\n  // public void SetTimeStage(string stage) {}\n  string s = "public void SetTimeStage(string stage) {}";\n}',
      // Internal helper class has public SetTimeStage; public AshfoxWorldHandle lacks it.
      "internal sealed class InternalHelper { public void SetTimeStage(string stage) {} }\n" +
        "public sealed class AshfoxWorldHandle {}",
      // Internal AshfoxWorldHandle (non-public owner).
      "internal sealed class AshfoxWorldHandle { public void SetTimeStage(string stage) {} }",
      // Unmodified (default-internal) AshfoxWorldHandle.
      "sealed class AshfoxWorldHandle { public void SetTimeStage(string stage) {} }",
      // Public unrelated class has SetTimeStage; public AshfoxWorldHandle lacks it.
      "public sealed class OtherHelper { public void SetTimeStage(string stage) {} }\n" +
        "public sealed class AshfoxWorldHandle {}",
      // Public AshfoxWorldHandle nested inside an internal outer class.
      "internal class Outer { public sealed class AshfoxWorldHandle { public void SetTimeStage(string stage) {} } }",
      // Public SetTimeStage on a nested helper inside AshfoxWorldHandle, not directly on AshfoxWorldHandle.
      "public sealed class AshfoxWorldHandle { public sealed class NestedHelper { public void SetTimeStage(string stage) {} } }",
    ],
  };
  const fileNames = {
    three: "ashfox-three.ts",
    godot: "ashfox_runtime.gd",
    unity: "AshfoxRuntime.cs",
  };
  const checkedEntries = {
    three: { owner: "AshfoxWorldHandle", method: "setTimeStage" },
    godot: { owner: "AshfoxWorldHandle", method: "set_time_stage" },
    unity: { owner: "AshfoxWorldHandle", method: "SetTimeStage" },
  };

  for (const engine of ["three", "godot", "unity"]) {
    const { owner, method } = checkedEntries[engine];
    for (const sample of badSamples[engine]) {
      const res = runInterfaceFixture(
        { [engine]: [{ fileName: fileNames[engine], content: sample }] },
        { requiredInterface: { [engine]: [{ owner, method }] } },
      );
      assert.ok(
        res.errors.includes(ifaceError(engine, owner, method)),
        `${engine} must reject: ${sample}`,
      );
    }
  }

  // Negative: valid public declarations sitting in uncomposed library/sdk files do not satisfy emitted check.
  const uncomposedRes = runInterfaceFixture(
    {
      three: [{ fileName: "ashfox-three.ts", content: "" }],
      godot: [{ fileName: "ashfox_runtime.gd", content: "" }],
      unity: [{ fileName: "AshfoxRuntime.cs", content: "" }],
    },
    {
      uncomposed: {
        "library/sdk/three/core/unused.ts":
          "export interface AshfoxWorldHandle { setTimeStage(s: string): void; }\n" +
          "function createWorldHandle(): AshfoxWorldHandle { const h: AshfoxWorldHandle = { setTimeStage(s) {} }; return h; }\n",
        "library/sdk/godot/core/unused.gd":
          "class_name AshfoxRuntime\nclass AshfoxWorldHandle:\n\tfunc set_time_stage(stage: String) -> void:\n\t\tpass\n",
        "library/sdk/unity/core/Unused.cs":
          "public sealed class AshfoxWorldHandle { public void SetTimeStage(string stage) {} }\n",
      },
      requiredInterface: {
        three: [{ owner: "AshfoxWorldHandle", method: "setTimeStage" }],
        godot: [{ owner: "AshfoxWorldHandle", method: "set_time_stage" }],
        unity: [{ owner: "AshfoxWorldHandle", method: "SetTimeStage" }],
      },
    },
  );
  assert.deepEqual(uncomposedRes.errors, [
    ifaceError("three", "AshfoxWorldHandle", "setTimeStage"),
    ifaceError("godot", "AshfoxWorldHandle", "set_time_stage"),
    ifaceError("unity", "AshfoxWorldHandle", "SetTimeStage"),
  ]);

  // Positive + staged adoption: emitted public methods on the intended world & actor
  // owners pass, staged wetness counts as pending, and adopting a staged method fails
  // as stale until removed from adoption.json.
  const emittedOk = {
    three: [
      {
        fileName: "ashfox-three.ts",
        content:
          "export interface AshfoxWorldHandle { setTimeStage(stage: string): void; }\n" +
          "export interface AshfoxActor { equip(socket: string): void; }\n" +
          "function createWorld(): AshfoxWorldHandle { const handle: AshfoxWorldHandle = { setTimeStage(stage) {} }; return handle; }\n" +
          "function createActor(): AshfoxActor { const actor: AshfoxActor = { async equip(socket) {} }; return actor; }\n",
      },
    ],
    godot: [
      {
        fileName: "ashfox_runtime.gd",
        content:
          "class_name AshfoxRuntime\n" +
          "class AshfoxWorldHandle:\n" +
          "\tfunc set_time_stage(stage: String) -> Dictionary:\n" +
          "\t\treturn {}\n",
      },
      {
        fileName: "ashfox_actor.gd",
        content:
          "class_name AshfoxActor\n" +
          "extends Node3D\n" +
          "func equip(socket: String) -> AshfoxActor:\n" +
          "\treturn null\n",
      },
    ],
    unity: [
      {
        fileName: "AshfoxRuntime.cs",
        content:
          "namespace Ashfox.Runtime {\n" +
          "  public sealed class AshfoxWorldHandle {\n" +
          "    public AshfoxWorldTimeStage SetTimeStage(string stage) { return null; }\n" +
          "  }\n" +
          "}\n",
      },
      {
        fileName: "AshfoxAssetActor.cs",
        content:
          "namespace Ashfox.Runtime {\n" +
          "  public sealed class AshfoxAssetActor {\n" +
          "    public AshfoxAssetActor Equip(string socket) => null;\n" +
          "  }\n" +
          "}\n",
      },
    ],
  };
  const stagedAdoption = {
    pending: {
      three: { interface: ["setWetness"] },
      godot: { interface: ["set_wetness"] },
      unity: { interface: ["SetWetness"] },
    },
  };
  const stagedRes = runInterfaceFixture(emittedOk, {
    adoption: stagedAdoption,
  });
  assert.deepEqual(stagedRes.errors, []);
  assert.equal(stagedRes.pending, 3);

  const staleRes = runInterfaceFixture(
    {
      ...emittedOk,
      three: [
        {
          fileName: "ashfox-three.ts",
          content:
            "export interface AshfoxWorldHandle { setTimeStage(stage: string): void; setWetness(v: number): void; }\n" +
            "export interface AshfoxActor { equip(socket: string): void; }\n" +
            "function createWorld(): AshfoxWorldHandle { const handle: AshfoxWorldHandle = { setTimeStage(stage) {}, setWetness(v) {} }; return handle; }\n" +
            "function createActor(): AshfoxActor { const actor: AshfoxActor = { async equip(socket) {} }; return actor; }\n",
        },
      ],
    },
    { adoption: stagedAdoption },
  );
  assert.deepEqual(staleRes.errors, [
    "library/sdk/spec/adoption.json: three.interface 'setWetness' is adopted; remove it from pending",
  ]);
}

process.stdout.write("sdkParityEmitted tests passed\n");
