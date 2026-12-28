import {
  evaluateGlbPerformance,
  hasHooksContent,
  openAssetProject,
  type AshfoxSettingsOverride,
  type ExportBundle,
  type DeliveryTargetOptions,
  type GlbPerformanceBudget,
  type GlbPerformanceReport,
  type GlbPerformanceMetrics,
  type HooksDocument,
  type NonWorldExportProduct,
} from '@ashfox/engine-core/exports/nonWorld';
import { encodeUtf8 } from '@ashfox/internal-contracts';
import { json } from '../../shared/digest';
import {
  BuildFailure,
  type Artifact,
  type MetadataByKind,
  type FailureDiagnostic,
} from '../contract';

export type NonWorldCompiledProduct = NonWorldExportProduct;
export type NonWorldProductKind = NonWorldCompiledProduct['kind'];
export type ProductKind = NonWorldProductKind | 'world';
export type NonWorldProductByKind = {
  readonly [K in NonWorldProductKind]: Extract<NonWorldCompiledProduct, { readonly kind: K }>;
};
export type OpenedProject = Extract<ReturnType<typeof openAssetProject>, { readonly ok: true }>;

export type DeliveryTarget<K extends ProductKind = ProductKind> = Readonly<{ name: string }> &
  DeliveryTargetOptions<K>;

export interface DeliveryCompileContext {
  readonly buildKey: string;
  readonly extractLineage?: boolean;
  readonly settings?: AshfoxSettingsOverride;
  /** `false` delivers a GLB with its full detail only. */
  readonly includeLods?: boolean;
  readonly actions?: Readonly<Record<string, string>>;
  readonly regionalTargets?: import('@ashfox/engine-core/exports/regional').RegionalTarget[];
  readonly resolveModelProject?: (product: NonWorldProductByKind['model']) => OpenedProject;
}

export interface DeliveryArtifacts {
  readonly files: readonly Artifact[];
  readonly lineageTemplate?: Record<string, unknown>;
  readonly diagnostics?: readonly FailureDiagnostic[];
}

export interface DeliveryProductBase {
  readonly kind: ProductKind;
  readonly sourcePath: string;
}

export interface ProductDeliveryStrategy<TProduct extends DeliveryProductBase> {
  readonly kind: TProduct['kind'];
  readonly assertGate: (
    targetName: string,
    product: TProduct,
    settings?: AshfoxSettingsOverride,
  ) => void;
  readonly compileArtifacts: (
    target: DeliveryTarget<TProduct['kind']>,
    product: TProduct,
    context: DeliveryCompileContext,
  ) => Promise<DeliveryArtifacts> | DeliveryArtifacts;
  readonly buildMetadata: (
    product: TProduct,
    performance?: GlbPerformanceMetrics,
  ) => MetadataByKind[TProduct['kind']];
  readonly performanceBudget?: (product: TProduct) => GlbPerformanceBudget | undefined;
}

/** Inspect the same encoded artifact for source checks and delivery. */
export const evaluateGlbBudget = (
  name: string,
  budget: GlbPerformanceBudget,
  files: readonly Artifact[],
  mode: 'check' | 'build',
): GlbPerformanceReport => {
  const glb = files.find((file) => file.path.endsWith('.glb'));
  if (!glb) throw new BuildFailure('export.missing', 'GLB export produced no model binary', 1);
  const report = evaluateGlbPerformance(glb.bytes, budget);
  // Default source checks have always reported violations without enforcing delivery.
  if (report.passed || (mode === 'check' && !('minJoints' in budget))) return report;
  const message = `GLB "${name}" exceeded ${report.kind} performance budget: ${report.violations.map((v) => v.message).join(' ')}`;
  const fixes = report.violations.flatMap((v) => (v.suggestedFix ? [v.suggestedFix.hint] : []));
  throw new BuildFailure(
    'quality.gate',
    message,
    3,
    undefined,
    fixes.length > 0 ? fixes.join(' ') : undefined,
  );
};

export const serializeHooksDocument = (hooks?: HooksDocument): string | undefined =>
  hasHooksContent(hooks) ? json(hooks) : undefined;

export const appendHooksArtifact = (
  files: Artifact[],
  targetName: string,
  hooks?: HooksDocument | string,
): Artifact[] => {
  const serialized = typeof hooks === 'string' ? hooks : serializeHooksDocument(hooks);
  if (serialized) {
    files.push({ path: `${targetName}.hooks.json`, bytes: encodeUtf8(serialized) });
  }
  return files;
};

const isJsonRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Non-error export validation findings (an error finding already aborts the
 * export) become build warnings tagged with the delivery target, so the CLI
 * reports them and `--strict` can fail on them.
 */
const exportFindingDiagnostics = (
  targetName: string,
  findings: ExportBundle['findings'],
): FailureDiagnostic[] =>
  findings
    .filter((finding) => finding.severity !== 'error')
    .map((finding) => ({
      severity: 'warning' as const,
      code: finding.code,
      message: `Export "${targetName}" (${finding.path}): ${finding.message}`,
      ...(finding.fix !== undefined ? { hint: finding.fix } : {}),
    }));

export const collectBundleArtifacts = (
  bundle: Pick<ExportBundle, 'files' | 'findings'>,
  extractLineage: boolean,
  targetName: string,
  hooks?: HooksDocument,
): {
  readonly files: Artifact[];
  readonly lineageTemplate?: Record<string, unknown>;
  readonly diagnostics?: readonly FailureDiagnostic[];
} => {
  const files: Artifact[] = [];
  let lineageTemplate: Record<string, unknown> | undefined;
  for (const file of bundle.files) {
    if (file.kind === 'blob-copy') throw new BuildFailure('export.unresolved', file.path);
    if (extractLineage && file.path === 'ashfox-lineage.json' && file.kind === 'json') {
      const parsed: unknown = JSON.parse(file.text);
      if (isJsonRecord(parsed)) {
        lineageTemplate = parsed;
        continue;
      }
    }
    files.push({
      path: file.path,
      bytes: file.kind === 'binary' ? file.data : encodeUtf8(`${file.text}\n`),
    });
  }
  appendHooksArtifact(files, targetName, hooks);
  const diagnostics = exportFindingDiagnostics(targetName, bundle.findings);
  return { files, lineageTemplate, ...(diagnostics.length > 0 ? { diagnostics } : {}) };
};
