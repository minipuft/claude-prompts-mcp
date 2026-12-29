#!/usr/bin/env node

/** Publication checks use the Registry's per-version records. Search order is unspecified. */
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

const npmBase = 'https://registry.npmjs.org';
const registryBase = 'https://registry.modelcontextprotocol.io/v0.1/servers';
const official = 'io.modelcontextprotocol.registry/official';

function requireMatch(actual, expected, field) {
  if (!expected || actual !== expected)
    throw new Error(`Unexpected ${field}: ${actual}, expected ${expected}`);
}

function checkPackage(server, name, version) {
  requireMatch(server?.packages?.length, 1, 'package count');
  const pkg = server.packages[0];
  requireMatch(pkg.registryType, 'npm', 'registry');
  requireMatch(pkg.registryBaseUrl, npmBase, 'npm URL');
  requireMatch(pkg.identifier, name, 'package name');
  requireMatch(pkg.version, version, 'package version');
}

function checkVersion(version, target) {
  // This workflow publishes stable npm releases. Do not guess at the order of other tags.
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`Invalid release version: ${version}`);
  }
  if (version.localeCompare(target, 'en', { numeric: true }) > 0) {
    throw new Error(`Refusing stale release ${target}, latest is ${version}`);
  }
}

export function releaseTarget(server, pkg, branch = '') {
  const { name, version } = server;
  checkVersion(version, version);
  requireMatch(name, pkg.mcpName, 'mcpName');
  requireMatch(version, pkg.version, 'release version');
  if (/^v\d/.test(branch)) requireMatch(branch, `v${version}`, 'release tag');
  checkPackage(server, pkg.name, version);
  return { name, version, packageName: pkg.name };
}

async function getRecord(fetchRecord, url) {
  const response = await fetchRecord(url, {
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
  });
  if (response.status === 404) return null;
  if (response.status !== 200) throw new Error(`GET ${url} returned ${response.status}`);
  const record = await response.json();
  if (!record) throw new Error(`Empty record at ${url}`);
  return record;
}

async function readListing(target, fetchRecord, selector) {
  const url = `${registryBase}/${encodeURIComponent(target.name)}/versions/${selector}`;
  const record = await getRecord(fetchRecord, url);
  if (!record) return null;
  const { server, _meta } = record;
  requireMatch(server?.name, target.name, 'server name');
  checkVersion(server.version, target.version);
  checkPackage(server, target.packageName, server.version);
  requireMatch(_meta?.[official]?.status, 'active', 'listing status');
  if (selector === 'latest') requireMatch(_meta[official].isLatest, true, 'latest flag');
  else requireMatch(server.version, selector, 'exact version');
  return server.version;
}

async function listingState(target, fetchRecord) {
  const exact = await readListing(target, fetchRecord, target.version);
  const latest = await readListing(target, fetchRecord, 'latest');
  if (exact && latest === target.version) return 'verified';
  return exact || latest === target.version ? 'propagating' : 'absent';
}

async function npmReady(target, fetchRecord) {
  const base = `${npmBase}/${encodeURIComponent(target.packageName)}`;
  for (const selector of [target.version, 'latest']) {
    const pkg = await getRecord(fetchRecord, `${base}/${selector}`);
    if (!pkg) return false;
    requireMatch(pkg.name, target.packageName, 'npm package');
    requireMatch(pkg.mcpName, target.name, 'npm mcpName');
    checkVersion(pkg.version, target.version);
    if (selector === 'latest' && pkg.version !== target.version) return false;
    requireMatch(pkg.version, target.version, 'npm version');
  }
  return true;
}

// A Registry-side npm cache can still return 404 after our own npm lookup succeeded.
// Retry only the single package/version diagnostic returned by mcp-publisher v1.8.1.
function isPropagationError(stderr, target) {
  const prefix = 'Error: publish failed: server returned status 400: ';
  if (!stderr.trim().startsWith(prefix)) return false;
  let report;
  try {
    report = JSON.parse(stderr.trim().slice(prefix.length));
  } catch {
    return false;
  }
  const { packageName, version } = target;
  const message = `registry validation failed for package 0 (${packageName}): NPM package '${packageName}' exists, but version '${version}' was not found (status: 404).`;
  return (
    report?.status === 400 &&
    report.detail === 'Failed to publish server' &&
    Array.isArray(report.errors) &&
    report.errors.length === 1 &&
    typeof report.errors[0]?.message === 'string' &&
    report.errors[0].message.startsWith(message)
  );
}

async function poll(check, attempts, delay, sleep, failure) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (await check()) return;
    if (attempt < attempts) await sleep(delay);
  }
  throw new Error(failure);
}

function publishServer() {
  const result = spawnSync('/usr/local/bin/mcp-publisher', ['publish'], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (result.error) throw result.error;
  return result;
}

export async function runPublication(
  mode,
  target,
  { fetchRecord = fetch, sleep = wait, publish = publishServer } = {}
) {
  const state = () => listingState(target, fetchRecord);
  if (mode === 'verify') {
    await poll(
      async () => (await state()) === 'verified',
      8,
      30_000,
      sleep,
      'Exact and latest Registry records did not converge'
    );
    return;
  }
  if (mode !== 'precheck' && mode !== 'publish')
    throw new Error('Expected precheck, publish or verify');
  if ((await state()) !== 'absent') return false;
  if (mode === 'precheck') {
    await poll(
      () => npmReady(target, fetchRecord),
      61,
      15_000,
      sleep,
      'npm release did not become visible'
    );
    return (await state()) === 'absent';
  }

  await poll(
    async () => {
      if (!(await npmReady(target, fetchRecord)))
        throw new Error('npm release no longer available');
      if ((await state()) !== 'absent') return true;
      const result = publish();
      if (result.status === 0) return true;
      if (!isPropagationError(result.stderr, target))
        throw new Error(`Publisher failed: ${result.stderr}`);
      console.log('Registry validator has not seen the npm release yet');
      return false;
    },
    16,
    30_000,
    sleep,
    'Registry validator still cannot see the npm release'
  );
}

if (import.meta.main) {
  const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
  const target = releaseTarget(
    read('server.json'),
    read('server/package.json'),
    process.env.HEAD_BRANCH
  );
  const mode = process.argv[2];
  const publish = await runPublication(mode, target);
  if (mode === 'precheck' && process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `publish=${publish}\n`);
  }
  console.log(
    `${target.name}@${target.version} ${mode} succeeded` +
      (mode === 'precheck' ? `, publish=${publish}` : '')
  );
}
