import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  REVIEW_RESET_LABELS,
  VERDICT_DECISION,
  VERDICT_LABELS,
  assertReviewLabels,
  verdictDecision,
} from "./ciReviewVerdict.mjs";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const workflow = readFileSync(
  path.join(ROOT, ".github/workflows/ci.yml"),
  "utf8",
);
const verdictWorkflow = readFileSync(
  path.join(ROOT, ".github/workflows/review-verdict-label.yml"),
  "utf8",
);

// #654: the review-reset step clears ready-for-review and both reviewer verdicts, named once,
// and the verdict relay uses the same names under its trigger, privilege and injection rules.
assert.deepEqual(REVIEW_RESET_LABELS, [
  "ready-for-review",
  "lgtm-ready",
  "changes-requested",
]);
assert.deepEqual(VERDICT_LABELS, {
  lgtm: "lgtm-ready",
  changesRequested: "changes-requested",
});
assert.deepEqual(assertReviewLabels(workflow, verdictWorkflow), {
  reset: [...REVIEW_RESET_LABELS],
  verdict: { ...VERDICT_LABELS },
});
const resetLoop =
  "for label in ready-for-review lgtm-ready changes-requested; do";
assert.ok(workflow.includes(resetLoop));
const ciDrift = (from, to, pattern) =>
  assert.throws(
    () => assertReviewLabels(workflow.replace(from, to), verdictWorkflow),
    pattern,
  );
ciDrift(
  resetLoop,
  "for label in ready-for-review lgtm-ready; do",
  /resets \[ready-for-review, lgtm-ready\]/,
);
ciDrift(
  resetLoop,
  "for label in ready-for-review changes-requested lgtm-ready; do",
  /expected \[/,
);
ciDrift(
  resetLoop,
  `${resetLoop}\n          for label in x; do`,
  /expected one/,
);
ciDrift(
  'echo "Removed $label"',
  'echo "Removed lgtm-ready"',
  /lgtm-ready must be named exactly once/,
);
ciDrift(
  "  review-reset:\n",
  "  review-clear:\n",
  /review-reset job is missing/,
);

const verdictDrift = (from, to, pattern) => {
  assert.ok(verdictWorkflow.includes(from), `fixture anchor present: ${from}`);
  assert.throws(
    () => assertReviewLabels(workflow, verdictWorkflow.replace(from, to)),
    pattern,
  );
};
verdictDrift("lgtm: 'lgtm-ready'", "lgtm: 'lgtm'", /must declare/);
verdictDrift(
  "const remove = changesRequested",
  "const extra = 'changes-requested';\n            const remove = changesRequested",
  /changes-requested must be named only in VERDICT_LABELS/,
);
verdictDrift(
  "types: [submitted]",
  "types: [submitted, edited]",
  /pull_request_review submitted only/,
);
verdictDrift(
  "permissions: {}",
  "permissions:\n  contents: read",
  /top-level permissions/,
);
verdictDrift(
  "      pull-requests: write\n",
  "      pull-requests: write\n      issues: write\n",
  /only pull-requests: write/,
);
verdictDrift(
  "github.event.review.user.login == 'nAhYUN22'",
  "github.event.review.user.login != ''",
  /user\.login/,
);
verdictDrift(
  "github.event.pull_request.head.repo.full_name == github.repository",
  "true",
  /full_name/,
);
verdictDrift(
  "github.event.review.commit_id == github.event.pull_request.head.sha",
  "true",
  /commit_id/,
);
verdictDrift(
  "cancel-in-progress: false",
  "cancel-in-progress: true",
  /serialize per PR/,
);
verdictDrift(
  /@[0-9a-f]{40} #/.exec(verdictWorkflow)[0],
  "@v9 #",
  /pinned to a full commit SHA/,
);
verdictDrift(
  "      - name: Relay reviewer verdict to labels\n",
  '      - run: echo "${{ github.event.review.body }}"\n      - name: Relay reviewer verdict to labels\n',
  /exactly one step/,
);
verdictDrift(
  "context.payload.review.body ?? ''",
  "'${{ github.event.review.body }}'",
  /read only from context\.payload/,
);
// The same verdict label is removed and added again so a repeat verdict re-fires `labeled`; only
// the opposite-label removal may swallow a 404.
const refire = "if (current.some((label) => label.name === add)) {";
verdictDrift(refire, "if (false) {", /re-firing a present verdict/);
verdictDrift(
  "              await github.rest.issues.removeLabel({ owner, repo, issue_number, name: add });\n",
  "",
  /re-firing a present verdict/,
);
verdictDrift(
  "              await github.rest.issues.removeLabel({ owner, repo, issue_number, name: add });\n",
  "              await github.rest.issues.removeLabel({ owner, repo, issue_number, name: add }).catch(() => {});\n",
  /re-firing a present verdict/,
);
verdictDrift(
  "const { owner, repo } = context.repo;",
  "const { owner, repo } = context.repo;\n            try { await github.rest.issues.removeLabel({ owner, repo, issue_number: 0, name: add }); } catch (error) {}",
  /removeLabel\( may appear only in the relay tail/,
);
verdictDrift(
  "await github.rest.issues.addLabels({ owner, repo, issue_number, labels: [add] });\n",
  "await github.rest.issues.addLabels({ owner, repo, issue_number, labels: [add] });\n            await github.rest.issues.removeLabel({ owner, repo, issue_number, name: add });\n",
  /re-firing a present verdict/,
);

// #654 amendment 2: evaluate the relay's real verdict decision block on review bodies.
// Changes Requested matches with a space or underscore in any letter case and wins over LGTM;
// LGTM is the exact literal; a body without a marker relays nothing.
const decide = new Function(
  "context",
  "core",
  "VERDICT_LABELS",
  `${verdictDecision(verdictWorkflow)}\nreturn { add, remove };`,
);
const verdictFor = (body) =>
  decide({ payload: { review: { body } } }, { info: () => {} }, VERDICT_LABELS);
const CHANGES = { add: "changes-requested", remove: "lgtm-ready" };
const LGTM = { add: "lgtm-ready", remove: "changes-requested" };
for (const [body, expected] of [
  ["[Reviewer: Changes Requested]", CHANGES],
  ["[Reviewer: CHANGES_REQUESTED]", CHANGES],
  ["[reviewer: changes_requested]", CHANGES],
  ["Needs work.\n[REVIEWER:changes  requested] see threads", CHANGES],
  ["[Reviewer: LGTM]\n[Reviewer: CHANGES_REQUESTED]", CHANGES],
  ["[Reviewer: LGTM] then [Reviewer: Changes Requested]", CHANGES],
  ["Ship it. [Reviewer: LGTM]", LGTM],
  ["[Reviewer: Changes]", undefined],
  ["[Reviewer: ChangesRequested]", undefined],
  ["[Reviewer: Changes-Requested]", undefined],
  ["[Reviewer: LGTM!]", undefined],
  ["[reviewer: lgtm]", undefined],
  ["", undefined],
  [null, undefined],
]) {
  assert.deepEqual(
    verdictFor(body),
    expected,
    `verdict for ${JSON.stringify(body)}`,
  );
}
assert.equal(
  VERDICT_DECISION[1],
  "const changesRequested = /\\[Reviewer:\\s*Changes[\\s_]+Requested\\]/i.test(body);",
);
verdictDrift(
  "/\\[Reviewer:\\s*Changes[\\s_]+Requested\\]/i",
  "/\\[Reviewer:\\s*Changes[\\s_]+Requested\\]/",
  /verdict marker decision must appear verbatim/,
);
verdictDrift(
  "body.includes('[Reviewer: LGTM]')",
  "/\\[Reviewer:\\s*LGTM\\]/i.test(body)",
  /verdict marker decision must appear verbatim/,
);
verdictDrift(
  "const add = changesRequested ?",
  "const add = lgtm ?",
  /verdict marker decision must appear verbatim/,
);
verdictDrift(
  "const { owner, repo } = context.repo;",
  "const { owner, repo } = context.repo;\n            if (body.includes('[Reviewer: Approve]')) return;",
  /verdict markers may appear only in the verdict decision/,
);

console.log("ciReviewVerdict tests ok");
