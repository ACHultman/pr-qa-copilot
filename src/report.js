/**
 * Turns the engine's summary into the report shape shared by the MCP tools
 * and the machine-readable block embedded in the PR comment.
 */

const path = require('path');
const { safeFileStem } = require('./lib');
const { countIssues } = require('./qa');

/**
 * @typedef {import('./types').Report} Report
 * @typedef {import('./types').ReportRoute} ReportRoute
 * @typedef {import('./types').ReportJourney} ReportJourney
 */

/**
 * @param {{ type: unknown, message: unknown }} issue
 * @param {number} maxMessage
 */
function toIssue(issue, maxMessage) {
  return { type: String(issue.type), message: String(issue.message).slice(0, maxMessage) };
}

/**
 * @param {import('./types').StoredSummary} summary contents of summary.json
 * @param {object} [options]
 * @param {string | null} [options.artifactDir] when set, screenshot paths are included as absolute paths
 * @param {number} [options.maxIssues] per route or journey
 * @param {number} [options.maxMessage] characters per issue or error message
 * @returns {Report}
 */
function toReport(summary, { artifactDir = null, maxIssues = 50, maxMessage = 500 } = {}) {
  const issueCount =
    typeof summary.issueCount === 'number'
      ? summary.issueCount
      : countIssues({ results: summary.results, journeys: summary.journeys });

  const routes = (summary.results || []).map((result) => {
    const stem = safeFileStem(result.path);
    /** @type {ReportRoute} */
    const route = {
      path: result.path,
      url: result.url,
      status: result.status,
      issues: (result.issues || []).slice(0, maxIssues).map((issue) => toIssue(issue, maxMessage)),
    };
    if (result.error) route.error = String(result.error).slice(0, maxMessage);
    if (typeof result.mismatch === 'number') route.visualMismatch = result.mismatch;
    if (artifactDir && result.screenshot) route.screenshotFile = path.join(artifactDir, 'screenshots', `${stem}.png`);
    return route;
  });

  const journeys = (summary.journeys || []).map((result) => {
    /** @type {ReportJourney} */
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
    if (artifactDir && result.screenshotFile) journey.screenshotFile = path.join(artifactDir, result.screenshotFile);
    return journey;
  });

  /** @type {Report} */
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

/** @param {{ status: string }} entry */
function isFailure(entry) {
  return entry.status !== 'PASSED';
}

/**
 * @template {Pick<Report, 'routes' | 'journeys'>} T
 * @param {T} report
 * @returns {T} the same report with passing routes and journeys dropped
 */
function onlyFailures(report) {
  return {
    ...report,
    routes: report.routes.filter(isFailure),
    journeys: report.journeys.filter(isFailure),
  };
}

module.exports = { toReport, onlyFailures, isFailure };
