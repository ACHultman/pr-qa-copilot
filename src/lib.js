/**
 * Pure helpers: input parsing, route inference, journey validation, and the
 * markdown tables in the PR comment. No I/O.
 */

/**
 * @typedef {import('./types').Journey} Journey
 * @typedef {import('./types').JourneyStep} JourneyStep
 * @typedef {import('./types').JourneyAction} JourneyAction
 * @typedef {import('./types').Viewport} Viewport
 * @typedef {import('./types').Environment} Environment
 */

/**
 * @param {unknown} multiline newline-separated paths
 * @returns {string[]} each beginning with "/"
 */
function parsePaths(multiline) {
  return String(multiline || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) => (p.startsWith('/') ? p : `/${p}`));
}

/**
 * @param {unknown} spec WIDTHxHEIGHT
 * @returns {Viewport} 1280x720 when the spec does not parse
 */
function parseViewport(spec) {
  const m = String(spec || '').trim().match(/^(\d+)x(\d+)$/i);
  if (!m) return { width: 1280, height: 720 };
  return { width: Number(m[1]), height: Number(m[2]) };
}

/**
 * @param {unknown} value
 * @param {boolean} [fallback] returned for empty or unrecognised input
 */
function parseBoolean(value, fallback = false) {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

/** @param {unknown} value */
function normalizeVisibleText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

const APP_ROUTE = /^(?:src\/)?app\/(.+?)\/page\.(?:js|jsx|ts|tsx)$/;
const APP_ROOT = /^(?:src\/)?app\/page\.(?:js|jsx|ts|tsx)$/;
const PAGES_ROUTE = /^(?:src\/)?pages\/(.+?)\.(?:js|jsx|ts|tsx)$/;

/**
 * Maps changed files to the static Next.js routes they define. Dynamic
 * segments, API routes and deleted pages are skipped.
 *
 * @param {readonly (string | { filename?: string, status?: string } | null | undefined)[] | null | undefined} files
 * @returns {string[]}
 */
function inferPathsFromFiles(files) {
  /** @type {string[]} */
  const paths = [];

  for (const file of files || []) {
    const filename = typeof file === 'string' ? file : file?.filename;
    // A deleted page has no route left to test; visiting it would report a 404
    // the PR caused on purpose.
    if (typeof file === 'object' && file?.status === 'removed') continue;
    if (!filename || /(?:^|\/)api\//.test(filename)) continue;

    /** @type {string | null} */
    let route = null;
    const appMatch = filename.match(APP_ROUTE);
    if (appMatch) {
      route = appMatch[1]
        .split('/')
        .filter((segment) => !/^\(.+\)$/.test(segment) && !segment.startsWith('@'))
        .join('/');
    } else if (APP_ROOT.test(filename)) {
      route = '';
    } else {
      const pagesMatch = filename.match(PAGES_ROUTE);
      if (pagesMatch && !/^_(?:app|document|error)$/.test(pagesMatch[1])) {
        route = pagesMatch[1].replace(/(?:^|\/)index$/, '');
      }
    }

    if (route === null || route.split('/').some((segment) => segment.includes('['))) continue;
    const normalized = `/${route}`.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/';
    if (!paths.includes(normalized)) paths.push(normalized);
  }

  return paths;
}

/**
 * @param {readonly string[] | null | undefined} configured
 * @param {readonly string[] | null | undefined} inferred
 * @returns {string[]} configured first, then inferred, without duplicates
 */
function mergePaths(configured, inferred) {
  return [...new Set([...(configured || []), ...(inferred || [])])];
}

/**
 * @param {string} p a route path or a journey name
 * @returns {string} a filename stem: "home" for "/", otherwise the path with unsafe characters replaced
 */
function safeFileStem(p) {
  if (p === '/' || p === '') return 'home';
  return String(p)
    .replace(/^\//, '')
    .replace(/\/$/, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 80);
}

/**
 * @param {readonly (Pick<import('./types').RouteResult, 'path' | 'status' | 'mismatch'> & { issues?: readonly unknown[] })[] | null | undefined} results
 * @returns {string} a markdown table, one row per route
 */
function renderVisualMarkdown(results) {
  const header = `| Path | Result | Runtime issues | Visual change |\n|---|---:|---:|---:|`;
  const rows = (results || [])
    .map((r) => {
      const mismatch = typeof r.mismatch === 'number' ? `${(r.mismatch * 100).toFixed(2)}%` : '';
      const issues = Array.isArray(r.issues) ? r.issues.length : 0;
      return `| \`${r.path}\` | **${r.status}** | ${issues || 'None'} | ${mismatch || 'None'} |`;
    })
    .join('\n');

  return `${header}\n${rows}`;
}

/** @type {ReadonlySet<string>} */
const JOURNEY_ACTIONS = new Set([
  'check',
  'click',
  'expectText',
  'expectUrl',
  'fill',
  'press',
  'select',
  'waitFor',
]);

/** @type {ReadonlySet<string>} */
const ACTIONS_REQUIRING_SELECTOR = new Set([
  'check',
  'click',
  'expectText',
  'fill',
  'press',
  'select',
  'waitFor',
]);

/** @type {ReadonlySet<string>} */
const ACTIONS_REQUIRING_VALUE = new Set([
  'expectText',
  'expectUrl',
  'fill',
  'press',
  'select',
]);

/**
 * @param {unknown} value
 * @param {string} label how the field is named in the error message
 * @param {number} maxLength
 */
function boundedString(value, label, maxLength) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  const normalized = value.trim();
  if (normalized.length > maxLength) {
    throw new Error(`${label} must be ${maxLength} characters or fewer.`);
  }
  return normalized;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validates journeys from a file or a tool call. Everything the engine later
 * relies on (known actions, the selector and value each action needs, bounded
 * lengths and counts, same-origin paths) is enforced here, so the result can
 * be trusted without further checks.
 *
 * @param {unknown} raw JSON text, `{ journeys: [...] }`, or a bare array
 * @returns {Journey[]}
 */
function parseJourneyConfig(raw) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (error) {
    throw new Error(`Journey file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }

  const source = Array.isArray(parsed) ? parsed : isPlainObject(parsed) ? parsed.journeys : undefined;
  if (!Array.isArray(source)) {
    throw new Error('Journey file must contain a "journeys" array.');
  }
  if (source.length > 10) {
    throw new Error('Journey file may contain at most 10 journeys.');
  }

  const seenNames = new Set();
  return source.map((/** @type {unknown} */ journey, journeyIndex) => {
    if (!isPlainObject(journey)) {
      throw new Error(`Journey ${journeyIndex + 1} must be an object.`);
    }

    const name = boundedString(journey.name, `Journey ${journeyIndex + 1} name`, 100);
    if (seenNames.has(name)) {
      throw new Error(`Journey names must be unique: "${name}" is repeated.`);
    }
    seenNames.add(name);

    const startPath = boundedString(
      journey.startPath,
      `Journey "${name}" startPath`,
      500,
    );
    if (!startPath.startsWith('/') || startPath.startsWith('//') || startPath.includes('\\')) {
      throw new Error(`Journey "${name}" startPath must be a relative path beginning with "/".`);
    }

    if (!Array.isArray(journey.steps) || journey.steps.length === 0) {
      throw new Error(`Journey "${name}" must contain at least one step.`);
    }
    if (journey.steps.length > 30) {
      throw new Error(`Journey "${name}" may contain at most 30 steps.`);
    }

    const steps = journey.steps.map((/** @type {unknown} */ step, stepIndex) => {
      const prefix = `Journey "${name}" step ${stepIndex + 1}`;
      if (!isPlainObject(step)) {
        throw new Error(`${prefix} must be an object.`);
      }
      const action = boundedString(step.action, `${prefix} action`, 40);
      if (!JOURNEY_ACTIONS.has(action)) {
        throw new Error(`${prefix} has unsupported action "${action}".`);
      }

      // The membership test above is what makes this a JourneyAction.
      /** @type {JourneyStep} */
      const normalized = { action: /** @type {JourneyAction} */ (action) };
      if (ACTIONS_REQUIRING_SELECTOR.has(action)) {
        normalized.selector = boundedString(step.selector, `${prefix} selector`, 500);
      }
      if (ACTIONS_REQUIRING_VALUE.has(action)) {
        normalized.value = boundedString(step.value, `${prefix} value`, 500);
      }
      if (
        action === 'expectUrl' &&
        normalized.value !== undefined &&
        (!normalized.value.startsWith('/') ||
          normalized.value.startsWith('//') ||
          normalized.value.includes('\\'))
      ) {
        throw new Error(`${prefix} expectUrl value must be a relative URL beginning with "/".`);
      }

      if (step.timeoutMs !== undefined) {
        const timeoutMs = Number(step.timeoutMs);
        if (!Number.isFinite(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 30_000) {
          throw new Error(`${prefix} timeoutMs must be between 1000 and 30000.`);
        }
        normalized.timeoutMs = Math.round(timeoutMs);
      }

      return normalized;
    });

    return { name, startPath, steps };
  });
}

/**
 * Replaces each `${NAME}` with that variable from `environment`.
 *
 * @param {string} value
 * @param {Environment} [environment]
 * @throws when a referenced variable is not defined, so a typo cannot type an empty string into a form
 */
function resolveJourneyValue(value, environment = process.env) {
  return String(value).replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (_match, name) => {
    if (!Object.prototype.hasOwnProperty.call(environment, name)) {
      throw new Error(`Journey value references missing environment variable ${name}.`);
    }
    return String(environment[name] ?? '');
  });
}

/**
 * @param {readonly (Pick<import('./types').JourneyResult, 'name' | 'status' | 'stepsCompleted' | 'stepCount' | 'error'> & { issues?: readonly unknown[] })[] | null | undefined} results
 * @returns {string} a markdown table, one row per journey; empty when there are none
 */
function renderJourneyMarkdown(results) {
  if (!results?.length) return '';
  const header = `| Journey | Result | Steps | Runtime issues | Failure |\n|---|---:|---:|---:|---|`;
  const rows = results
    .map((result) => {
      const issues = Array.isArray(result.issues) ? result.issues.length : 0;
      const steps = Number(result.stepsCompleted || 0);
      const name = String(result.name || '').replace(/\r?\n/g, ' ').replaceAll('|', '\\|');
      const failure = result.error
        ? normalizeVisibleText(result.error).replaceAll('|', '\\|').slice(0, 240)
        : 'None';
      return `| ${name} | **${result.status}** | ${steps}/${result.stepCount} | ${issues || 'None'} | ${failure} |`;
    })
    .join('\n');
  return `${header}\n${rows}`;
}

module.exports = {
  parsePaths,
  parseViewport,
  parseBoolean,
  normalizeVisibleText,
  inferPathsFromFiles,
  mergePaths,
  safeFileStem,
  renderVisualMarkdown,
  parseJourneyConfig,
  resolveJourneyValue,
  renderJourneyMarkdown,
};
