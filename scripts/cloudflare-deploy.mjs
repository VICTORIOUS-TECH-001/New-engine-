#!/usr/bin/env node
/**
 * Deterministic Cloudflare Workers deployment.
 *
 * `wrangler deploy` fails on a fresh account when the queues referenced by
 * `wrangler.toml` do not exist yet, and it fails when the dashboard assets have not
 * been built. Both are configuration problems that should never look like a code
 * failure, so this script:
 *
 *   1. builds the dashboard when `apps/web/dist` is missing,
 *   2. creates the required queues idempotently,
 *   3. validates the Worker bundle,
 *   4. deploys with the pinned Wrangler version.
 *
 * Usage: `npm run deploy:cloudflare` (extra args are forwarded to `wrangler deploy`).
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const apiDirectory = resolve(repositoryRoot, 'apps/api');
const configPath = resolve(apiDirectory, 'wrangler.toml');
const assetsIndex = resolve(repositoryRoot, 'apps/web/dist/index.html');
const WRANGLER = ['--yes', 'wrangler@4.171.1'];
const QUEUES = ['vstudio-tasks', 'vstudio-tasks-dead-letter'];

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? apiDirectory,
    stdio: options.capture ? 'pipe' : 'inherit',
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  return {
    status: result.status ?? 1,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  };
}

function step(message) {
  console.log(`\n\u001b[36m▸ ${message}\u001b[0m`);
}

function fail(message) {
  console.error(`\n\u001b[31m✖ ${message}\u001b[0m`);
  process.exit(1);
}

console.log('Victorious AI Studio — Cloudflare deployment');

step('Checking the dashboard build');
if (!existsSync(assetsIndex)) {
  console.log('apps/web/dist is missing, building the dashboard first…');
  const build = run('npm', ['run', 'build', '--workspace', '@vstudio/web'], { cwd: repositoryRoot });
  if (build.status !== 0) fail('The dashboard build failed. Cloudflare cannot upload the ASSETS binding without apps/web/dist.');
} else {
  console.log('apps/web/dist is present.');
}

step('Ensuring the task queues exist');
for (const queue of QUEUES) {
  const result = run('npx', [...WRANGLER, 'queues', 'create', queue], { capture: true });
  if (result.status === 0) {
    console.log(`created queue ${queue}`);
    continue;
  }
  // Wrangler reports an error when the queue already exists; that is the desired state.
  if (/already exists|queue.*exists/iu.test(result.output)) {
    console.log(`queue ${queue} already exists`);
    continue;
  }
  console.log(`could not create ${queue}; continuing so the deploy can report the real error:\n${result.output.trim()}`);
}

step('Validating the Worker bundle (deploy path)');
const deployCheck = run('npx', [...WRANGLER, 'deploy', '--config', configPath, '--dry-run', '--outdir', '/tmp/vstudio-wrangler-deploy']);
if (deployCheck.status !== 0) fail('The Worker bundle is invalid — see the Wrangler output above.');

step('Validating the Worker bundle (preview/version path)');
const previewCheck = run('npx', [...WRANGLER, 'versions', 'upload', '--config', configPath, '--dry-run', '--outdir', '/tmp/vstudio-wrangler-preview']);
if (previewCheck.status !== 0) fail('The Worker preview bundle is invalid — see the Wrangler output above.');

const forwarded = process.argv.slice(2);
step(`Deploying${forwarded.length ? ` with ${forwarded.join(' ')}` : ''}`);
const deploy = run('npx', [...WRANGLER, 'deploy', '--config', configPath, ...forwarded]);
if (deploy.status !== 0) {
  fail([
    'Cloudflare rejected the deployment.',
    'Common causes:',
    '  • The Worker name in the Cloudflare project does not match this account.',
    '  • The API token used by Workers Builds lacks Workers Scripts: Edit.',
    '  • The queues above could not be created (Queues: Edit permission missing).',
    '  • Preview builds need a registered workers.dev subdomain.',
  ].join('\n'));
}
console.log('\n\u001b[32m✔ Deployed.\u001b[0m');
