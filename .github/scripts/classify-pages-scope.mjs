import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const SITE_OUTPUT_EXACT_PATHS = Object.freeze([
  'index.html',
  'scripts/build.mjs',
  '.github/workflows/pages.yml'
]);

export const SITE_OUTPUT_DIR_PREFIXES = Object.freeze([
  'admin/',
  'content/',
  'images/',
  'js/',
  'vendor/',
  '.github/scripts/'
]);

export const E2E_EXTRA_EXACT_PATHS = Object.freeze([
  'scripts/serve.mjs',
  'playwright.config.mjs',
  'tests/site.spec.mjs',
  'package.json',
  'package-lock.json'
]);

export function normalizeRepoPath(filePath) {
  return String(filePath ?? '')
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
}

export function isSiteOutputPath(filePath) {
  const normalized = normalizeRepoPath(filePath);
  if (!normalized) return false;
  if (SITE_OUTPUT_EXACT_PATHS.includes(normalized)) return true;
  return SITE_OUTPUT_DIR_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function isE2eRelevantPath(filePath) {
  const normalized = normalizeRepoPath(filePath);
  if (!normalized) return false;
  if (isSiteOutputPath(normalized)) return true;
  return E2E_EXTRA_EXACT_PATHS.includes(normalized);
}

export function sanitizeOutputValue(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

export function classifyScope({ eventName, beforeSha = '', changedFiles = null, diffError = null }) {
  const event = String(eventName ?? '').trim();
  const isPullRequest = event === 'pull_request';

  if (event === 'workflow_dispatch') {
    return {
      shouldRunE2e: true,
      shouldDeployPages: true,
      reason: 'workflow_dispatch_fail_closed',
      changedFilesCount: Array.isArray(changedFiles) ? changedFiles.length : 0
    };
  }

  if (event !== 'pull_request' && event !== 'push') {
    return {
      shouldRunE2e: true,
      shouldDeployPages: true,
      reason: `unknown_event_fail_closed:${sanitizeOutputValue(event) || 'empty'}`,
      changedFilesCount: Array.isArray(changedFiles) ? changedFiles.length : 0
    };
  }

  if (event === 'push' && (!beforeSha || /^0+$/.test(String(beforeSha).trim()))) {
    return {
      shouldRunE2e: true,
      shouldDeployPages: true,
      reason: 'push_missing_or_zero_before_sha_fail_closed',
      changedFilesCount: Array.isArray(changedFiles) ? changedFiles.length : 0
    };
  }

  if (diffError) {
    return {
      shouldRunE2e: true,
      shouldDeployPages: !isPullRequest,
      reason: `diff_error_fail_closed:${sanitizeOutputValue(diffError)}`,
      changedFilesCount: 0
    };
  }

  if (!Array.isArray(changedFiles) || changedFiles.length === 0) {
    return {
      shouldRunE2e: true,
      shouldDeployPages: !isPullRequest,
      reason: 'empty_diff_fail_closed',
      changedFilesCount: 0
    };
  }

  const normalizedFiles = changedFiles.map(normalizeRepoPath).filter(Boolean);
  if (normalizedFiles.length === 0) {
    return {
      shouldRunE2e: true,
      shouldDeployPages: !isPullRequest,
      reason: 'empty_normalized_diff_fail_closed',
      changedFilesCount: 0
    };
  }

  const siteMatches = normalizedFiles.filter(isSiteOutputPath);
  const e2eMatches = normalizedFiles.filter(isE2eRelevantPath);
  const diffKind = isPullRequest ? 'pr_merge_diff' : 'push_diff';

  return {
    shouldRunE2e: e2eMatches.length > 0,
    shouldDeployPages: !isPullRequest && siteMatches.length > 0,
    reason:
      e2eMatches.length > 0
        ? `${diffKind}:e2e_matched:${e2eMatches.length}:site_matched:${siteMatches.length}`
        : `${diffKind}:non_site_only:${normalizedFiles.length}`,
    changedFilesCount: normalizedFiles.length
  };
}

export function resolveChangedFiles({ eventName, beforeSha = '', cwd = process.cwd() }) {
  const event = String(eventName ?? '').trim();
  if (event !== 'pull_request' && event !== 'push') {
    return { changedFiles: null, diffError: null };
  }
  if (event === 'push' && (!beforeSha || /^0+$/.test(String(beforeSha).trim()))) {
    return { changedFiles: null, diffError: null };
  }

  const baseRef = event === 'pull_request' ? 'HEAD^1' : String(beforeSha).trim();
  try {
    execFileSync('git', ['cat-file', '-e', `${baseRef}^{commit}`], { cwd, stdio: 'ignore' });
    const raw = execFileSync('git', ['diff', '--name-only', baseRef, 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const files = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return { changedFiles: files, diffError: null };
  } catch (error) {
    return {
      changedFiles: null,
      diffError: error?.code || error?.message || 'git_diff_failed'
    };
  }
}

export function writeGithubOutputs(outputPath, result) {
  if (!outputPath) return;
  const lines = [
    `should_run_e2e=${result.shouldRunE2e ? 'true' : 'false'}`,
    `should_deploy_pages=${result.shouldDeployPages ? 'true' : 'false'}`,
    `reason=${sanitizeOutputValue(result.reason)}`
  ];
  appendFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
}

function main() {
  const eventName = process.env.GITHUB_EVENT_NAME || '';
  const beforeSha = process.env.GITHUB_EVENT_BEFORE || '';
  const { changedFiles, diffError } = resolveChangedFiles({ eventName, beforeSha });
  const result = classifyScope({ eventName, beforeSha, changedFiles, diffError });
  writeGithubOutputs(process.env.GITHUB_OUTPUT, result);
  console.log(
    JSON.stringify({
      event_name: eventName,
      should_run_e2e: result.shouldRunE2e,
      should_deploy_pages: result.shouldDeployPages,
      reason: result.reason,
      changed_files_count: result.changedFilesCount
    })
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
