import assert from 'node:assert/strict';
import { test } from 'node:test';
import { releaseTarget, runPublication } from './verify-registry-publication.mjs';

const name = 'io.github.minipuft/claude-prompts-mcp';
const version = '5.1.1';
const pkg = { name: 'claude-prompts', mcpName: name, version };
function manifest(v) {
  return {
    name,
    version: v,
    packages: [
      {
        identifier: pkg.name,
        version: v,
        registryType: 'npm',
        registryBaseUrl: 'https://registry.npmjs.org',
      },
    ],
  };
}
const target = releaseTarget(manifest(version), pkg);
const lag = {
  status: 1,
  stderr: `Error: publish failed: server returned status 400: {"title":"Bad Request","status":400,"detail":"Failed to publish server","errors":[{"message":"registry validation failed for package 0 (claude-prompts): NPM package 'claude-prompts' exists, but version '5.1.1' was not found (status: 404). A newly published release can take a moment to appear on the registry. Wait and retry, or publish version '5.1.1' before registering it"}]}`,
};

function fixture(options = {}) {
  const state = {
    exact: null,
    latest: '4.0.1',
    npm: pkg,
    npmLatest: pkg,
    attempts: 0,
    waits: [],
    ...options,
  };
  const fetchRecord = async (url) => {
    const selector = url.endsWith('/latest') ? 'latest' : 'exact';
    let body;
    if (url.startsWith('https://registry.npmjs.org/claude-prompts/')) {
      body = selector === 'latest' ? state.npmLatest : state.npm;
    } else {
      assert.equal(
        url,
        'https://registry.modelcontextprotocol.io/v0.1/servers/io.github.minipuft%2Fclaude-prompts-mcp/versions/' +
          (selector === 'latest' ? 'latest' : version)
      );
      const v = state[selector];
      body = v && {
        server: manifest(v),
        _meta: {
          'io.modelcontextprotocol.registry/official': {
            status: 'active',
            isLatest: v === state.latest,
          },
        },
      };
    }
    return body ? globalThis.Response.json(body) : new globalThis.Response(null, { status: 404 });
  };
  const sleep = async (delay) => {
    state.waits.push(delay);
    state.onWait?.(state);
  };
  const publish = () => {
    state.attempts++;
    return state.result ?? { status: 0 };
  };
  return { state, run: (mode) => runPublication(mode, target, { fetchRecord, sleep, publish }) };
}

test('reject inconsistent release identifiers, package versions and trigger tags', () => {
  assert.throws(() => releaseTarget(manifest(version), { ...pkg, mcpName: 'wrong' }), /mcpName/);
  assert.throws(() => releaseTarget(manifest(version), { ...pkg, name: 'wrong' }), /package name/);
  assert.throws(
    () => releaseTarget(manifest(version), { ...pkg, version: '5.1.0' }),
    /release version/
  );
  assert.throws(() => releaseTarget(manifest(version), pkg, 'v5.1.0'), /release tag/);
});

test('exact presence skips publication even before latest catches up', async () => {
  const { run, state } = fixture({
    exact: version,
    onWait: (s) => {
      s.latest = version;
    },
  });
  assert.equal(await run('precheck'), false);
  await run('publish');
  await run('verify');
  assert.equal(state.attempts, 0);
  assert.deepEqual(state.waits, [30000]);
});

test('npm 404 then visible, validator 404 then success, independent exact and latest verification', async () => {
  const { run, state } = fixture({
    npm: null,
    result: lag,
    onWait: (s) => {
      s.npm = pkg;
      if (s.attempts) s.result = null;
    },
  });
  assert.equal(await run('precheck'), true);
  await run('publish');
  assert.equal(state.attempts, 2);
  assert.deepEqual(state.waits, [15000, 30000]);
  state.latest = version;
  await assert.rejects(run('verify'), /converge/);
  state.exact = version;
  await run('verify');
});

test('npm readiness and Registry validation both expire', async () => {
  const { run, state } = fixture({ npm: null, result: lag });
  await assert.rejects(run('precheck'), /did not become visible/);
  assert.equal(state.waits.length, 60);
  state.npm = pkg;
  await assert.rejects(run('publish'), /still cannot see/);
  assert.equal(state.attempts, 16);
});

test('refuse a stale publication, mismatched record or wrong npm identity before writing', async () => {
  for (const options of [
    { latest: '5.1.10' },
    { exact: '5.1.0' },
    { npmLatest: { ...pkg, version: '5.2.0' } },
    { npm: { ...pkg, mcpName: 'other' } },
    { npm: { ...pkg, version: '4.0.1' } },
  ]) {
    const { run, state } = fixture(options);
    await assert.rejects(run('publish'), /Unexpected|stale/);
    assert.equal(state.attempts, 0);
  }
});

test('network and HTTP errors fail on first request', async () => {
  for (const fetchRecord of [
    async () => {
      throw new Error('offline');
    },
    async () => new globalThis.Response(null, { status: 503 }),
  ]) {
    await assert.rejects(runPublication('precheck', target, { fetchRecord }), /offline|503/);
  }
});

test('reject an unrelated or inactive Registry record and an unflagged latest result', async () => {
  for (const change of [
    { name: 'other' },
    { status: 'deprecated' },
    { isLatest: false },
    { identifier: 'another-package' },
    { packageVersion: '4.0.1' },
  ]) {
    const server = manifest(version);
    server.name = change.name ?? name;
    server.packages[0].identifier = change.identifier ?? pkg.name;
    server.packages[0].version = change.packageVersion ?? version;
    const fetchRecord = async () =>
      globalThis.Response.json({
        server,
        _meta: {
          'io.modelcontextprotocol.registry/official': {
            status: change.status ?? 'active',
            isLatest: change.isLatest ?? true,
          },
        },
      });
    await assert.rejects(runPublication('verify', target, { fetchRecord }), /Unexpected/);
  }
});

test('do not retry unrelated errors, another package, another version or a generic 404', async () => {
  for (const stderr of [
    '403 unauthorized',
    '404 not found',
    lag.stderr.replaceAll('claude-prompts', 'other'),
    lag.stderr.replaceAll(version, '5.1.0'),
    lag.stderr.replace('status 400', 'status 500'),
    lag.stderr.replace('Failed to publish server', 'Validation failed elsewhere'),
    lag.stderr.replace(']}', ',{"message":"unrelated error"}]}'),
  ]) {
    const { run, state } = fixture({ result: { status: 1, stderr } });
    await assert.rejects(run('publish'), /Publisher failed/);
    assert.equal(state.attempts, 1);
    assert.deepEqual(state.waits, []);
  }
});

test('a concurrent publication during a cache delay prevents a second write', async () => {
  const { run, state } = fixture({
    result: lag,
    onWait: (s) => {
      s.exact = version;
    },
  });
  await run('publish');
  assert.equal(state.attempts, 1);
});
