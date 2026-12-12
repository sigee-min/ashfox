'use strict';

const path = require('node:path');
const { createWorkspaceContext } = require('./workspaceContext');
const { repositoryPolicyViolations } = require('./repositoryPolicyGate');
const { assertSourcePatternRegistryMatches, sourcePatternFindings } = require('./patterns');
const { check: checkVocabulary } = require('./engineVocabulary');

const repoRoot = path.resolve(__dirname, '..', '..');

const runPatternsVisitor = (ctx) => {
  const manifest = ctx.manifest();
  const repositoryViolations = repositoryPolicyViolations(ctx.repoRoot, manifest.architecture);
  if (repositoryViolations.length > 0) throw new Error(repositoryViolations[0]);

  const sourcePolicies = manifest.quality.forbiddenSourcePatterns;
  assertSourcePatternRegistryMatches(sourcePolicies);
  const files = ctx.sourceFiles();
  const findings = [];
  for (const filePath of files) {
    const rel = path.relative(ctx.repoRoot, filePath).replace(/\\/g, '/');
    findings.push(
      ...sourcePatternFindings(filePath, rel, ctx.readSource(filePath), sourcePolicies),
    );
  }
  return findings;
};

const main = () => {
  const findings = runPatternsVisitor(createWorkspaceContext(repoRoot));
  const vocabulary = checkVocabulary();
  if (findings.length || vocabulary.length) {
    console.error('ashfox quality gate failed. Violations:');
    for (const error of vocabulary) console.error(error);
    for (const finding of findings) {
      console.error(`- ${finding.rule}: ${finding.file}:${finding.line} :: ` + finding.snippet);
    }
    process.exitCode = 1;
    return;
  }
  console.log('ashfox quality gate ok');
};

if (require.main === module) main();
