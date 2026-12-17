import type { WorldCompiledFarmPlot } from '../contractCivil';
import type { Xz } from './contract';

export type PlotPoint = (x: number, z: number) => Xz;

/** Rotate local offsets into world XZ once the plot's axes are known. */
export const plotTransform = (plot: WorldCompiledFarmPlot): PlotPoint => {
  const rad = (plot.facingDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return (x, z) => [plot.center[0] + c * x + s * z, plot.center[1] - s * x + c * z];
};
