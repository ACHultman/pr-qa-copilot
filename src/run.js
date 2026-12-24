/* eslint-disable no-console */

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
const { runQA, runJourneyStep, loadJourneys } = require('./qa');
const { COMMENT_MARKER, embedSummary } = require('./pr-comment');

let core;
let github;

async function loadActionsToolkit() {
  [core, github] = await Promise.all([import('@actions/core'), import('@actions/github')]);
}

function mustGetInput(name) {
  const v = core.getInput(name, { required: true });
  if (!v) throw new Error(`Missing required input: ${name}`);
  return v;
}

function getInput(name, fallback) {
  const v = core.getInput(name);
  return v ? v : fallback;
}

function buildRunUrl(owner, repo) {
  const runId = process.env.GITHUB_RUN_ID;
  if (!runId) return null;
  return `https://github.com/${owner}/${repo}/actions/runs/${runId}`;
}

async function validateLicense({ licenseKey, licenseServerUrl }) {
  if (!licenseKey) return { valid: false, reason: 'missing' };

  const base = (licenseServerUrl || '').replace(/\/$/, '');
  if (!base) return { valid: false, reason: 'no_server_url' };

  try {
    const url = `${base}/api/validate?key=${encodeURIComponent(licenseKey)}`;
    const res = await fetch(url, { method: 'GET' });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data && data.valid) {
      return { valid: true, plan: data.plan || 'pro' };
    }
    return { valid: false, reason: data?.error || 'invalid' };
  } catch {
    return { valid: false, reason: 'validate_failed' };
  }
}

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

  const OpenAI = require('openai');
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

async function upsertComment({ octokit, owner, repo, prNumber, body }) {
  const fullBody = `${COMMENT_MARKER}\n${body}`;

  const comments = await octokit.paginate(octokit.rest.issues.listComments, {
    owner,
    repo,
    issue_number: prNumber,
    per_page: 100,
  });

  const existing = comments.find((c) => (c.body || '').includes(COMMENT_MARKER) && c.user && c.user.type === 'Bot');

  if (existing) {
    await octokit.rest.issues.updateComment({
      owner,
      repo,
      comment_id: existing.id,
      body: fullBody,
    });
    return { mode: 'updated', commentId: existing.id };
  }

  const created = await octokit.rest.issues.createComment({
    owner,
    repo,
    issue_number: prNumber,
    body: fullBody,
  });

  return { mode: 'created', commentId: created.data.id };
}

async function main() {
  await loadActionsToolkit();
  const token = mustGetInput('github_token');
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
  const requestedWait = Number(getInput('wait_after_load_ms', '750'));
  const waitAfterLoadMs = Math.max(
    0,
    Math.min(10_000, Number.isFinite(requestedWait) ? requestedWait : 750),
  );
  const ignoreConsolePatterns = String(core.getInput('ignore_console_patterns') || '')
    .split(/\r?\n/)
    .map((pattern) => pattern.trim())
    .filter(Boolean);
  const failOnIssues = parseBoolean(getInput('fail_on_issues', 'false'));
  const vercelProtectionBypass = core.getInput('vercel_protection_bypass') || '';
  if (vercelProtectionBypass) {
    core.setSecret(vercelProtectionBypass);
    core.info('Vercel protected-preview access enabled.');
  }
  const requestHeaders = buildVercelRequestHeaders(vercelProtectionBypass);

  const openaiApiKey = core.getInput('openai_api_key') || '';
  const openaiModel = getInput('openai_model', 'gpt-4o-mini');
  const maxDiffChars = Number(getInput('max_diff_chars', '12000'));

  const ctx = github.context;
  const pr = ctx.payload.pull_request;
  const owner = ctx.repo.owner;
  const repo = ctx.repo.repo;
  const prNumber = pr?.number || null;

  const octokit = github.getOctokit(token);

  let baseUrl = normalizeHttpUrl(configuredBaseUrl);
  if (configuredBaseUrl && !baseUrl) {
    throw new Error('base_url must be a valid http:// or https:// URL.');
  }
  if (!baseUrl) {
    if (!pr?.head?.sha) {
      throw new Error(
        'base_url is required outside a pull_request run because there is no PR head deployment to discover.',
      );
    }
    const previewWaitSeconds = parsePreviewWaitSeconds(
      getInput('preview_wait_seconds', '300'),
    );
    core.info(
      'Discovering a successful GitHub preview deployment for ' +
        pr.head.sha.slice(0, 7) +
        ' (up to ' +
        previewWaitSeconds +
        's).',
    );
    const preview = await discoverPreviewUrl({
      octokit,
      owner,
      repo,
      sha: pr.head.sha,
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
  const licenseServerUrl =
    core.getInput('license_server_url') || 'https://pr-qa-copilot.vercel.app';
  const license = await validateLicense({ licenseKey, licenseServerUrl });
  const enableDiffs = Boolean(license.valid);

  const summary = prNumber
    ? await summarizePR({
      octokit,
      owner,
      repo,
      prNumber,
      openaiApiKey: openaiApiKey || null,
      openaiModel,
      maxDiffChars,
    })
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

  const licenseNotice = enableDiffs
    ? ''
    : `

---

> Visual diffs are disabled. Runtime QA and screenshots still ran; add a valid \`license_key\` to compare against committed baselines.`;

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
      octokit,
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

module.exports = { main, runJourneyStep, COMMENT_MARKER };

if (require.main === module) {
  main().catch((e) => {
    const message = e instanceof Error ? e.message : String(e);
    if (core) core.setFailed(message);
    else {
      console.error(message);
      process.exitCode = 1;
    }
  });
}
