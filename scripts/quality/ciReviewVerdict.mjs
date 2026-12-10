import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const WORKFLOW_PATH = ".github/workflows/ci.yml";
const VERDICT_WORKFLOW_PATH = ".github/workflows/review-verdict-label.yml";

/**
 * Reviewer verdict labels (#654): `review-verdict-label.yml` relays a trusted review verdict on
 * the live head to one of them, and the `ci.yml` review-reset step clears both together with
 * `ready-for-review` on every new head. Both workflows spell the names literally; this is the
 * one source `assertReviewLabels` holds them to.
 */
export const VERDICT_LABELS = Object.freeze({
  lgtm: "lgtm-ready",
  changesRequested: "changes-requested",
});

export const REVIEW_RESET_LABELS = Object.freeze([
  "ready-for-review",
  VERDICT_LABELS.lgtm,
  VERDICT_LABELS.changesRequested,
]);

/**
 * Reviewer verdict decision (#654 amendment 2): the relay script's marker block, pinned verbatim.
 * Changes Requested matches `/\[Reviewer:\s*Changes[\s_]+Requested\]/i` (space or underscore,
 * any letter case) and wins over LGTM; LGTM is the exact literal `[Reviewer: LGTM]`; a body with
 * neither marker leaves the labels unchanged. `verdictDecision` returns the block exactly as the
 * workflow runs it so the unit test can evaluate the real code.
 */
export const VERDICT_DECISION = Object.freeze([
  "const body = context.payload.review.body ?? '';",
  "const changesRequested = /\\[Reviewer:\\s*Changes[\\s_]+Requested\\]/i.test(body);",
  "const lgtm = body.includes('[Reviewer: LGTM]');",
  "if (!changesRequested && !lgtm) {",
  "  core.info('No reviewer verdict marker; labels unchanged.');",
  "  return;",
  "}",
  "const add = changesRequested ? VERDICT_LABELS.changesRequested : VERDICT_LABELS.lgtm;",
  "const remove = changesRequested ? VERDICT_LABELS.lgtm : VERDICT_LABELS.changesRequested;",
]);

const countOf = (text, needle) => text.split(needle).length - 1;

const jobBlocks = (workflow) => {
  const body = workflow.slice(workflow.search(/^jobs:\n/m));
  const headers = [...body.matchAll(/^ {2}([A-Za-z0-9_-]+):\n/gm)];
  return headers.map((header, index) => ({
    id: header[1],
    text: body.slice(header.index, headers[index + 1]?.index ?? body.length),
  }));
};

const VERDICT_SCRIPT_INDENT = "            ";
const indentScript = (lines) =>
  lines.map((line) => `${VERDICT_SCRIPT_INDENT}${line}\n`).join("");

/** The relay script's verdict decision block; fails unless it appears verbatim exactly once. */
export const verdictDecision = (verdictWorkflow) => {
  const block = indentScript(VERDICT_DECISION);
  if (countOf(verdictWorkflow, block) !== 1) {
    throw new Error(
      `${VERDICT_WORKFLOW_PATH}: the verdict marker decision must appear verbatim exactly once`,
    );
  }
  return VERDICT_DECISION.join("\n");
};

/** The verdict relay keeps its trigger, least privilege, guards, SHA pin and label names. */
const assertVerdictWorkflow = (verdictWorkflow) => {
  const fail = (reason) => {
    throw new Error(`${VERDICT_WORKFLOW_PATH}: ${reason}`);
  };
  const names = `const VERDICT_LABELS = Object.freeze({ lgtm: '${VERDICT_LABELS.lgtm}', changesRequested: '${VERDICT_LABELS.changesRequested}' });`;
  if (countOf(verdictWorkflow, names) !== 1)
    fail(`must declare ${names} exactly once`);
  for (const label of Object.values(VERDICT_LABELS)) {
    if (countOf(verdictWorkflow, `'${label}'`) !== 1)
      fail(`${label} must be named only in VERDICT_LABELS`);
  }
  if (
    !/^on:\n {2}pull_request_review:\n {4}types: \[submitted\]\n\n/m.test(
      verdictWorkflow,
    )
  ) {
    fail("must trigger on pull_request_review submitted only");
  }
  if (!/^permissions: \{\}$/m.test(verdictWorkflow))
    fail("top-level permissions must be {}");
  const jobs = jobBlocks(verdictWorkflow);
  if (jobs.length !== 1) fail("must define exactly one job");
  const job = jobs[0].text;
  if (!/^ {4}permissions:\n {6}pull-requests: write\n {4}steps:$/m.test(job)) {
    fail("the job may hold only pull-requests: write");
  }
  for (const guard of [
    "github.event.review.user.login == 'sigee-min' || github.event.review.user.login == 'nAhYUN22'",
    "github.event.pull_request.head.repo.full_name == github.repository",
    "github.event.review.commit_id == github.event.pull_request.head.sha",
  ]) {
    if (!job.includes(guard)) fail(`job condition must include ${guard}`);
  }
  if (
    !/^concurrency:\n {2}group: review-verdict-\$\{\{ github\.event\.pull_request\.number \}\}\n {2}cancel-in-progress: false$/m.test(
      verdictWorkflow,
    )
  ) {
    fail("must serialize per PR without cancelling");
  }
  const steps = [...job.matchAll(/^ {6}- /gm)];
  if (steps.length !== 1) fail("must run exactly one step");
  if (
    !/^ {8}uses: actions\/github-script@[0-9a-f]{40} # v\d+\.\d+\.\d+$/m.test(
      job,
    )
  ) {
    fail("the step must be actions/github-script pinned to a full commit SHA");
  }
  if (/^ +run:/m.test(job)) fail("no shell step may run");
  const script = job.slice(job.indexOf("script: |"));
  if (
    !script.includes("context.payload.review.body") ||
    script.includes("${{")
  ) {
    fail("the review body is read only from context.payload inside the script");
  }
  const decision = verdictDecision(verdictWorkflow);
  const markerCount = (text) => (text.match(/reviewer:/gi) ?? []).length;
  if (markerCount(script) !== markerCount(decision)) {
    fail("verdict markers may appear only in the verdict decision");
  }
  // GitHub emits no `labeled` event for a label already present: the opposite verdict is removed
  // tolerating only a 404, then a verdict label still on the PR is removed without any catch and
  // added again, so every verdict emits exactly one fresh `labeled` event.
  const relayTail = indentScript([
    "try {",
    "  await github.rest.issues.removeLabel({ owner, repo, issue_number, name: remove });",
    "  core.info(`Removed ${remove}`);",
    "} catch (error) {",
    "  if (error.status !== 404) throw error;",
    "  core.info(`${remove} already absent`);",
    "}",
    "const { data: current } = await github.rest.issues.listLabelsOnIssue({ owner, repo, issue_number, per_page: 100 });",
    "if (current.some((label) => label.name === add)) {",
    "  await github.rest.issues.removeLabel({ owner, repo, issue_number, name: add });",
    "  core.info(`Removed ${add} so the add below emits a fresh labeled event`);",
    "}",
    "await github.rest.issues.addLabels({ owner, repo, issue_number, labels: [add] });",
    "core.info(`Added ${add}`);",
  ]);
  if (!script.endsWith(relayTail)) {
    fail(
      "must end by removing the opposite verdict (404 only), re-firing a present verdict, then adding it",
    );
  }
  for (const call of [
    "removeLabel(",
    "addLabels(",
    "listLabelsOnIssue(",
    "catch (",
  ]) {
    if (countOf(script, call) !== countOf(relayTail, call))
      fail(`${call} may appear only in the relay tail`);
  }
  return { ...VERDICT_LABELS };
};

/**
 * Fails CI when the review-reset step stops clearing exactly `REVIEW_RESET_LABELS` (listed once)
 * or the verdict relay drifts from its trigger, least privilege, SHA pin, label names or the
 * rule that review text never reaches a shell or an expression.
 */
export const assertReviewLabels = (ciWorkflow, verdictWorkflow) => {
  const reset = jobBlocks(ciWorkflow).find((job) => job.id === "review-reset");
  if (!reset) throw new Error(`${WORKFLOW_PATH}: review-reset job is missing`);
  const loops = [...reset.text.matchAll(/^ +for label in ([^;\n]*); do$/gm)];
  if (loops.length !== 1) {
    throw new Error(
      `${WORKFLOW_PATH} review-reset: expected one \`for label in ...; do\` loop`,
    );
  }
  const listed = loops[0][1].trim().split(/\s+/);
  if (listed.join(" ") !== REVIEW_RESET_LABELS.join(" ")) {
    throw new Error(
      `${WORKFLOW_PATH} review-reset: resets [${listed.join(", ")}], expected [${REVIEW_RESET_LABELS.join(", ")}]`,
    );
  }
  for (const label of REVIEW_RESET_LABELS) {
    if (countOf(reset.text, label) !== 1) {
      throw new Error(
        `${WORKFLOW_PATH} review-reset: ${label} must be named exactly once`,
      );
    }
  }
  return { reset: listed, verdict: assertVerdictWorkflow(verdictWorkflow) };
};

const main = () => {
  const ciWorkflow = readFileSync(path.join(ROOT, WORKFLOW_PATH), "utf8");
  const verdictWorkflow = readFileSync(
    path.join(ROOT, VERDICT_WORKFLOW_PATH),
    "utf8",
  );
  assertReviewLabels(ciWorkflow, verdictWorkflow);
  console.log("Review verdict labels ok");
};

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) main();
