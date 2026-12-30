const layer = 'sound = audio.hearth_roar; gain = 0.5; radius = (1, 10); stages = [dawn, noon];';
const example = (schema: string, fields: string): string => `ashfox 1
module sample {
  import "std/sound/ambient/fire" as audio;
  export design Sample : ${schema} {
    ${fields}
  }
}`;

export const layerExample = (schema: string): string => example(schema, layer);
export const presetExample = (schema: string): string =>
  example(schema, `layers = [{ ${layer} }];`);
