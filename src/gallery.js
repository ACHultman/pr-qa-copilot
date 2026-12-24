/**
 * Static HTML gallery written next to the screenshots.
 */

const { safeFileStem } = require('./lib');

/** @param {unknown} value */
function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

/**
 * @param {object} run
 * @param {string} run.baseUrl
 * @param {readonly import('./types').RouteResult[]} run.results
 * @param {readonly import('./types').JourneyResult[]} run.journeyResults
 */
function renderGalleryHtml({ baseUrl, results, journeyResults }) {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>PR QA Copilot — Visual QA</title>
  <style>
    body{font-family:system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;padding:20px;max-width:1100px;margin:0 auto}
    .row{border:1px solid #eee;border-radius:12px;padding:12px;margin:12px 0}
    .meta{display:flex;gap:12px;align-items:center;flex-wrap:wrap}
    .tag{font-size:12px;padding:2px 8px;border-radius:999px;background:#f3f4f6}
    img{max-width:100%;border:1px solid #eee;border-radius:10px;margin-top:10px}
  </style>
</head>
<body>
  <h1>PR QA Copilot — Visual QA</h1>
  <p>Base URL: <code>${escapeHtml(baseUrl)}</code></p>
  ${results
    .map((r) => {
      const stem = safeFileStem(r.path);
      const shotRel = `screenshots/${stem}.png`;
      const diffRel = `diffs/${stem}.png`;
      const mismatch = typeof r.mismatch === 'number' ? `${(r.mismatch * 100).toFixed(2)}%` : '';
      const issueList = (r.issues || [])
        .map((issue) => `<li><strong>${escapeHtml(issue.type)}</strong>: ${escapeHtml(issue.message)}</li>`)
        .join('');
      return `
  <div class="row">
    <div class="meta">
      <div><strong>${escapeHtml(r.path)}</strong> - <a href="${escapeHtml(r.url)}">${escapeHtml(r.url)}</a></div>
      <span class="tag">${escapeHtml(r.status)}${mismatch ? ` · ${mismatch}` : ''}</span>
    </div>
    ${r.error ? `<p><strong>Navigation error:</strong> ${escapeHtml(r.error)}</p>` : ''}
    ${issueList ? `<ul>${issueList}</ul>` : '<p>No runtime issues detected.</p>'}
    <div>
      ${r.screenshot ? `<img src="${shotRel}" alt="${escapeHtml(r.path)} screenshot" />` : ''}
      ${r.status === 'VISUAL_DIFF' ? `<img src="${diffRel}" alt="${escapeHtml(r.path)} diff" />` : ''}
    </div>
  </div>`;
    })
    .join('\n')}
  ${
    journeyResults.length
      ? `<h2>Configured journeys</h2>${journeyResults
          .map((result) => {
            const issueList = (result.issues || [])
              .map(
                (issue) =>
                  `<li><strong>${escapeHtml(issue.type)}</strong>: ${escapeHtml(issue.message)}</li>`,
              )
              .join('');
            return `
  <div class="row">
    <div class="meta">
      <div><strong>${escapeHtml(result.name)}</strong> - ${escapeHtml(result.stepsCompleted)}/${escapeHtml(result.stepCount)} steps</div>
      <span class="tag">${escapeHtml(result.status)}</span>
    </div>
    ${result.error ? `<p><strong>Journey error:</strong> ${escapeHtml(result.error)}</p>` : ''}
    ${issueList ? `<ul>${issueList}</ul>` : '<p>No runtime issues detected.</p>'}
    ${result.screenshotFile ? `<img src="${escapeHtml(result.screenshotFile)}" alt="${escapeHtml(result.name)} final state" />` : ''}
  </div>`;
          })
          .join('\n')}`
      : ''
  }
</body>
</html>`;
}

module.exports = { renderGalleryHtml, escapeHtml };
