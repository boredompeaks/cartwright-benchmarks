#!/usr/bin/env node
/**
 * Adapter conformance CLI.
 *
 * Mock/static mode (default, no stack):
 *
 *   node harness/cli/conformance.js --all
 *   node harness/cli/conformance.js --platform cartwright
 *   node harness/cli/conformance.js --all --exercise --json
 *   node harness/cli/conformance.js --mock
 *
 * Loads adapters in Node, never deploys a stack and never sends load. Direct
 * HTTP transports are not exercised because a mock cannot intercept sockets;
 * the shared contract checks still run on the adapter source, capabilities,
 * fixtures and oracle/invariant files.
 *
 * Live mode (orchestrator only; stack already up and seeded):
 *
 *   node harness/cli/conformance.js --platform cartwright --live
 *   node harness/cli/conformance.js --platform cartwright --live --base-url http://127.0.0.1:8080
 *
 * Live mode spawns adapters/<platform>/conformance-live.js with the current
 * environment (read .env yourself or use node --env-file) and returns its exit
 * code. It never prints adapter secrets.
 */

import { readFileSync, readdirSync, existsSync, mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { checkAdapter } from '../src/conformance.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../..');
const ADAPTERS = resolve(REPO, 'adapters');
const require = createRequire(import.meta.url);

function parseArgs(argv) {
  const args = {
    all: false, json: false, exercise: false, platform: null, strict: false, live: false, baseUrl: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--all') args.all = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--exercise') args.exercise = true;
    else if (arg === '--strict') args.strict = true;
    else if (arg === '--live') args.live = true;
    else if (arg === '--base-url') args.baseUrl = argv[++index];
    else if (arg === '--mock') { /* mock is the only non-live mode */ }
    else if (arg === '--platform') args.platform = argv[++index];
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function discoverPlatforms() {
  if (!existsSync(ADAPTERS)) return [];
  return readdirSync(ADAPTERS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(ADAPTERS, entry.name, 'adapter.js')))
    .map((entry) => entry.name)
    .sort();
}

function looksEsm(source) {
  return /^\s*(?:import|export)\s/m.test(source) && !/module\.exports/.test(source);
}

async function loadAdapter(platform) {
  const dir = join(ADAPTERS, platform);
  const adapterPath = join(dir, 'adapter.js');
  const source = readFileSync(adapterPath, 'utf8');
  let module;
  let tempDir = null;
  if (looksEsm(source)) {
    // Node treats .js without a package.json "type" as CommonJS. Copy to a
    // temporary .mjs module so ESM adapters load without editing the adapter.
    tempDir = mkdtempSync(join(tmpdir(), `bench-conformance-${platform}-`));
    const target = join(tempDir, 'adapter.mjs');
    copyFileSync(adapterPath, target);
    for (const auxiliary of ['capabilities.json', 'invariants.sql']) {
      if (existsSync(join(dir, auxiliary))) copyFileSync(join(dir, auxiliary), join(tempDir, auxiliary));
    }
    module = await import(pathToFileURL(target).href);
  } else {
    module = require(adapterPath);
  }
  const manifestPath = join(dir, 'capabilities.json');
  const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : null;
  return { module, manifest, source, tempDir };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('usage: node harness/cli/conformance.js (--all | --platform NAME) [--exercise] [--strict] [--json]');
    console.log('       node harness/cli/conformance.js --platform NAME --live [--base-url URL]');
    return 0;
  }
  const platforms = args.all ? discoverPlatforms() : args.platform ? [args.platform] : ['mock'];
  if (args.live) {
    const platform = args.platform || (platforms.length === 1 ? platforms[0] : null);
    if (!platform) {
      console.error('conformance --live requires --platform NAME (one platform at a time)');
      return 1;
    }
    const script = join(ADAPTERS, platform, 'conformance-live.js');
    if (!existsSync(script)) {
      console.error(`conformance: ${platform} has no live script (${script})`);
      return 1;
    }
    const extra = args.baseUrl ? ['--base-url', String(args.baseUrl)] : [];
    const res = spawnSync(process.execPath, [script, ...extra], {
      stdio: 'inherit',
      env: process.env,
    });
    return res.status === null ? 1 : res.status;
  }
  const reports = [];
  for (const platform of platforms) {
    if (platform === 'mock') {
      reports.push(await checkAdapter({ platform: 'mock', exercise: true }));
      continue;
    }
    let loaded = null;
    try {
      loaded = await loadAdapter(platform);
      const report = await checkAdapter({
        platform,
        module: loaded.module,
        manifest: loaded.manifest,
        source: loaded.source,
        exercise: args.exercise,
        adapterDir: join(ADAPTERS, platform),
      });
      reports.push(report);
    } catch (error) {
      reports.push({
        platform,
        ok: false,
        checks: [{ id: 'module-load', status: 'fail', detail: String(error.message || error) }],
        summary: { fail: 1 },
      });
    } finally {
      if (loaded?.tempDir) rmSync(loaded.tempDir, { recursive: true, force: true });
    }
  }

  if (args.json) {
    console.log(JSON.stringify({ mode: 'mock', reports }, null, 2));
  } else {
    console.log('adapter conformance (mock mode, no stack, no load)');
    for (const report of reports) {
      console.log(`\n${report.platform}: ${report.ok ? 'OK' : 'FAILED'} ${JSON.stringify(report.summary || {})}`);
      for (const entry of report.checks) {
        console.log(`  [${entry.status}] ${entry.id}: ${entry.detail}`);
      }
      if (report.tagging?.total) {
        console.log(`  tagging: ${report.tagging.total} requests, complete=${report.tagging.complete}`);
      }
    }
  }
  const failed = reports.filter((report) => !report.ok || (args.strict && report.summary?.warn));
  return failed.length ? 1 : 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`conformance: ${error.message}`);
  process.exitCode = 1;
}
