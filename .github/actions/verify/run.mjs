import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_API_URL = 'https://lenzora.app';
const DEFAULT_GITHUB_API_URL = 'https://api.github.com';
const DEFAULT_VIEWPORT = '1280x800';
const MAX_POLL_INTERVAL_MS = 15_000;
const TERMINAL_STATES = new Set(['COMPLETED', 'FAILED']);
const TRANSIENT_POLL_STATUSES = new Set([429, 502, 503, 504]);
const VIEWPORT_RE = /^(\d{3,4})x(\d{3,4})$/;

/**
 * Redacts explicit secret values and common bearer/token shapes from logs,
 * error messages, workflow outputs, and Markdown summaries.
 */
export function redactSecrets(text, secrets = []) {
  let result = String(text ?? '');
  const sortedSecrets = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length > 0))]
    .sort((a, b) => b.length - a.length);
  for (const secret of sortedSecrets) {
    result = result.split(secret).join('[REDACTED]');
  }
  return result
    .replace(/Bearer\s+[A-Za-z0-9._\-+=]+/gi, 'Bearer [REDACTED]')
    .replace(/gh[pousr]_[A-Za-z0-9_]{16,}/g, '[REDACTED_GITHUB_TOKEN]')
    .replace(/github_pat_[A-Za-z0-9_]{16,}/g, '[REDACTED_GITHUB_TOKEN]')
    .replace(/lz_(?:live|test|cli|ext|api)_[A-Za-z0-9_-]{8,}/g, '[REDACTED_LENZORA_TOKEN]');
}

function readInput(env, key, defaultValue = '') {
  const upperKey = `INPUT_${key.toUpperCase().replace(/-/g, '_')}`;
  const hyphenKey = `INPUT_${key.toUpperCase()}`;
  const raw = env[upperKey] ?? env[hyphenKey];
  if (raw === undefined || raw === null) {
    return defaultValue;
  }
  const trimmed = String(raw).trim();
  return trimmed === '' ? defaultValue : trimmed;
}

function parseBooleanInput(rawValue, name, defaultValue) {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return defaultValue;
  }
  const normalized = String(rawValue).trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(`Invalid boolean for "${name}": expected "true" or "false", got "${normalized}".`);
}

function parseBoundedIntInput(rawValue, name, min, max, defaultValue) {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return defaultValue;
  }
  const trimmed = String(rawValue).trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`Invalid integer for "${name}": expected ${min}..${max}, got "${trimmed}".`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`Out-of-range value for "${name}": expected ${min}..${max}, got ${parsed}.`);
  }
  return parsed;
}

/**
 * Validates that a URL is HTTP(S) without embedded credentials.
 */
export function validateHttpUrl(rawUrl, label = 'URL') {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) {
    throw new Error(`Missing required ${label}.`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${label}: "${trimmed}" is not a valid URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${label}: only http:// and https:// URLs are supported.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid ${label}: embedded credentials in URLs are not allowed.`);
  }
  return parsed;
}

/**
 * Appends ?nocache=1 (or &nocache=1) cleanly while preserving existing query
 * parameters and URL fragments.
 */
export function appendNoCacheParam(rawUrl) {
  const parsed = validateHttpUrl(rawUrl, 'target-url');
  parsed.searchParams.set('nocache', '1');
  return parsed.toString();
}

/**
 * Parses and validates all GitHub Action inputs from environment variables.
 */
export function parseActionInputs(env = process.env) {
  const rawApiUrl = readInput(env, 'api-url', DEFAULT_API_URL);
  const parsedApiUrl = validateHttpUrl(rawApiUrl, 'api-url');
  const apiUrl = parsedApiUrl.toString().replace(/\/+$/, '');

  const apiToken = readInput(env, 'api-token', '');
  if (!apiToken) {
    throw new Error('Missing required input "api-token".');
  }

  const organizationId = readInput(env, 'organization-id', '');
  if (!organizationId) {
    throw new Error('Missing required input "organization-id".');
  }

  const projectId = readInput(env, 'project-id', '');
  if (!projectId) {
    throw new Error('Missing required input "project-id".');
  }

  const mode = readInput(env, 'mode', 'single-url');
  if (mode !== 'single-url' && mode !== 'multi-page') {
    throw new Error(`Invalid input "mode": expected "single-url" or "multi-page", got "${mode}".`);
  }

  const wpCacheBypass = parseBooleanInput(readInput(env, 'wp-cache-bypass', 'false'), 'wp-cache-bypass', false);
  const failOnRegression = parseBooleanInput(readInput(env, 'fail-on-regression', 'true'), 'fail-on-regression', true);
  const createBaselineIfMissing = parseBooleanInput(
    readInput(env, 'create-baseline-if-missing', 'true'),
    'create-baseline-if-missing',
    true,
  );
  const commentOnPr = parseBooleanInput(readInput(env, 'comment-on-pr', 'true'), 'comment-on-pr', true);
  const timeoutSeconds = parseBoundedIntInput(readInput(env, 'timeout-seconds', '300'), 'timeout-seconds', 30, 900, 300);
  const pollIntervalSeconds = parseBoundedIntInput(
    readInput(env, 'poll-interval-seconds', '5'),
    'poll-interval-seconds',
    2,
    30,
    5,
  );

  const viewport = readInput(env, 'viewport', DEFAULT_VIEWPORT);
  const viewportMatch = VIEWPORT_RE.exec(viewport);
  if (!viewportMatch) {
    throw new Error(`Invalid input "viewport": expected WIDTHxHEIGHT (e.g. 1280x800), got "${viewport}".`);
  }
  const width = Number.parseInt(viewportMatch[1], 10);
  const height = Number.parseInt(viewportMatch[2], 10);
  if (width < 320 || width > 3840 || height < 240 || height > 4096) {
    throw new Error(`Invalid input "viewport": dimensions must be between 320x240 and 3840x4096, got "${viewport}".`);
  }

  let targetUrl = '';
  let targetBaseOrigin = '';
  if (mode === 'single-url') {
    const rawTargetUrl = readInput(env, 'target-url', '');
    if (!rawTargetUrl) {
      throw new Error('Input "target-url" is required when mode is "single-url".');
    }
    const parsedTarget = validateHttpUrl(rawTargetUrl, 'target-url');
    targetUrl = wpCacheBypass ? appendNoCacheParam(parsedTarget.toString()) : parsedTarget.toString();
  } else {
    const rawOrigin = readInput(env, 'target-base-origin', '');
    if (!rawOrigin) {
      throw new Error('Input "target-base-origin" is required when mode is "multi-page".');
    }
    const parsedOrigin = validateHttpUrl(rawOrigin, 'target-base-origin');
    targetBaseOrigin = parsedOrigin.origin;
  }

  const githubToken = readInput(env, 'github-token', '');

  return {
    apiUrl,
    apiToken,
    organizationId,
    projectId,
    mode,
    targetUrl,
    targetBaseOrigin,
    viewport,
    wpCacheBypass,
    failOnRegression,
    createBaselineIfMissing,
    timeoutSeconds,
    pollIntervalSeconds,
    commentOnPr,
    githubToken,
  };
}

/**
 * Resolves the pull request number from GITHUB_EVENT_PATH or GITHUB_REF.
 */
export function resolvePullRequestNumber(env = process.env, readFileSyncImpl = readFileSync) {
  const eventPath = (env.GITHUB_EVENT_PATH || '').trim();
  if (eventPath) {
    try {
      const event = JSON.parse(readFileSyncImpl(eventPath, 'utf8'));
      const candidate = event?.pull_request?.number
        ?? (event?.issue?.pull_request ? event?.issue?.number : undefined)
        ?? event?.number;
      if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate > 0) {
        return candidate;
      }
    } catch {
      // Non-existent or unreadable event payload falls back to GITHUB_REF.
    }
  }

  const ref = (env.GITHUB_REF || '').trim();
  const refMatch = /^refs\/pull\/(\d+)\/(?:merge|head)$/.exec(ref);
  if (refMatch) {
    const prNumber = Number.parseInt(refMatch[1], 10);
    if (Number.isInteger(prNumber) && prNumber > 0) {
      return prNumber;
    }
  }

  return undefined;
}

/**
 * Builds a deterministic 16..200-character Idempotency-Key for POST .../verify.
 */
export function buildIdempotencyKey({ projectId, env = process.env }) {
  const sanitize = (value) => String(value || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  const runId = sanitize(env.GITHUB_RUN_ID) || 'local';
  const runAttempt = sanitize(env.GITHUB_RUN_ATTEMPT) || '1';
  const projectSlug = (sanitize(projectId) || 'project').slice(0, 64);
  const rawSha = sanitize(env.GITHUB_SHA);
  const sha8 = rawSha ? rawSha.slice(0, 8) : 'nosha000';

  let key = `gha-${runId}-${runAttempt}-${projectSlug}-${sha8}`;
  if (key.length < 16) {
    const pad = createHash('sha256').update(key).digest('hex').slice(0, 20 - key.length);
    key = `${key}-${pad}`;
  }
  if (key.length > 200) {
    const suffix = createHash('sha256').update(key).digest('hex').slice(0, 16);
    key = `${key.slice(0, 183)}-${suffix}`;
  }
  return key;
}

/**
 * Builds the Track 0 POST /api/v1/orgs/{orgId}/projects/{projectId}/verify payload.
 */
export function buildVerifyRequest({ inputs, env = process.env, prNumber }) {
  const resolvedPr = prNumber !== undefined ? prNumber : resolvePullRequestNumber(env);
  const repository = (env.GITHUB_REPOSITORY || '').trim() || undefined;
  const branch = (env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME || '').trim() || undefined;
  const commitSha = (env.GITHUB_SHA || '').trim() || undefined;
  const triggerReason = (env.GITHUB_EVENT_NAME || '').trim() || undefined;

  const name = resolvedPr
    ? `PR #${resolvedPr}`
    : (branch ? `GitHub Action ${branch}` : 'GitHub Action verify');

  const source = {
    kind: 'github-action',
    ...(repository ? { repository } : {}),
    ...(branch ? { branch } : {}),
    ...(commitSha ? { commitSha } : {}),
    ...(resolvedPr ? { prNumber: resolvedPr } : {}),
    ...(triggerReason ? { triggerReason } : {}),
  };

  return {
    mode: inputs.mode,
    ...(inputs.mode === 'single-url'
      ? { url: inputs.targetUrl }
      : { targetBaseOrigin: inputs.targetBaseOrigin }),
    name,
    viewport: inputs.viewport,
    compareAgainstBaseline: true,
    createBaselineIfMissing: inputs.createBaselineIfMissing,
    source,
  };
}

/**
 * Formats outputs safely for $GITHUB_OUTPUT, guarding against newline injection.
 */
export function formatGithubOutput(outputs, secrets = []) {
  let content = '';
  for (const [key, rawValue] of Object.entries(outputs)) {
    const safeValue = redactSecrets(rawValue === undefined || rawValue === null ? '' : String(rawValue), secrets);
    if (!safeValue.includes('\n') && !safeValue.includes('\r')) {
      content += `${key}=${safeValue}\n`;
      continue;
    }
    let delimiter = `lenzora_out_${randomBytes(8).toString('hex')}`;
    while (safeValue.includes(delimiter)) {
      delimiter = `lenzora_out_${randomBytes(8).toString('hex')}`;
    }
    content += `${key}<<${delimiter}\n${safeValue}\n${delimiter}\n`;
  }
  return content;
}

export function writeGithubOutputs(outputFilePath, outputs, { appendFileSyncImpl = appendFileSync, secrets = [] } = {}) {
  if (!outputFilePath) return;
  const formatted = formatGithubOutput(outputs, secrets);
  if (formatted) {
    appendFileSyncImpl(outputFilePath, formatted, 'utf8');
  }
}

function getVerdictBadge(verdict, timedOut = false) {
  if (timedOut) return 'Failed';
  switch (verdict) {
    case 'PASS':
      return 'Passed';
    case 'REGRESSION':
      return 'Visual Changes Detected';
    case 'BASELINE_CREATED':
      return 'Baseline Created';
    default:
      return 'Failed';
  }
}

function resolveWorkspaceUrl(result, apiUrl) {
  if (result?.workspaceUrl) {
    return result.workspaceUrl;
  }
  if (result?.comparisonId) {
    return `${apiUrl}/dashboard/comparisons/${encodeURIComponent(result.comparisonId)}`;
  }
  return '';
}

/**
 * Formats a concise Markdown report for $GITHUB_STEP_SUMMARY and PR comments.
 */
export function formatSummaryMarkdown({
  inputs,
  result,
  apiUrl,
  timedOut = false,
  errorMessage = '',
  marker = '',
  secrets = [],
}) {
  const verdict = timedOut ? 'FAILED' : (result?.verdict || 'FAILED');
  const badge = getVerdictBadge(verdict, timedOut);
  const target = inputs.mode === 'single-url' ? inputs.targetUrl : inputs.targetBaseOrigin;
  const diffPct = result?.diffPercentage !== null && result?.diffPercentage !== undefined
    ? `${Number(result.diffPercentage).toFixed(2)}%`
    : '—';
  const changeCount = result?.changeCount !== null && result?.changeCount !== undefined
    ? String(result.changeCount)
    : '—';
  const causalStoryCount = result?.causalStoryCount !== null && result?.causalStoryCount !== undefined
    ? String(result.causalStoryCount)
    : '—';
  const workspaceUrl = resolveWorkspaceUrl(result, apiUrl);
  const resolvedError = errorMessage || result?.error?.message || '';

  const lines = [];
  if (marker) {
    lines.push(marker, '');
  }
  lines.push(
    '### Lenzora Visual Regression Check',
    '',
    `| Metric | Value |`,
    `| :--- | :--- |`,
    `| **Verdict** | **${badge}** (\`${verdict}\`) |`,
    `| **Mode** | \`${inputs.mode}\` |`,
    `| **Target** | ${target} |`,
    `| **Viewport** | \`${inputs.viewport}\` |`,
    `| **Diff %** | ${diffPct} |`,
    `| **Change Count** | ${changeCount} |`,
    `| **Causal Change Stories** | ${causalStoryCount} |`,
  );

  if (result?.verificationId) {
    lines.push(`| **Verification ID** | \`${result.verificationId}\` |`);
  }
  if (workspaceUrl) {
    lines.push(`| **Workspace** | [Open Comparison Workspace](${workspaceUrl}) |`);
  }

  if (resolvedError) {
    lines.push('', `> **Error:** ${resolvedError}`);
  }

  lines.push('', '[Verified with Lenzora](https://lenzora.app)', '');
  return redactSecrets(lines.join('\n'), secrets);
}

async function parseErrorBody(response, secrets) {
  let rawText = '';
  try {
    rawText = await response.text();
  } catch {
    return `HTTP ${response.status}`;
  }
  if (!rawText) {
    return `HTTP ${response.status}`;
  }
  try {
    const parsed = JSON.parse(rawText);
    const msg = parsed?.error?.message || parsed?.message || parsed?.error || rawText;
    return redactSecrets(String(msg).slice(0, 500), secrets);
  } catch {
    return redactSecrets(rawText.slice(0, 500), secrets);
  }
}

/**
 * Triggers POST /api/v1/orgs/{orgId}/projects/{projectId}/verify.
 */
export async function triggerVerification({
  inputs,
  payload,
  idempotencyKey,
  fetchImpl = globalThis.fetch,
  secrets = [],
}) {
  const url = `${inputs.apiUrl}/api/v1/orgs/${encodeURIComponent(inputs.organizationId)}/projects/${encodeURIComponent(inputs.projectId)}/verify`;
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${inputs.apiToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const detail = await parseErrorBody(response, secrets);
    throw new Error(`Lenzora verify request failed (${response.status}): ${detail}`);
  }

  const json = await response.json();
  const data = json?.data ?? json;
  if (!data?.verificationId) {
    throw new Error('Lenzora verify response missing required "verificationId".');
  }
  return data;
}

/**
 * Polls GET .../verify/{verificationId} with bounded exponential backoff
 * starting at pollIntervalSeconds and capping at 15s until COMPLETED/FAILED or timeout.
 */
export async function pollVerification({
  inputs,
  initialResult,
  fetchImpl = globalThis.fetch,
  sleepImpl = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
  nowImpl = () => Date.now(),
  logInfo = () => {},
  secrets = [],
}) {
  if (TERMINAL_STATES.has(initialResult.state)) {
    return initialResult;
  }

  const verificationId = initialResult.verificationId;
  const pollUrl = `${inputs.apiUrl}/api/v1/orgs/${encodeURIComponent(inputs.organizationId)}/projects/${encodeURIComponent(inputs.projectId)}/verify/${encodeURIComponent(verificationId)}`;
  const startMs = nowImpl();
  const deadlineMs = startMs + inputs.timeoutSeconds * 1000;
  let delayMs = Math.min(inputs.pollIntervalSeconds * 1000, MAX_POLL_INTERVAL_MS);
  let lastResult = initialResult;

  while (true) {
    const remainingMs = deadlineMs - nowImpl();
    if (remainingMs <= 0) {
      const error = new Error(
        `Verification "${verificationId}" timed out after ${inputs.timeoutSeconds}s (last state: ${lastResult.state || 'UNKNOWN'}).`,
      );
      error.code = 'VERIFICATION_TIMEOUT';
      error.lastResult = lastResult;
      throw error;
    }

    const waitMs = Math.min(delayMs, MAX_POLL_INTERVAL_MS, remainingMs);
    await sleepImpl(waitMs);

    const response = await fetchImpl(pollUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${inputs.apiToken}`,
        Accept: 'application/json',
      },
    });

    if (!response.ok) {
      const detail = await parseErrorBody(response, secrets);
      if (TRANSIENT_POLL_STATUSES.has(response.status)) {
        logInfo(`Transient poll status ${response.status} for ${verificationId}; retrying...`);
        delayMs = Math.min(Math.round(delayMs * 1.5), MAX_POLL_INTERVAL_MS);
        continue;
      }
      const error = new Error(`Lenzora verification poll failed (${response.status}): ${detail}`);
      error.lastResult = lastResult;
      throw error;
    }

    const json = await response.json();
    const data = json?.data ?? json;
    lastResult = data;

    if (TERMINAL_STATES.has(data?.state)) {
      return data;
    }

    delayMs = Math.min(Math.round(delayMs * 1.5), MAX_POLL_INTERVAL_MS);
  }
}

/**
 * Upserts a single PR summary comment containing the project-scoped HTML marker.
 * Permission/network failures emit a ::warning:: and never fail the verification step.
 */
export async function upsertPrComment({
  githubApiUrl = DEFAULT_GITHUB_API_URL,
  githubToken,
  repository,
  prNumber,
  projectId,
  body,
  fetchImpl = globalThis.fetch,
  logWarning = (line) => process.stdout.write(`${line}\n`),
  secrets = [],
}) {
  const marker = `<!-- lenzora-action-comment:${projectId} -->`;
  const commentBody = redactSecrets(body.includes(marker) ? body : `${marker}\n\n${body}`, secrets);

  const [owner, repo, ...extra] = String(repository || '').split('/');
  if (!owner || !repo || extra.length > 0) {
    logWarning(`::warning::Skipping PR comment: invalid GITHUB_REPOSITORY "${redactSecrets(repository, secrets)}".`);
    return { ok: false, action: 'skipped', reason: 'invalid_repository' };
  }

  const baseApi = String(githubApiUrl || DEFAULT_GITHUB_API_URL).replace(/\/+$/, '');
  const headers = {
    Authorization: `Bearer ${githubToken}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'lenzora-github-action',
  };

  try {
    let existingCommentId;
    for (let page = 1; page <= 10; page += 1) {
      const listUrl = `${baseApi}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${prNumber}/comments?per_page=100&page=${page}`;
      const listResponse = await fetchImpl(listUrl, { method: 'GET', headers });
      if (!listResponse.ok) {
        const detail = await parseErrorBody(listResponse, secrets);
        logWarning(`::warning::Failed to list PR comments (${listResponse.status}): ${detail}`);
        return { ok: false, action: 'skipped', reason: detail };
      }
      const comments = await listResponse.json();
      if (!Array.isArray(comments)) {
        break;
      }
      const match = comments.find((comment) => typeof comment?.body === 'string' && comment.body.includes(marker));
      if (match?.id) {
        existingCommentId = match.id;
        break;
      }
      if (comments.length < 100) {
        break;
      }
    }

    if (existingCommentId) {
      const patchUrl = `${baseApi}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments/${existingCommentId}`;
      const patchResponse = await fetchImpl(patchUrl, {
        method: 'PATCH',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: commentBody }),
      });
      if (!patchResponse.ok) {
        const detail = await parseErrorBody(patchResponse, secrets);
        logWarning(`::warning::Failed to update PR comment (${patchResponse.status}): ${detail}`);
        return { ok: false, action: 'skipped', reason: detail };
      }
      return { ok: true, action: 'updated', commentId: existingCommentId };
    }

    const createUrl = `${baseApi}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${prNumber}/comments`;
    const createResponse = await fetchImpl(createUrl, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: commentBody }),
    });
    if (!createResponse.ok) {
      const detail = await parseErrorBody(createResponse, secrets);
      logWarning(`::warning::Failed to create PR comment (${createResponse.status}): ${detail}`);
      return { ok: false, action: 'skipped', reason: detail };
    }
    const created = await createResponse.json().catch(() => ({}));
    return { ok: true, action: 'created', commentId: created?.id };
  } catch (err) {
    const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
    logWarning(`::warning::Failed to upsert PR comment: ${message}`);
    return { ok: false, action: 'skipped', reason: message };
  }
}

export function determineExitCode({ state, verdict, failOnRegression }) {
  if (state === 'FAILED') {
    return 1;
  }
  if (verdict === 'PASS' || verdict === 'BASELINE_CREATED') {
    return 0;
  }
  if (verdict === 'REGRESSION') {
    return failOnRegression ? 1 : 0;
  }
  return 1;
}

/**
 * Executes the full GitHub Action lifecycle with injectable I/O for deterministic testing.
 */
export async function runAction({
  env = process.env,
  fetchImpl = globalThis.fetch,
  sleepImpl,
  nowImpl,
  stdout = (line) => process.stdout.write(`${line}\n`),
  stderr = (line) => process.stderr.write(`${line}\n`),
  readFileSyncImpl = readFileSync,
  appendFileSyncImpl = appendFileSync,
} = {}) {
  const rawSecrets = [
    env.INPUT_API_TOKEN || env['INPUT_API-TOKEN'] || '',
    env.INPUT_GITHUB_TOKEN || env['INPUT_GITHUB-TOKEN'] || '',
  ].filter(Boolean);

  const logInfo = (msg) => stdout(redactSecrets(msg, rawSecrets));
  const logWarning = (msg) => stdout(redactSecrets(msg, rawSecrets));
  const logError = (msg) => stderr(redactSecrets(msg, rawSecrets));

  let inputs;
  try {
    inputs = parseActionInputs(env);
  } catch (err) {
    const message = redactSecrets(err instanceof Error ? err.message : String(err), rawSecrets);
    logError(`::error::${message}`);
    return { exitCode: 1, error: message };
  }

  const secrets = [...new Set([...rawSecrets, inputs.apiToken, inputs.githubToken].filter(Boolean))];
  const prNumber = resolvePullRequestNumber(env, readFileSyncImpl);
  const idempotencyKey = buildIdempotencyKey({ projectId: inputs.projectId, env });
  const payload = buildVerifyRequest({ inputs, env, prNumber });

  let initialResult;
  try {
    initialResult = await triggerVerification({
      inputs,
      payload,
      idempotencyKey,
      fetchImpl,
      secrets,
    });
    logInfo(`Lenzora verification queued: ${initialResult.verificationId} (${initialResult.state || 'QUEUED'})`);
  } catch (err) {
    const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
    logError(`::error::${message}`);
    const failureSummary = formatSummaryMarkdown({
      inputs,
      result: null,
      apiUrl: inputs.apiUrl,
      errorMessage: message,
      secrets,
    });
    if (env.GITHUB_STEP_SUMMARY) {
      appendFileSyncImpl(env.GITHUB_STEP_SUMMARY, failureSummary, 'utf8');
    }
    return { exitCode: 1, error: message, summaryMarkdown: failureSummary };
  }

  let finalResult = initialResult;
  let timedOut = false;
  let pollErrorMessage = '';

  try {
    finalResult = await pollVerification({
      inputs,
      initialResult,
      fetchImpl,
      sleepImpl,
      nowImpl,
      logInfo,
      secrets,
    });
  } catch (err) {
    if (err?.lastResult) {
      finalResult = err.lastResult;
    }
    timedOut = err?.code === 'VERIFICATION_TIMEOUT';
    pollErrorMessage = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
    logError(`::error::${pollErrorMessage}`);
  }

  const terminalState = pollErrorMessage ? 'FAILED' : (finalResult?.state || 'FAILED');
  const terminalVerdict = pollErrorMessage ? 'FAILED' : (finalResult?.verdict || 'FAILED');
  const workspaceUrl = resolveWorkspaceUrl(finalResult, inputs.apiUrl);

  const outputs = {
    'verification-id': finalResult?.verificationId ?? '',
    'snapshot-id': finalResult?.snapshotId ?? '',
    'comparison-id': finalResult?.comparisonId ?? '',
    verdict: terminalVerdict,
    status: terminalState,
    'diff-percentage':
      finalResult?.diffPercentage !== null && finalResult?.diffPercentage !== undefined
        ? String(finalResult.diffPercentage)
        : '',
    'change-count':
      finalResult?.changeCount !== null && finalResult?.changeCount !== undefined
        ? String(finalResult.changeCount)
        : '',
    'workspace-url': workspaceUrl,
  };

  writeGithubOutputs(env.GITHUB_OUTPUT, outputs, { appendFileSyncImpl, secrets });

  const summaryMarkdown = formatSummaryMarkdown({
    inputs,
    result: { ...finalResult, verdict: terminalVerdict, workspaceUrl },
    apiUrl: inputs.apiUrl,
    timedOut,
    errorMessage: pollErrorMessage || finalResult?.error?.message || '',
    secrets,
  });

  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSyncImpl(env.GITHUB_STEP_SUMMARY, summaryMarkdown, 'utf8');
  }

  let commentResult = null;
  if (inputs.commentOnPr && inputs.githubToken && prNumber !== undefined && env.GITHUB_REPOSITORY) {
    const marker = `<!-- lenzora-action-comment:${inputs.projectId} -->`;
    const commentBody = formatSummaryMarkdown({
      inputs,
      result: { ...finalResult, verdict: terminalVerdict, workspaceUrl },
      apiUrl: inputs.apiUrl,
      timedOut,
      errorMessage: pollErrorMessage || finalResult?.error?.message || '',
      marker,
      secrets,
    });
    commentResult = await upsertPrComment({
      githubApiUrl: env.GITHUB_API_URL || DEFAULT_GITHUB_API_URL,
      githubToken: inputs.githubToken,
      repository: env.GITHUB_REPOSITORY,
      prNumber,
      projectId: inputs.projectId,
      body: commentBody,
      fetchImpl,
      logWarning,
      secrets,
    });
  }

  const exitCode = pollErrorMessage
    ? 1
    : determineExitCode({
        state: terminalState,
        verdict: terminalVerdict,
        failOnRegression: inputs.failOnRegression,
      });

  if (exitCode !== 0 && !pollErrorMessage) {
    const reason = finalResult?.error?.message
      ? redactSecrets(finalResult.error.message, secrets)
      : `Lenzora verification finished with verdict=${terminalVerdict}, state=${terminalState}.`;
    logError(`::error::${reason}`);
  }

  return {
    exitCode,
    outputs,
    summaryMarkdown,
    verificationId: finalResult?.verificationId,
    verdict: terminalVerdict,
    state: terminalState,
    commentResult,
    ...(pollErrorMessage ? { error: pollErrorMessage } : {}),
  };
}

const isMainEntry = Boolean(
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href,
);

if (isMainEntry) {
  runAction()
    .then((result) => {
      process.exitCode = result.exitCode;
    })
    .catch((err) => {
      const secrets = [
        process.env.INPUT_API_TOKEN || '',
        process.env.INPUT_GITHUB_TOKEN || '',
      ].filter(Boolean);
      process.stderr.write(`::error::${redactSecrets(err instanceof Error ? err.message : String(err), secrets)}\n`);
      process.exitCode = 1;
    });
}
