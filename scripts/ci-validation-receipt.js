"use strict";

// Only a same-repository pull request for this exact push may supply CI
// evidence. GitHub's jobs API binds the emitted tree to the workflow run.
// The checkout also rejects changes to CI or toolchain inputs before lookup.
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

function completeRun(run, head, now) {
  const age = now - Date.parse(run.created_at);
  return (
    run.path === ".github/workflows/ci.yml" &&
    run.event === "pull_request" &&
    run.status === "completed" &&
    run.conclusion === "success" &&
    run.run_attempt === 1 &&
    run.head_sha === head &&
    age >= 0 &&
    age <= MAX_AGE_MS
  );
}

function completeJobs(jobs, receipt) {
  const names = new Set(jobs.map((job) => job.name));
  const required = [
    "Classify validation scope",
    "Lint & Validate",
    "CLI",
    "Build",
    "Test Suite",
  ];
  for (const version of ["22.13.0", "24"]) {
    required.push(`Test (Node ${version})`);
    for (const shard of [1, 2])
      required.push(`E2E (Node ${version}, shard ${shard}/2)`);
  }
  return (
    names.size === jobs.length &&
    required.every((name) => names.has(name)) &&
    jobs.every(
      (job) =>
        job.conclusion === "success" && job.labels.includes("ubuntu-latest"),
    ) &&
    jobs
      .find((job) => job.name === "Test Suite")
      .steps.some(
        (step) => step.name === receipt && step.conclusion === "success",
      )
  );
}

async function coveredByPullRequest({
  github,
  context,
  tree,
  image,
  node,
  now = Date.now(),
}) {
  const { repo, sha, payload } = context;
  const repository = payload.repository.id;
  if (
    context.eventName !== "push" ||
    context.ref !== "refs/heads/main" ||
    payload.forced !== false ||
    payload.after !== sha ||
    !repository ||
    !/^[0-9]+(?:\.[0-9]+)+$/u.test(image) ||
    !/^v\d+\.\d+\.\d+$/u.test(node) ||
    ![tree, sha, payload.before].every((s) => /^[0-9a-f]{40}$/u.test(s))
  )
    return false;

  const { data: pulls } =
    await github.rest.repos.listPullRequestsAssociatedWithCommit({
      ...repo,
      commit_sha: sha,
    });
  const matches = pulls.filter(
    (pr) =>
      pr.merged_at &&
      pr.merge_commit_sha === sha &&
      pr.base.ref === "main" &&
      pr.base.repo.id === repository &&
      pr.head.repo?.id === repository &&
      /^[0-9a-f]{40}$/u.test(pr.head.sha),
  );
  if (matches.length !== 1) return false;
  const pr = matches[0];
  const { data } = await github.rest.actions.listWorkflowRuns({
    ...repo,
    workflow_id: "ci.yml",
    event: "pull_request",
    head_sha: pr.head.sha,
    per_page: 1,
  });
  const run = data.workflow_runs[0];
  if (
    !run ||
    !completeRun(run, pr.head.sha, now) ||
    run.head_repository?.id !== repository
  )
    return false;
  const { data: result } = await github.rest.actions.listJobsForWorkflowRun({
    ...repo,
    run_id: run.id,
    filter: "latest",
    per_page: 100,
  });
  return (
    result.jobs.length === result.total_count &&
    completeJobs(
      result.jobs,
      `Qualified ${tree} on ${payload.before} for PR ${pr.number} image ${image} node ${node}`,
    )
  );
}

module.exports = { coveredByPullRequest };
