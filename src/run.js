/**
 * The GitHub Action: reads inputs, finds the preview, runs the engine, and
 * posts the report. scripts/run.js is the entry point that calls main().
 */

const path = require('path');

const {
  parsePaths,
  parseViewport,
  parseBoolean,
  inferPathsFromFiles,
  mergePaths,
  renderVisualMarkdown,
  renderJourneyMarkdown,
} = require('./lib');
const { normalizeHttpUrl, parsePreviewWaitSeconds, discoverPreviewUrl } = require('./preview');
const { buildVercelRequestHeaders } = require('./request-headers');
const { runQA, loadJourneys, clampConcurrency } = require('./qa');
const { embedSummary, upsertComment } = require('./pr-comment');
const { validateLicense, describeLicense } = require('./license');

/**
 * @actions/core and @actions/github are ESM-only, so they are loaded with a
 * dynamic import in main() and their types are named here the long way.
 *
 * @typedef {typeof import('@actions/core', { with: { 'resolution-mode': 'import' } })} Core
 * @typedef {ReturnType<typeof import('@actions/github', { with: { 'resolution-mode': 'import' } }).getOctokit>} Octokit
 */

/**
 * What the comment says about the pull request itself, taken from GitHub
 * without a model.
 *
 * @typedef {object} PrFacts
 * @property {string} title
 * @property {string} author
 * @property {number} additions
 * @property {number} deletions
 * @property {number} changedFiles
 * @property {import('./types').ChangedFile[]} files
 */

/**
 * @typedef {{ mode: 'deterministic', deterministic: PrFacts }
 *   | { mode: 'openai', deterministic: PrFacts, llmMarkdown: string }} PrSummary
 */

const DEFAULT_LICENSE_SERVER = 'https://pr-qa-copilot.vercel.app';
const DEFAULT_MAX_DIFF_CHARS = 12_000;

/**
 * @param {string} owner
 * @param {string} repo
 */
function buildRunUrl(owner, repo) {
  const runId = process.env.GITHUB_RUN_ID;
  if (!runId) return null;
  return `https://github.com/${owner}/${repo}/actions/runs/${runId}`;
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 */
function boundedNumber(value, fallback, min, max) {
  const parsed = Number(value);
  return Math.max(min, Math.min(max, Number.isFinite(parsed) ? parsed : fallback));
}

/**
 * @param {object} options
 * @param {Octokit} options.octokit
 * @param {string} options.owner
 * @param {string} options.repo
 * @param {number} options.prNumber
 * @param {string} options.openaiApiKey empty to skip the model summary
 * @param {string} options.openaiModel
 * @param {number} options.maxDiffChars
 * @returns {Promise<PrSummary>}
 */
async function summarizePR({ octokit, owner, repo, prNumber, openaiApiKey, openaiModel, maxDiffChars }) {
  const pr = await octokit.rest.pulls.get({ owner, repo, pull_number: prNumber });

  const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
    owner,
    repo,
    pull_number: prNumber,
    per_page: 100,
  });

  const fileList = files.map((f) => ({
    filename: f.filename,
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
  }));

  /** @type {PrFacts} */
  const deterministic = {
    title: pr.data.title,
    author: pr.data.user?.login || 'unknown',
    additions: pr.data.additions,
    deletions: pr.data.deletions,
    changedFiles: pr.data.changed_files,
    files: fileList,
  };

  if (!openaiApiKey) {
    return { mode: 'deterministic', deterministic };
  }

  // Fetch diff text (truncate) for LLM.
  const diffRes = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
    owner,
    repo,
    pull_number: prNumber,
    headers: { accept: 'application/vnd.github.v3.diff' },
  });

  const diffText = String(diffRes.data || '').slice(0, maxDiffChars);

  // Required here so a run without a key never loads the SDK.
  const { OpenAI } = require('openai');
  const client = new OpenAI({ apiKey: openaiApiKey });

  const prompt = `You are a senior engineer reviewing a PR. Output markdown.

Goals:
- Summarize what changed (2-6 bullets)
- Call out risks/regressions (up to 6 bullets)
- Suggest quick QA steps (3-7 bullets)

PR metadata:
${JSON.stringify(
    {
      title: deterministic.title,
      author: deterministic.author,
      changedFiles: deterministic.changedFiles,
      additions: deterministic.additions,
      deletions: deterministic.deletions,
      files: deterministic.files.slice(0, 50),
    },
    null,
    2,
  )}

Diff (truncated):
${diffText}
`;

  const resp = await client.chat.completions.create({
    model: openaiModel,
    temperature: 0.2,
    messages: [
      { role: 'system', content: 'Be concise, specific, and pragmatic.' },
      { role: 'user', content: prompt },
    ],
  });

  const llmMarkdown = resp.choices?.[0]?.message?.content || '';

  return { mode: 'openai', deterministic, llmMarkdown };
}

async function main() {
  const [core, github] = await Promise.all([import('@actions/core'), import('@actions/github')]);
  /**
   * @param {string} name
   * @param {string} fallback used when the input is empty
   */
  const getInput = (name, fallback) => core.getInput(name) || fallback;

  const token = core.getInput('github_token', { required: true });
  const configuredBaseUrl = core.getInput('base_url') || '';
  const paths = parsePaths(getInput('paths', '/'));
  const autoPaths = parseBoolean(getInput('auto_paths', 'true'), true);
  const viewport = parseViewport(getInput('viewport', '1280x720'));
  const artifactName = getInput('artifact_name', 'pr-qa-copilot');
  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
  const journeyFile = core.getInput('journey_file') || '';
  const journeys = await loadJourneys({ workspace, journeyFile });
  if (journeys.length) {
    core.info(`Loaded ${journeys.length} configured journey${journeys.length === 1 ? '' : 's'}.`);
  }
  const waitAfterLoadMs = boundedNumber(getInput('wait_after_load_ms', '750'), 750, 0, 10_000);
  const ignoreConsolePatterns = String(core.getInput('ignore_console_patterns') || '')
    .split(/\r?\n/)
    .map((pattern) => pattern.trim())
    .filter(Boolean);
  const concurrency = clampConcurrency(core.getInput('concurrency'));
  const failOnIssues = parseBoolean(getInput('fail_on_issues', 'false'));
  const vercelProtectionBypass = core.getInput('vercel_protection_bypass') || '';
  if (vercelProtectionBypass) {
    core.setSecret(vercelProtectionBypass);
    core.info('Vercel protected-preview access enabled.');
  }
  const requestHeaders = buildVercelRequestHeaders(vercelProtectionBypass);

  const openaiApiKey = core.getInput('openai_api_key') || '';
  const openaiModel = getInput('openai_model', 'gpt-4o-mini');
  const maxDiffChars = boundedNumber(
    getInput('max_diff_chars', String(DEFAULT_MAX_DIFF_CHARS)),
    DEFAULT_MAX_DIFF_CHARS,
    0,
    200_000,
  );

  const ctx = github.context;
  const pr = ctx.payload.pull_request;
  const owner = ctx.repo.owner;
  const repo = ctx.repo.repo;
  /** @type {number | null} */
  const prNumber = pr?.number || null;
  /** @type {string | undefined} */
  const headSha = pr?.head?.sha;

  const octokit = github.getOctokit(token);

  let baseUrl = normalizeHttpUrl(configuredBaseUrl);
  if (configuredBaseUrl && !baseUrl) {
    throw new Error('base_url must be a valid http:// or https:// URL.');
  }
  if (!baseUrl) {
    if (!headSha) {
      throw new Error(
        'base_url is required outside a pull_request run because there is no PR head deployment to discover.',
      );
    }
    const previewWaitSeconds = parsePreviewWaitSeconds(
      getInput('preview_wait_seconds', '300'),
    );
    core.info(
      'Discovering a successful GitHub preview deployment for ' +
        headSha.slice(0, 7) +
        ' (up to ' +
        previewWaitSeconds +
        's).',
    );
    const preview = await discoverPreviewUrl({
      octokit,
      owner,
      repo,
      sha: headSha,
      waitSeconds: previewWaitSeconds,
      log: (message) => core.info(message),
    });
    baseUrl = preview.url;
    core.info(
      'Using ' +
        (preview.deployment.environment || 'preview') +
        ' deployment ' +
        preview.deployment.id +
        ': ' +
        baseUrl,
    );
  } else {
    core.info('Using configured base URL: ' + baseUrl);
  }

  core.info(
    prNumber
      ? `PR QA Copilot running for ${owner}/${repo}#${prNumber}`
      : `PR QA Copilot running manually for ${owner}/${repo}`,
  );

  const licenseKey = core.getInput('license_key') || '';
  const licenseServerUrl = getInput('license_server_url', DEFAULT_LICENSE_SERVER);
  if (licenseKey) core.setSecret(licenseKey);
  const license = await validateLicense({ licenseKey, licenseServerUrl });
  const licenseMessage = describeLicense(license, licenseServerUrl);
  if (licenseMessage.log) core[licenseMessage.level](licenseMessage.log);
  const enableDiffs = license.status === 'valid';

  /** @type {PrSummary} */
  const summary = prNumber
    ? await summarizePR({ octokit, owner, repo, prNumber, openaiApiKey, openaiModel, maxDiffChars })
    : {
        mode: 'deterministic',
        deterministic: {
          title: 'Manual QA run',
          author: ctx.actor || 'workflow_dispatch',
          additions: 0,
          deletions: 0,
          changedFiles: 0,
          files: [],
        },
      };

  const inferredPaths = autoPaths ? inferPathsFromFiles(summary.deterministic.files) : [];
  const selectedPaths = mergePaths(paths, inferredPaths);
  const visual = await runQA({
    baseUrl,
    paths: selectedPaths,
    journeys,
    viewport,
    outDir: path.join(workspace, 'pr-qa-artifacts'),
    baselineDir: path.join(workspace, '.pr-qa-baseline'),
    enableDiffs,
    waitAfterLoadMs,
    ignoreConsolePatterns,
    requestHeaders,
    concurrency,
  });

  const runUrl = buildRunUrl(owner, repo);

  // Artifacts are written to visual.outDir (default: <workspace>/pr-qa-artifacts).
  // Upload is handled by the composite action using actions/upload-artifact.
  core.setOutput('artifact_dir', visual.outDir);

  const { issueCount } = visual.summary;
  const qaPassed = issueCount === 0;
  core.setOutput('qa_passed', String(qaPassed));
  core.setOutput('tested_url', baseUrl);
  core.setOutput('issue_count', String(issueCount));
  core.setOutput('paths_tested', String(selectedPaths.length));
  core.setOutput('journeys_tested', String(visual.journeys.length));

  const visualMd = renderVisualMarkdown(visual.results);
  const journeyMd = renderJourneyMarkdown(visual.journeys);

  const licenseNotice = licenseMessage.notice ? `\n\n---\n\n> ${licenseMessage.notice}` : '';

  const deterministic = summary.deterministic;
  const deterministicMd = `### PR Summary (deterministic)\n\n- **Title:** ${deterministic.title}\n- **Author:** @${deterministic.author}\n- **Files:** ${deterministic.changedFiles}\n- **Add/Delete:** +${deterministic.additions} / -${deterministic.deletions}\n\nTop files:\n${deterministic.files
    .slice(0, 12)
    .map((f) => `- \`${f.filename}\` (${f.status}) +${f.additions}/-${f.deletions}`)
    .join('\n')}`;

  const llmMd =
    summary.mode === 'openai' && summary.llmMarkdown
      ? `\n\n### PR Summary (OpenAI)\n\n${summary.llmMarkdown}`
      : '';

  const verdict = qaPassed
    ? 'No QA issues detected'
    : `${issueCount} QA issue${issueCount === 1 ? '' : 's'} detected`;
  const inferredNotice = inferredPaths.length
    ? `\n\nChanged routes added automatically: ${inferredPaths.map((route) => `\`${route}\``).join(', ')}`
    : '';
  const journeySection = journeyMd
    ? `\n\n### Critical journeys\n\n${journeyMd}`
    : '';
  const commentBody = `## PR QA Copilot\n\n**${verdict}.**\n\n${deterministicMd}${llmMd}\n\n### Runtime and visual QA\n\nBase URL: \`${baseUrl}\`${inferredNotice}\n\n${visualMd}${journeySection}\n\n**Artifact:** \`${artifactName}\` (screenshots, journey final states, issue details, and gallery)\n${runUrl ? `\nRun: ${runUrl}\n` : ''}\n\n> Runtime QA checks same-origin document and API failures, uncaught page errors, and console errors. Configured journeys also fail on unmet UI or URL expectations.${licenseNotice}`;

  if (prNumber) {
    await upsertComment({
      comments: {
        list: (params) => octokit.paginate(octokit.rest.issues.listComments, { ...params, per_page: 100 }),
        update: (params) => octokit.rest.issues.updateComment(params),
        create: (params) => octokit.rest.issues.createComment(params),
      },
      owner,
      repo,
      prNumber,
      body: embedSummary(commentBody, visual.summary),
    });
  } else {
    await core.summary.addRaw(commentBody).write();
  }

  core.info(`Generated visual QA artifacts at ${visual.outDir}`);
  if (!qaPassed && failOnIssues) {
    core.setFailed(`PR QA Copilot detected ${issueCount} QA issue${issueCount === 1 ? '' : 's'}.`);
  }
}

module.exports = { main };
