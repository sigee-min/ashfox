// TypeScript ships WebAssembly globals with the browser libraries. A Node project
// using only ES and Node declarations can always provide the binary directly.
export type SimulationModule = typeof globalThis extends {
  WebAssembly: { Module: { prototype: infer Module } };
}
  ? Module
  : never;
export type SimulationInput = ArrayBuffer | ArrayBufferView<ArrayBuffer> | SimulationModule;
export function compileSimulation(input: SimulationInput): SimulationModule {
  return input instanceof WebAssembly.Module ? input : new WebAssembly.Module(input);
}

let simulationModule: SimulationModule | undefined;

/** Install once in this execution context. Workers receive the compiled module from the host. */
export function installSimulationModule(input: SimulationInput) {
  simulationModule ??= compileSimulation(input);
}

export function installedSimulationModule() {
  return simulationModule;
}

export function requireSimulationModule() {
  if (!simulationModule)
    throw new Error(
      'Call installSimulationModule(module) or await loadPoseModule() before synchronous simulation reads',
    );
  return simulationModule;
}
