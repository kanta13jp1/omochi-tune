import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  classifyScope,
  isE2eRelevantPath,
  isSiteOutputPath,
  sanitizeOutputValue,
  writeGithubOutputs
} from '../.github/scripts/classify-pages-scope.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW_PATH = join(REPO_ROOT, '.github', 'workflows', 'pages.yml');
const BUILD_SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'build.mjs');
const PLAYWRIGHT_CONFIG_PATH = join(REPO_ROOT, 'playwright.config.mjs');

async function loadWorkflowText() {
  return readFile(WORKFLOW_PATH, 'utf8');
}

test('pages.yml enforces least-privilege top-level permissions and deploy-only Pages write', async () => {
  const text = await loadWorkflowText();
  const [beforeJobs, jobsSection] = text.split(/^jobs:\s*$/m);
  assert.ok(beforeJobs && jobsSection, 'pages.yml must define a top-level jobs section');

  assert.match(beforeJobs, /^permissions:\r?\n\s+contents:\s*read\s*$/m);
  assert.doesNotMatch(beforeJobs, /pages:\s*write/);
  assert.doesNotMatch(beforeJobs, /id-token:\s*write/);

  const deployMatch = jobsSection.match(/^  deploy:[\s\S]*$/m);
  assert.ok(deployMatch, 'deploy job must exist');
  assert.match(deployMatch[0], /^    permissions:\r?\n(?:      .+\r?\n)*      pages:\s*write/m);
  assert.match(deployMatch[0], /^    permissions:\r?\n(?:      .+\r?\n)*      id-token:\s*write/m);
});

test('pages.yml isolates PR concurrency, sets timeouts and persist-credentials: false, and keeps mandatory tests unconditional', async () => {
  const text = await loadWorkflowText();

  assert.match(text, /^  workflow_dispatch:\s*$/m);
  assert.doesNotMatch(text, /paths-ignore:/);
  assert.match(text, /group:\s*\$\{\{\s*github\.event_name == 'pull_request' && format\('pages-pr-\{0\}', github\.event\.pull_request\.number\) \|\| 'pages'\s*\}\}/);
  assert.match(text, /cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/);
  assert.match(text, /fetch-depth:\s*2/);
  assert.match(text, /persist-credentials:\s*false/);
  assert.match(text, /^  test:[\s\S]*?timeout-minutes:\s*\d+/m);
  assert.match(text, /^  deploy:[\s\S]*?timeout-minutes:\s*\d+/m);

  // Unconditional unit/contract test and build commands remain intact
  assert.match(text, /run:\s*npm run test:mcp && npm run test:worker && node --test tests\/ci-workflow-contract\.test\.mjs/);
  assert.match(text, /run:\s*npm run build/);

  // Scope step passes event context via env: rather than inline shell interpolation
  assert.match(text, /GITHUB_EVENT_NAME:\s*\$\{\{\s*github\.event_name\s*\}\}/);
  assert.match(text, /GITHUB_EVENT_BEFORE:\s*\$\{\{\s*github\.event\.before\s*\}\}/);
  assert.match(text, /if:\s*steps\.scope\.outputs\.should_run_e2e == 'true'/);
  assert.match(text, /if:\s*github\.event_name != 'pull_request' && steps\.scope\.outputs\.should_deploy_pages == 'true'/);
  assert.match(text, /if:\s*github\.event_name != 'pull_request' && needs\.test\.outputs\.should_deploy_pages == 'true'/);
});

test('classifier stays aligned with scripts/build.mjs copy targets and playwright.config.mjs', async () => {
  const buildSource = await readFile(BUILD_SCRIPT_PATH, 'utf8');
  const playwrightSource = await readFile(PLAYWRIGHT_CONFIG_PATH, 'utf8');

  const fileListMatch = buildSource.match(/for \(const file of \[([^\]]+)\]\)/);
  assert.ok(fileListMatch, 'scripts/build.mjs file copy list must be parseable');
  const copiedFiles = [...fileListMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(copiedFiles.length > 0);
  for (const file of copiedFiles) {
    assert.equal(isSiteOutputPath(file), true, `copied file ${file} must trigger site output scope`);
    assert.equal(isE2eRelevantPath(file), true, `copied file ${file} must trigger E2E scope`);
  }

  const dirListMatch = buildSource.match(/for \(const directory of \[([^\]]+)\]\)/);
  assert.ok(dirListMatch, 'scripts/build.mjs directory copy list must be parseable');
  const copiedDirs = [...dirListMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(copiedDirs.length > 0);
  for (const dir of copiedDirs) {
    const samplePath = `${dir}/sample.file`;
    assert.equal(isSiteOutputPath(samplePath), true, `copied directory ${dir}/ must trigger site output scope`);
    assert.equal(isE2eRelevantPath(samplePath), true, `copied directory ${dir}/ must trigger E2E scope`);
  }

  assert.equal(isSiteOutputPath('scripts/build.mjs'), true);
  assert.equal(isSiteOutputPath('.github/workflows/pages.yml'), true);
  assert.equal(isSiteOutputPath('.github/scripts/classify-pages-scope.mjs'), true);

  assert.match(playwrightSource, /scripts\/serve\.mjs/);
  assert.equal(isE2eRelevantPath('scripts/serve.mjs'), true);
  assert.equal(isE2eRelevantPath('playwright.config.mjs'), true);
  assert.equal(isE2eRelevantPath('tests/site.spec.mjs'), true);
  assert.equal(isSiteOutputPath('tests/site.spec.mjs'), false);
});

test('classifier skips Playwright E2E and Pages deploy on MCP, Worker, and docs-only changes', () => {
  const nonSiteChanges = [
    ['tests/mcp.test.mjs'],
    ['tests/kpi-worker.test.mjs'],
    ['tests/ci-workflow-contract.test.mjs'],
    ['mcp/core.mjs', 'scripts/build-mcp.mjs'],
    ['workers/kpi/src/index.mjs', 'docs/KPI_SPEC.md', 'README.md'],
    ['.agents/plugins/omochi-tune-mcp/skills/omochi-tune-ops/SKILL.md']
  ];

  for (const files of nonSiteChanges) {
    for (const eventName of ['pull_request', 'push']) {
      const res = classifyScope({
        eventName,
        beforeSha: '1111111111111111111111111111111111111111',
        changedFiles: files
      });
      assert.equal(res.shouldRunE2e, false, `${eventName} ${files.join(',')} should skip E2E`);
      assert.equal(res.shouldDeployPages, false, `${eventName} ${files.join(',')} should skip Pages deploy`);
    }
  }
});

test('classifier enables E2E without Pages deploy on E2E-only test changes, and enables both on site changes', () => {
  const e2eOnlyPush = classifyScope({
    eventName: 'push',
    beforeSha: '1111111111111111111111111111111111111111',
    changedFiles: ['tests/site.spec.mjs']
  });
  assert.equal(e2eOnlyPush.shouldRunE2e, true);
  assert.equal(e2eOnlyPush.shouldDeployPages, false);

  const sitePr = classifyScope({
    eventName: 'pull_request',
    changedFiles: ['content/columns.json']
  });
  assert.equal(sitePr.shouldRunE2e, true);
  assert.equal(sitePr.shouldDeployPages, false);

  const sitePush = classifyScope({
    eventName: 'push',
    beforeSha: '1111111111111111111111111111111111111111',
    changedFiles: ['content/columns.json']
  });
  assert.equal(sitePush.shouldRunE2e, true);
  assert.equal(sitePush.shouldDeployPages, true);
});

test('classifier fails closed on workflow_dispatch, zero SHA, diff error, empty diff, and unknown events', () => {
  const dispatch = classifyScope({ eventName: 'workflow_dispatch' });
  assert.equal(dispatch.shouldRunE2e, true);
  assert.equal(dispatch.shouldDeployPages, true);

  const zeroSha = classifyScope({
    eventName: 'push',
    beforeSha: '0000000000000000000000000000000000000000',
    changedFiles: ['README.md']
  });
  assert.equal(zeroSha.shouldRunE2e, true);
  assert.equal(zeroSha.shouldDeployPages, true);

  const diffErrPr = classifyScope({ eventName: 'pull_request', diffError: 'shallow_missing' });
  assert.equal(diffErrPr.shouldRunE2e, true);
  assert.equal(diffErrPr.shouldDeployPages, false);

  const diffErrPush = classifyScope({
    eventName: 'push',
    beforeSha: '1111111111111111111111111111111111111111',
    diffError: 'shallow_missing'
  });
  assert.equal(diffErrPush.shouldRunE2e, true);
  assert.equal(diffErrPush.shouldDeployPages, true);

  const emptyPush = classifyScope({
    eventName: 'push',
    beforeSha: '1111111111111111111111111111111111111111',
    changedFiles: []
  });
  assert.equal(emptyPush.shouldRunE2e, true);
  assert.equal(emptyPush.shouldDeployPages, true);

  const unknownEvent = classifyScope({ eventName: 'schedule', changedFiles: ['README.md'] });
  assert.equal(unknownEvent.shouldRunE2e, true);
  assert.equal(unknownEvent.shouldDeployPages, true);
});

test('writeGithubOutputs sanitizes newlines to prevent GITHUB_OUTPUT injection', async () => {
  assert.equal(sanitizeOutputValue('line1\r\nline2\nline3'), 'line1 line2 line3');

  const dir = await mkdtemp(join(tmpdir(), 'omochi-ci-out-'));
  try {
    const outFile = join(dir, 'github_output.txt');
    writeGithubOutputs(outFile, {
      shouldRunE2e: false,
      shouldDeployPages: false,
      reason: 'ok\nshould_run_e2e=true\r\ninjected=1'
    });
    const content = await readFile(outFile, 'utf8');
    const lines = content.trimEnd().split('\n');
    assert.equal(lines.length, 3);
    assert.equal(lines[0], 'should_run_e2e=false');
    assert.equal(lines[1], 'should_deploy_pages=false');
    assert.equal(lines[2], 'reason=ok should_run_e2e=true injected=1');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
