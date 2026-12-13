import { readSdkSpecFile } from './library';
import { extractMarkedSection } from './worldWire';

/** Project the scalar TypeScript arithmetic verbatim, changing only declarations
 * and math namespaces. Native presentation supplies the display transfer. */
export function gradeShader(vector: 'float3' | 'vec3'): string {
  const source = readSdkSpecFile('grade.ts');
  const section = (id: string) =>
    extractMarkedSection(source, `// @ashfox:${id}-start`, `// @ashfox:${id}-end`, id)
      .replaceAll('const ', 'float ')
      .replaceAll('Math.', '');
  return `float linearTint(float channel) {
${section('linear')}
}
${vector} gradeTint(${vector} rgb) {
 ${vector} result;
${section('tint')}
 return result;
}
${vector} neutralGrade(${vector} inputColor, ${vector} cool, ${vector} warm, float saturation, float contrast) {
 ${vector} result;
${section('grade')}
 return result;
}
${vector} displayLinear(${vector} hdr, ${vector} cool, ${vector} warm, float saturation, float contrast, float ev) {
 return neutralGrade(clamp(hdr * exp2(ev), 0.0, 128.0),gradeTint(cool),gradeTint(warm),saturation,contrast);
}`;
}
