import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from '@jest/globals';
import { parseYamlOrThrow } from '../../../src/shared/utils/yaml/yaml-parser.js';

const require = createRequire(import.meta.url);
const { classifyGitDiff } = require('../../../../scripts/classify-validation-scope.js');
const { coveredByPullRequest } = require('../../../../scripts/ci-validation-receipt.js');
const file = new URL('../../../../.github/workflows/ci.yml', import.meta.url);
type Job = {
  if?: string;
  name: string;
  strategy?: { matrix: { node: string[]; shard?: number[] } };
  steps: Array<{ name: string; if?: string; run?: string }>;
};
const { on, jobs } = parseYamlOrThrow<{
  on: { pull_request: { types: string[] } };
  jobs: Record<string, Job>;
}>(readFileSync(file, 'utf8'));

const record = (file: string, modes = '100644 100644', status = 'M') =>
  `:${modes} abc def ${status}\0${file}\0`;

describe('CI routing', () => {
  it('keeps both ends of moves, type changes and unknown hook files out of the safe lanes', () => {
    const docs = record('docs/example.md');
    expect(classifyGitDiff(docs, true).scope).toBe('docs');
    expect(classifyGitDiff(docs + record('hooks/task.py', '100755 100755'), false).scope).toBe(
      'hooks'
    );
    const executable = record('README.md', '100755 100755');
    expect(classifyGitDiff(executable, false)).toMatchObject({
      scope: 'full',
      reason: expect.stringContaining('executable'),
    });
    for (const raw of [
      '',
      docs + record('src/api.ts', '100644 000000', 'D'),
      record('docs/name.md', '100644 120000', 'T'),
      record('hooks/build.cjs'),
      record('plans/a\nREADME.md'),
      record(' README.md'),
      docs.slice(0, -1),
    ]) {
      expect(classifyGitDiff(raw, false).scope).toBe('full');
      expect(classifyGitDiff(raw, true).scope).toBe('deferred');
    }
    expect(jobs['classify']!.steps.find((s) => s.name === 'Classify changed paths')!.run).toContain(
      'git diff --raw --no-renames -z'
    );
  });

  it('installs the server packages on the hooks route, before the hook tests run', () => {
    const names = jobs['lint']!.steps.map((step) => step.name);
    const install = names.indexOf('Install dependencies');
    const hookTests = jobs['lint']!.steps[names.indexOf('Validate Python hooks')]!;
    expect(hookTests.run).toContain('validate:python');
    // test_ts_parity.py imports the server's parser, so it cannot run without them.
    expect(jobs['lint']!.steps[install]!.if).toContain("scope == 'hooks'");
    expect(install).toBeGreaterThanOrEqual(0);
    expect(install).toBeLessThan(names.indexOf('Validate Python hooks'));
  });

  it('reroutes on ready and never certifies a deferred or incomplete candidate', () => {
    expect(on.pull_request.types).toEqual(
      expect.arrayContaining([
        'opened',
        'reopened',
        'synchronize',
        'ready_for_review',
        'converted_to_draft',
      ])
    );
    for (const id of ['lint', 'build', 'cli', 'pr-summary']) {
      expect(jobs[id]!.if).toContain("scope != 'deferred'");
    }
    const step = jobs['test-suite']!.steps[0]!.run!;
    function check(scope: string, test: string, e2e: string) {
      const shell = step
        .replaceAll('${{ needs.classify.result }}', 'success')
        .replaceAll('${{ needs.classify.outputs.scope }}', scope)
        .replaceAll('${{ needs.test.result }}', test)
        .replaceAll('${{ needs.e2e.result }}', e2e);
      return spawnSync('bash', ['-ec', shell]).status;
    }
    expect(check('docs', 'skipped', 'skipped')).toBe(0);
    expect(check('hooks', 'skipped', 'skipped')).toBe(0);
    expect(check('full', 'success', 'success')).toBe(0);
    expect(check('full', 'success', 'skipped')).toBe(1);
    expect(check('full', 'failure', 'success')).toBe(1);
    expect(check('deferred', 'skipped', 'skipped')).toBe(1);
    expect(check('', 'skipped', 'skipped')).toBe(1);
  });
});

function evidence() {
  const tree = 'a'.repeat(40),
    before = 'b'.repeat(40),
    sha = 'c'.repeat(40),
    head = 'd'.repeat(40);
  const context = {
    eventName: 'push',
    ref: 'refs/heads/main',
    sha,
    repo: { owner: 'me', repo: 'demo' },
    payload: { before, after: sha, repository: { id: 1 }, forced: false },
  };
  const now = Date.now();
  const pr = {
    number: 9,
    merged_at: new Date(now).toISOString(),
    merge_commit_sha: sha,
    base: { ref: 'main', repo: { id: 1 } },
    head: { repo: { id: 1 }, sha: head },
  };
  const run = {
    id: 11,
    path: '.github/workflows/ci.yml',
    event: 'pull_request',
    head_sha: head,
    head_repository: { id: 1 },
    run_attempt: 1,
    created_at: new Date(now).toISOString(),
    status: 'completed',
    conclusion: 'success',
  };
  const image = '20261215.1.0';
  const node = 'v24.15.0';
  const receipt = jobs['test-suite']!.steps.find((s) => s.name.startsWith('Qualified '))!
    .name.replace('${{ needs.classify.outputs.tree }}', tree)
    .replace('${{ needs.classify.outputs.image }}', image)
    .replace('${{ needs.classify.outputs.node }}', node)
    .replace('${{ github.event.pull_request.base.sha }}', before)
    .replace('${{ github.event.pull_request.number }}', '9');
  const names = ['classify', 'lint', 'cli', 'build', 'test-suite'].map((id) => jobs[id]!.name);
  for (const job of [jobs['test']!, jobs['e2e']!]) {
    const matrix = job.strategy!.matrix;
    for (const version of matrix.node) {
      for (const shard of matrix.shard ?? [0]) {
        names.push(
          job.name
            .replace('${{ matrix.node }}', version)
            .replace('${{ matrix.shard }}', String(shard))
        );
      }
    }
  }
  const rows = names.map((name) => ({
    name,
    labels: ['ubuntu-latest'],
    conclusion: 'success',
    steps: name === 'Test Suite' ? [{ name: receipt, conclusion: 'success' }] : [],
  }));
  const pulls = [pr];
  const github = {
    rest: {
      repos: { listPullRequestsAssociatedWithCommit: async () => ({ data: pulls }) },
      actions: {
        listWorkflowRuns: async () => ({ data: { workflow_runs: [run] } }),
        listJobsForWorkflowRun: async () => ({ data: { jobs: rows, total_count: rows.length } }),
      },
    },
  };
  return { github, context, now, tree, rows, pr, run, pulls, image, node };
}

it('reuses only a complete PR qualification on the exact base, tree and runner policy', async () => {
  await expect(coveredByPullRequest(evidence())).resolves.toBe(true);
  const invalidate: Array<(e: ReturnType<typeof evidence>) => void> = [
    (e) => e.pulls.pop(),
    (e) => e.pr.head.repo.id++,
    (e) => (e.context.payload.forced = true),
    (e) => (e.pr.merge_commit_sha = e.tree),
    (e) => (e.context.payload.before = e.tree),
    (e) => (e.tree = e.context.sha),
    (e) => (e.image = 'unknown'),
    (e) => (e.image = '20261215.2.0'),
    (e) => (e.node = 'v24.15.1'),
    (e) =>
      (e.rows.find((r) => r.name === 'Test Suite')!.steps[0]!.name =
        `Qualified ${e.tree} on ${e.context.payload.before} for PR 9`),
    (e) => (e.run.path = 'other.yml'),
    (e) => e.run.run_attempt++,
    (e) => (e.run.conclusion = 'failure'),
    (e) => (e.now += 86_400_001),
    (e) => e.rows.pop(),
    (e) => (e.rows.find((r) => r.name === 'CLI')!.conclusion = 'skipped'),
    (e) => (e.rows[0]!.labels = ['self-hosted']),
  ];
  for (const change of invalidate) {
    const e = evidence();
    change(e);
    await expect(coveredByPullRequest(e)).resolves.toBe(false);
  }
});
