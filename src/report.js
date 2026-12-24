/**
 * Turns the engine's summary into the report shape shared by the MCP tools
 * and the machine-readable block embedded in the PR comment.
 */

const path = require('path');
const { safeFileStem } = require('./lib');
const { countIssues } = require('./qa');

function toIssue(issue, maxMessage) {
  return { type: String(issue.type), message: String(issue.message).slice(0, maxMessage) };
}

/**
 * @param {object} summary contents of summary.json
 * @param {object} [options]
 * @param {string} [options.artifactDir] when set, screenshot paths are included as absolute paths
 * @param {number} [options.maxIssues] per route or journey
 * @param {number} [options.maxMessage] characters per issue or error message
 */
function toReport(summary, { artifactDir = null, maxIssues = 50, maxMessage = 500 } = {}) {
  const file = (relative) => (artifactDir && relative ? path.join(artifactDir, relative) : null);
  const issueCount =
    typeof summary.issueCount === 'number'
      ? summary.issueCount
      : countIssues({ results: summary.results, journeys: summary.journeys });

  const routes = (summary.results || []).map((result) => {
    const stem = safeFileStem(result.path);
    const route = {
      path: result.path,
      url: result.url,
      status: result.status,
      issues: (result.issues || []).slice(0, maxIssues).map((issue) => toIssue(issue, maxMessage)),
    };
    if (result.error) route.error = String(result.error).slice(0, maxMessage);
    if (typeof result.mismatch === 'number') route.visualMismatch = result.mismatch;
    if (artifactDir && result.screenshot) route.screenshotFile = file(`screenshots/${stem}.png`);
    return route;
  });

  const journeys = (summary.journeys || []).map((result) => {
    const journey = {
      name: result.name,
      startPath: result.startPath,
      url: result.url,
      status: result.status,
      stepsCompleted: result.stepsCompleted,
      stepCount: result.stepCount,
      issues: (result.issues || []).slice(0, maxIssues).map((issue) => toIssue(issue, maxMessage)),
    };
    if (result.error) journey.error = String(result.error).slice(0, maxMessage);
    if (result.failedStep) journey.failedStep = result.failedStep;
    if (artifactDir && result.screenshotFile) journey.screenshotFile = file(result.screenshotFile);
    return journey;
  });

  const report = {
    baseUrl: summary.baseUrl,
    passed: typeof summary.passed === 'boolean' ? summary.passed : issueCount === 0,
    issueCount,
    routes,
    journeys,
  };
  if (summary.aborted) report.aborted = true;
  if (summary.startedAt) report.startedAt = summary.startedAt;
  if (typeof summary.durationMs === 'number') report.durationMs = summary.durationMs;
  return report;
}

function isFailure(entry) {
  return entry.status !== 'PASSED';
}

function onlyFailures(report) {
  return {
    ...report,
    routes: report.routes.filter(isFailure),
    journeys: report.journeys.filter(isFailure),
  };
}

module.exports = { toReport, onlyFailures, isFailure };
