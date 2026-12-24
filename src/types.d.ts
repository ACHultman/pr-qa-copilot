/**
 * Shapes shared across the engine, the Action, and the MCP server.
 *
 * The source is plain CommonJS checked by `tsc --checkJs`. This file holds
 * the types that more than one module needs; anything local to a module is a
 * JSDoc typedef next to the code that uses it. Nothing here exists at runtime.
 */

export interface Viewport {
  width: number;
  height: number;
}

/** Variables a journey value may read through `${NAME}`. */
export type Environment = Record<string, string | undefined>;

export type IssueType = 'console' | 'page' | 'http' | 'network';

export interface Issue {
  type: IssueType;
  severity: 'error';
  message: string;
}

export type JourneyAction =
  | 'check'
  | 'click'
  | 'expectText'
  | 'expectUrl'
  | 'fill'
  | 'press'
  | 'select'
  | 'waitFor';

/** A step as parseJourneyConfig returns it: validated, trimmed, bounded. */
export interface JourneyStep {
  action: JourneyAction;
  /** Present for every action except expectUrl. */
  selector?: string;
  /** Present for fill, select, press, expectText and expectUrl. */
  value?: string;
  timeoutMs?: number;
}

export interface Journey {
  name: string;
  startPath: string;
  steps: JourneyStep[];
}

export type RouteStatus = 'PASSED' | 'RUNTIME_ISSUES' | 'VISUAL_DIFF' | 'ERROR';

export interface RouteResult {
  path: string;
  url: string;
  status: RouteStatus;
  /** Share of pixels that differ from the baseline, 0 to 1. null when not compared. */
  mismatch: number | null;
  issues: Issue[];
  screenshot: boolean;
  /** Set when status is ERROR: the navigation itself failed. */
  error?: string;
}

export interface FailedStep {
  /** 1-based. */
  number: number;
  action: JourneyAction;
  selector?: string;
}

export interface JourneyResult {
  name: string;
  startPath: string;
  /** URL the journey ended on. */
  url: string;
  status: 'PASSED' | 'RUNTIME_ISSUES' | 'ERROR';
  issues: Issue[];
  stepsCompleted: number;
  stepCount: number;
  screenshot: boolean;
  /** Relative to the run's output directory. */
  screenshotFile: string | null;
  /** null when the start navigation failed before any step ran. */
  failedStep?: FailedStep | null;
  error?: string;
}

/** The contents of summary.json. */
export interface Summary {
  baseUrl: string;
  viewport: Viewport;
  startedAt: string;
  durationMs: number;
  passed: boolean;
  issueCount: number;
  aborted?: true;
  results: RouteResult[];
  journeys: JourneyResult[];
}

/**
 * What toReport accepts. summary.json files written by 0.5.x and earlier lack the
 * fields marked optional, and the MCP server reads those from disk.
 */
export type StoredSummary = Pick<Summary, 'baseUrl' | 'results' | 'journeys'> &
  Partial<Omit<Summary, 'baseUrl' | 'results' | 'journeys'>>;

export interface Progress {
  /** Routes and journeys finished so far. */
  completed: number;
  total: number;
  /** The route path or journey name that just finished. */
  label: string;
}

export interface QAOptions {
  baseUrl: string;
  paths?: string[];
  /** Parsed with parseJourneyConfig. */
  journeys?: Journey[];
  viewport: Viewport;
  /** Where screenshots, summary.json and index.html go. */
  outDir: string;
  /** Committed baseline PNGs, used when enableDiffs is set. */
  baselineDir?: string | null;
  enableDiffs?: boolean;
  waitAfterLoadMs?: number;
  ignoreConsolePatterns?: string[];
  /** Sent only on requests to baseUrl's origin. */
  requestHeaders?: Record<string, string>;
  journeyEnv?: Environment;
  /** How many routes are loaded at once. Journeys always run one at a time. */
  concurrency?: number;
  /** Closes the browser and returns what finished. */
  signal?: AbortSignal;
  onProgress?: (progress: Progress) => void;
  launch?: () => Promise<import('playwright').Browser>;
}

export interface QARun {
  outDir: string;
  results: RouteResult[];
  journeys: JourneyResult[];
  summary: Summary;
}

export interface ReportIssue {
  type: string;
  message: string;
}

export interface ReportRoute {
  path: string;
  url: string;
  status: RouteStatus;
  issues: ReportIssue[];
  error?: string;
  visualMismatch?: number;
  /** Absolute path. Only present when the report was built with an artifactDir. */
  screenshotFile?: string;
}

export interface ReportJourney {
  name: string;
  startPath: string;
  url: string;
  status: JourneyResult['status'];
  stepsCompleted: number;
  stepCount: number;
  issues: ReportIssue[];
  error?: string;
  failedStep?: FailedStep;
  screenshotFile?: string;
}

/**
 * The shape the MCP tools return and the PR comment embeds.
 *
 * A type alias, not an interface, so that it is assignable to the
 * `Record<string, unknown>` MCP wants for structuredContent.
 */
export type Report = {
  baseUrl: string;
  passed: boolean;
  issueCount: number;
  routes: ReportRoute[];
  journeys: ReportJourney[];
  aborted?: true;
  startedAt?: string;
  durationMs?: number;
};

/** A file from the pull request, as GitHub's "list files" returns it. */
export interface ChangedFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
}

/*
 * GitHub, as far as this code needs it.
 *
 * Functions that talk to GitHub take one of these narrow clients instead of
 * the whole Octokit type. The real Octokit satisfies each of them (src/run.js
 * is where that is checked), and a test can pass a three-method fake without
 * casting.
 */

export interface Deployment {
  id: number;
  environment?: string;
  transient_environment?: boolean;
  production_environment?: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface DeploymentStatus {
  id?: number;
  state: string;
  environment_url?: string;
  created_at?: string;
  updated_at?: string;
}

export interface DeploymentsClient {
  rest: {
    repos: {
      listDeployments(params: {
        owner: string;
        repo: string;
        sha: string;
        per_page: number;
      }): Promise<{ data: Deployment[] }>;
      listDeploymentStatuses(params: {
        owner: string;
        repo: string;
        deployment_id: number;
        per_page: number;
      }): Promise<{ data: DeploymentStatus[] }>;
    };
  };
}

export interface IssueComment {
  id: number;
  body?: string | null;
  /** Present on real comments. Deliberately not used to decide whose comment it is. */
  user?: { type?: string } | null;
}

export interface CommentsClient {
  /** Every comment on the issue or pull request, oldest first. */
  list(params: { owner: string; repo: string; issue_number: number }): Promise<IssueComment[]>;
  update(params: { owner: string; repo: string; comment_id: number; body: string }): Promise<unknown>;
  create(params: {
    owner: string;
    repo: string;
    issue_number: number;
    body: string;
  }): Promise<{ data: { id: number } }>;
}
