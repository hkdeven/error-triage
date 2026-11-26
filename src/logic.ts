/**
 * The pure parts of an app's error-triage function (the shared error-triage repository, src/logic.ts, tested by
 * src/logic.test.ts there): the fingerprint of an error_log row, the grouping of a run's rows, what the GitHub
 * repository_dispatch carries, which groups to send and which only to count, and the workflow's callback.
 * Nothing here touches Deno, a database or the network; the app's index.ts wires those in through TriageDeps.
 *
 * App-neutral: nothing here names an app, a repository, a table or a folder. What differs from one app to the
 * next arrives as a TriageApp (the app's app.ts holds its own). Each app's function runs a copy of this file,
 * replaced by a pull request from the shared repository's release, never edited in the app.
 *
 * Statuses: new (grouped, nothing sent: no GitHub token, the send failed, or the workflow said the day's cap was
 * reached) > dispatched (GitHub has it) > pr_open (a pull request waits for review) or issue_open (Claude could not
 * reproduce or fix it; an issue says what it found) > fixed (the pull request merged) or ignored (a person decided to
 * leave it, or the check found that nothing needs to change; also every error seen on a developer's own machine,
 * which is never sent). A fixed fingerprint that comes back is sent again, and so is an ignored one, whoever
 * ignored it: it goes back to new with a note. "Comes back" means an error logged after the row was closed
 * (cameBack); errors logged before that and only grouped later are counted and leave it closed. A group seen only
 * on a developer's own machine never reopens anything.
 */

export const TRIAGE_STATUSES = ['new', 'dispatched', 'pr_open', 'issue_open', 'fixed', 'ignored'] as const;
export type TriageStatus = (typeof TRIAGE_STATUSES)[number];

/** What one app tells the triage about itself; every app-specific value the logic needs is here. */
export interface TriageApp {
  /** `owner/name`: the repository the dispatch goes to and the only one a callback's links may point at. */
  repo: string;
  /** The event_type of the repository_dispatch, the one the app's triage workflow listens for. */
  event: string;
  /** A path segment that starts with one of these is an id (the app's seed records), like a UUID or a number. */
  idPrefixes: readonly string[];
  /** A build label that ends with this was made on a developer's own machine. */
  localBuildSuffix: string;
}

/** How many rows one run reads, oldest first; the rest wait for the next quarter hour. */
export const TRIAGE_BATCH = 500;
/** How many new fingerprints one run sends to GitHub; the rest stay `new` and go on the next run. */
export const TRIAGE_DISPATCH_CAP = 5;
/** A fingerprint left `new` by a failed or capped send is sent again only after this long. */
export const TRIAGE_RETRY_MS = 24 * 60 * 60 * 1000;

/** public.error_log as the function reads it. */
export interface TriageErrorRow {
  id: string;
  created_at: string;
  kind: string;
  message: string;
  page: string;
  record_module: string | null;
  record_id: string | null;
  http_status: number | null;
  server_ref: string | null;
  build: string | null;
  details: Record<string, unknown> | null;
}

/** public.error_triage, one row per fingerprint. */
export interface TriageRow {
  fingerprint: string;
  kind: string;
  route: string;
  message: string;
  server_ref_prefix: string;
  first_seen: string;
  last_seen: string;
  count: number;
  status: TriageStatus;
  pr_url: string | null;
  issue_url: string | null;
  note: string | null;
  sample_error_id: string | null;
  dispatched_at: string | null;
  updated_at: string;
}

// ---------------------------------------------------------------------------------------------
// Fingerprint
// ---------------------------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The page's route with every id taken out: `/projects/403294` and `/projects/demo-torres-pot` are both
 * `/projects/:id` (where the app's id prefixes include `demo-`). A segment is an id when it is a UUID, carries a
 * digit, or starts with one of the app's id prefixes, whatever its case; the query string and the hash go. A page
 * that is not an address (a bare path, an empty string) is read as a path.
 */
export function routePattern(page: string, app: Pick<TriageApp, 'idPrefixes'>): string {
  let path = page.trim();
  try {
    path = new URL(path).pathname;
  } catch {
    path = path.split(/[?#]/)[0];
  }
  const prefixes = app.idPrefixes.filter(Boolean).map((p) => p.toLowerCase());
  const seeded = (seg: string) => prefixes.some((p) => seg.toLowerCase().startsWith(p));
  const parts = path
    .split('/')
    .filter(Boolean)
    .map((seg) => (UUID.test(seg) || /\d/.test(seg) || seeded(seg) ? ':id' : seg.toLowerCase()));
  return `/${parts.join('/')}`;
}

/**
 * The message with what varies taken out: lower case, one space between words, numbers as `#`, quoted values as
 * `"x"`, at most 200 characters. Two rows that say the same thing about different records read the same.
 */
export function normaliseMessage(message: string): string {
  return message
    .toLowerCase()
    .replace(/"[^"]*"|'[^']*'/g, '"x"')
    .replace(/\d+(\.\d+)?/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/**
 * The stable part of a server reference. The functions' references are eight random hex characters
 * (`_shared/http.ts` errorRef), different on every failure, so a bare one adds nothing; a namespaced one
 * (`crm-write:ab12cd34`, `books/ab12cd34`) contributes the name before the separator.
 */
export function serverRefPrefix(ref: string | null | undefined): string {
  if (!ref) return '';
  const m = /^([a-z][a-z0-9_-]*)[:/]/i.exec(ref.trim());
  return m ? m[1].toLowerCase() : '';
}

/** FNV-1a over the key, 32 bits as eight hex characters: short enough for a branch name, stable across runs. */
export function hashKey(key: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export interface Fingerprint {
  fingerprint: string;
  kind: string;
  route: string;
  message: string;
  serverRefPrefix: string;
}

/** The fingerprint of one row: the kind, the route pattern, the normalised message and the reference's prefix. */
export function fingerprintOf(row: Pick<TriageErrorRow, 'kind' | 'page' | 'message' | 'server_ref'>, app: Pick<TriageApp, 'idPrefixes'>): Fingerprint {
  const kind = row.kind.toLowerCase();
  const route = routePattern(row.page, app);
  const message = normaliseMessage(row.message);
  const prefix = serverRefPrefix(row.server_ref);
  return { fingerprint: hashKey([kind, route, message, prefix].join('|')), kind, route, message, serverRefPrefix: prefix };
}

// ---------------------------------------------------------------------------------------------
// Grouping
// ---------------------------------------------------------------------------------------------

export interface TriageGroup extends Fingerprint {
  /** The rows, oldest first. */
  rows: TriageErrorRow[];
  firstSeen: string;
  lastSeen: string;
  /** The newest row, the one whose diagnostics the dispatch carries. */
  sample: TriageErrorRow;
  /** True when every row came from a developer's own machine (localhost, a local build): counted, never sent. */
  local: boolean;
}

/** An error seen on a developer's machine, never on the test site or production. */
export function isLocalRow(row: Pick<TriageErrorRow, 'page' | 'build'>, app: Pick<TriageApp, 'localBuildSuffix'>): boolean {
  let host = '';
  try {
    host = new URL(row.page).hostname;
  } catch {
    host = '';
  }
  const localBuild = app.localBuildSuffix !== '' && (row.build ?? '').trimEnd().endsWith(app.localBuildSuffix);
  return /^(localhost|127\.0\.0\.1|\[::1\]|.*\.localhost)$/i.test(host) || localBuild;
}

/** The rows of one run grouped by fingerprint, oldest group first. */
export function groupByFingerprint(rows: TriageErrorRow[], app: Pick<TriageApp, 'idPrefixes' | 'localBuildSuffix'>): TriageGroup[] {
  const groups = new Map<string, TriageGroup>();
  const sorted = [...rows].sort((a, b) => a.created_at.localeCompare(b.created_at));
  for (const row of sorted) {
    const fp = fingerprintOf(row, app);
    const g = groups.get(fp.fingerprint);
    if (g) {
      g.rows.push(row);
      g.lastSeen = row.created_at;
      g.sample = row;
      g.local = g.local && isLocalRow(row, app);
    } else {
      groups.set(fp.fingerprint, { ...fp, rows: [row], firstSeen: row.created_at, lastSeen: row.created_at, sample: row, local: isLocalRow(row, app) });
    }
  }
  return [...groups.values()];
}

// ---------------------------------------------------------------------------------------------
// What GitHub receives
// ---------------------------------------------------------------------------------------------

/** The sample row's diagnostics as the workflow reads them; the person and their department never travel. */
export interface DispatchSample {
  error_id: string;
  seen_at: string;
  page: string;
  record_module: string | null;
  record_id: string | null;
  action: string | null;
  field: string | null;
  http_status: number | null;
  server_ref: string | null;
  build: string | null;
  /** What was thrown, in its own words, when the details carry it. */
  raw: string | null;
  browser: string | null;
  viewport: string | null;
  console_errors: string[];
}

/** The client_payload of the repository_dispatch (GitHub allows ten top-level keys; this has eight). */
export interface DispatchPayload {
  fingerprint: string;
  count: number;
  kind: string;
  route: string;
  message: string;
  first_seen: string;
  last_seen: string;
  sample: DispatchSample;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

export function dispatchPayload(group: TriageGroup, totalCount = group.rows.length): DispatchPayload {
  const s = group.sample;
  const d = s.details ?? {};
  const consoleErrors = Array.isArray(d.consoleErrors) ? d.consoleErrors.filter((x): x is string => typeof x === 'string').slice(-5) : [];
  return {
    fingerprint: group.fingerprint,
    count: totalCount,
    kind: group.kind,
    route: group.route,
    message: s.message,
    first_seen: group.firstSeen,
    last_seen: group.lastSeen,
    sample: {
      error_id: s.id,
      seen_at: s.created_at,
      page: s.page,
      record_module: s.record_module,
      record_id: s.record_id,
      action: str(d.action),
      field: str(d.field),
      http_status: s.http_status,
      server_ref: s.server_ref,
      build: s.build,
      raw: str(d.raw),
      browser: str(d.browser),
      viewport: str(d.viewport),
      console_errors: consoleErrors,
    },
  };
}

/** The body of POST /repos/{owner}/{repo}/dispatches. */
export function dispatchBody(payload: DispatchPayload, app: Pick<TriageApp, 'event'>): { event_type: string; client_payload: DispatchPayload } {
  return { event_type: app.event, client_payload: payload };
}

// ---------------------------------------------------------------------------------------------
// The plan for one run: which groups to send, which only to count
// ---------------------------------------------------------------------------------------------

export interface PlanItem {
  group: TriageGroup;
  /** The row as it will be written, before the send's outcome is known. */
  row: TriageRow;
  /** True when this run sends the group to GitHub. */
  send: boolean;
}

/**
 * Whether a closed row (fixed or ignored) came back: the group holds at least one error logged after the row was
 * closed. The time it was closed is the row's updated_at, which the callback and a person's own close set and a run
 * leaves alone for as long as the row stays closed (planRun). A time that is missing or cannot be read counts as
 * came back, which is what a fixed row always did. Times are compared to the millisecond.
 */
export function cameBack(existing: Pick<TriageRow, 'updated_at'>, group: Pick<TriageGroup, 'lastSeen'>): boolean {
  return !(Date.parse(group.lastSeen) <= Date.parse(existing.updated_at));
}

/**
 * Whether a fingerprint goes to GitHub this run: a fingerprint never seen; one left `new` whose last send is older
 * than a day (or never happened); one marked fixed or ignored that came back (cameBack). Never a local one and
 * never one GitHub already has (dispatched, pr_open, issue_open). At most TRIAGE_DISPATCH_CAP per run.
 */
export function shouldSend(existing: TriageRow | undefined, group: TriageGroup, now: Date): boolean {
  if (group.local) return false;
  if (!existing) return true;
  if (existing.status === 'fixed' || existing.status === 'ignored') return cameBack(existing, group);
  if (existing.status === 'new') {
    if (!existing.dispatched_at) return true;
    return now.getTime() - new Date(existing.dispatched_at).getTime() >= TRIAGE_RETRY_MS;
  }
  return false;
}

export function planRun(groups: TriageGroup[], existing: Map<string, TriageRow>, now: Date): PlanItem[] {
  const nowIso = now.toISOString();
  let sends = 0;
  return groups.map((group) => {
    const before = existing.get(group.fingerprint);
    const send = shouldSend(before, group, now) && sends < TRIAGE_DISPATCH_CAP;
    if (send) sends++;
    // A closed row (fixed or ignored) starts over only on an error logged after it was closed, and never on one from
    // a developer's own machine. Until then it stays closed, and keeps the time it was closed.
    const closed = before?.status === 'fixed' || before?.status === 'ignored';
    const back = !!before && closed && !group.local && cameBack(before, group);
    const status: TriageStatus = group.local ? (before?.status ?? 'ignored') : before && !back ? before.status : 'new';
    const row: TriageRow = {
      fingerprint: group.fingerprint,
      kind: group.kind,
      route: group.route,
      message: group.message,
      server_ref_prefix: group.serverRefPrefix,
      first_seen: before?.first_seen ?? group.firstSeen,
      last_seen: group.lastSeen > (before?.last_seen ?? '') ? group.lastSeen : (before?.last_seen ?? group.lastSeen),
      count: (before?.count ?? 0) + group.rows.length,
      status,
      pr_url: before?.pr_url ?? null,
      // A fixed one that came back drops its issue link; an ignored one keeps it, because its issue was never closed.
      issue_url: back && before?.status === 'fixed' ? null : (before?.issue_url ?? null),
      note: !back ? (before?.note ?? null) : before?.status === 'fixed' ? 'Came back after the fix.' : 'Came back after it was ignored.',
      sample_error_id: group.sample.id,
      dispatched_at: before?.dispatched_at ?? null,
      // A row that stays closed keeps the time it was closed, when that time can be read. A row first written for a
      // developer's own machine was closed by nobody: it takes the time of its first error, so an error from the
      // test site or production that was already logged, and is only read by a later run, still opens it.
      updated_at: before && closed && !back && !Number.isNaN(Date.parse(before.updated_at)) ? before.updated_at : !before && group.local ? group.firstSeen : nowIso,
    };
    return { group, row, send };
  });
}

// ---------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------

export interface TriageStore {
  /** The rows with no triaged_at, oldest first, at most `limit`. */
  untriaged(limit: number): Promise<TriageErrorRow[]>;
  /** The triage rows for these fingerprints. */
  existing(fingerprints: string[]): Promise<TriageRow[]>;
  /** Writes or replaces one triage row. */
  upsert(row: TriageRow): Promise<void>;
  /** Stamps error_log rows with their fingerprint and the time. */
  stamp(ids: string[], fingerprint: string, at: string): Promise<void>;
  /** Changes one triage row's status and links; answers false when there is no such fingerprint. */
  setResult(fingerprint: string, patch: Partial<Pick<TriageRow, 'status' | 'pr_url' | 'issue_url' | 'note' | 'updated_at'>>): Promise<boolean>;
}

export interface TriageDeps {
  /** This app's values: its repository, its dispatch event, what marks an id and a local build. */
  app: TriageApp;
  store: TriageStore;
  /** Sends one repository_dispatch; null when GITHUB_DISPATCH_TOKEN is not set. Throws on a refusal. */
  dispatch: ((body: ReturnType<typeof dispatchBody>) => Promise<void>) | null;
  /** TRIAGE_CALLBACK_SECRET, or null when not set (the callback is then refused). */
  callbackSecret: string | null;
  /** Compares two secrets in constant time. */
  sameSecret: (a: string, b: string) => boolean;
  now: () => Date;
  log?: (line: string) => void;
}

export interface RunResult {
  read: number;
  groups: number;
  sent: string[];
  counted: string[];
  local: string[];
  failed: { fingerprint: string; error: string }[];
  /** 'not_configured' when GITHUB_DISPATCH_TOKEN is not set: the groups are kept as new and nothing leaves. */
  skipped: 'not_configured' | null;
}

export async function runTriage(deps: TriageDeps): Promise<RunResult> {
  const now = deps.now();
  const nowIso = now.toISOString();
  const rows = await deps.store.untriaged(TRIAGE_BATCH);
  const groups = groupByFingerprint(rows, deps.app);
  const existing = new Map((await deps.store.existing(groups.map((g) => g.fingerprint))).map((r) => [r.fingerprint, r]));
  const plan = planRun(groups, existing, now);
  const out: RunResult = { read: rows.length, groups: groups.length, sent: [], counted: [], local: [], failed: [], skipped: deps.dispatch ? null : 'not_configured' };
  for (const item of plan) {
    const { group, row } = item;
    if (item.send && deps.dispatch) {
      try {
        await deps.dispatch(dispatchBody(dispatchPayload(group, row.count), deps.app));
        row.status = 'dispatched';
        row.dispatched_at = nowIso;
        row.note = null;
        out.sent.push(group.fingerprint);
      } catch (e) {
        row.status = 'new';
        row.dispatched_at = nowIso;
        row.note = `The send to GitHub failed: ${e instanceof Error ? e.message : String(e)}`;
        out.failed.push({ fingerprint: group.fingerprint, error: e instanceof Error ? e.message : String(e) });
        deps.log?.(`error-triage: ${group.fingerprint} not sent: ${row.note}`);
      }
    } else if (group.local) {
      out.local.push(group.fingerprint);
    } else {
      out.counted.push(group.fingerprint);
    }
    await deps.store.upsert(row);
    await deps.store.stamp(
      group.rows.map((r) => r.id),
      group.fingerprint,
      nowIso,
    );
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The workflow's callback
// ---------------------------------------------------------------------------------------------

export class TriageError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'TriageError';
  }
}

export interface ResultInput {
  fingerprint: string;
  status: TriageStatus;
  prUrl: string | null;
  issueUrl: string | null;
  note: string | null;
}

/** A link the callback may store: a pull request, an issue or a run of the app's repository, nothing else. */
export function isRepoUrl(v: unknown, app: Pick<TriageApp, 'repo'>): v is string {
  if (typeof v !== 'string') return false;
  const repo = app.repo.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  return new RegExp(`^https://github\\.com/${repo}/(pull|issues|actions/runs)/\\d+$`).test(v);
}

/** The callback's body checked: the fingerprint, one of the statuses, links in the app's repository, a short note. */
export function readResult(body: Record<string, unknown>, app: Pick<TriageApp, 'repo'>): ResultInput {
  const fingerprint = body.fingerprint;
  if (typeof fingerprint !== 'string' || !/^[0-9a-f]{8}$/.test(fingerprint)) throw new TriageError('fingerprint must be eight hex characters', 400);
  const status = body.status;
  if (typeof status !== 'string' || !(TRIAGE_STATUSES as readonly string[]).includes(status)) throw new TriageError(`status must be one of ${TRIAGE_STATUSES.join(', ')}`, 400);
  const prUrl = body.pr_url ?? null;
  if (prUrl !== null && !isRepoUrl(prUrl, app)) throw new TriageError(`pr_url must be a pull request of ${app.repo}`, 400);
  const issueUrl = body.issue_url ?? null;
  if (issueUrl !== null && !isRepoUrl(issueUrl, app)) throw new TriageError(`issue_url must be an issue of ${app.repo}`, 400);
  if (status === 'pr_open' && !prUrl) throw new TriageError('pr_open needs pr_url', 400);
  if (status === 'issue_open' && !issueUrl) throw new TriageError('issue_open needs issue_url', 400);
  const note = body.note ?? null;
  if (note !== null && (typeof note !== 'string' || note.length > 500)) throw new TriageError('note must be a string of at most 500 characters', 400);
  return { fingerprint, status: status as TriageStatus, prUrl: prUrl as string | null, issueUrl: issueUrl as string | null, note: note as string | null };
}

/** Checks the shared secret header; a missing secret on the server refuses every callback. */
export function checkCallbackSecret(given: string | null, deps: Pick<TriageDeps, 'callbackSecret' | 'sameSecret'>): void {
  if (!deps.callbackSecret) throw new TriageError('TRIAGE_CALLBACK_SECRET is not set on this project, so results are not taken.', 503);
  if (!given || !deps.sameSecret(given, deps.callbackSecret)) throw new TriageError('Wrong or missing triage secret', 401);
}

export async function applyResult(input: ResultInput, deps: Pick<TriageDeps, 'store' | 'now'>): Promise<void> {
  const patch: Partial<TriageRow> = { status: input.status, note: input.note, updated_at: deps.now().toISOString() };
  if (input.prUrl) patch.pr_url = input.prUrl;
  if (input.issueUrl) patch.issue_url = input.issueUrl;
  const found = await deps.store.setResult(input.fingerprint, patch);
  if (!found) throw new TriageError('No triage row carries that fingerprint', 404);
}

// ---------------------------------------------------------------------------------------------
// The request
// ---------------------------------------------------------------------------------------------

export interface TriageRequest {
  method: string;
  /** The last path segment after the function's name: '' for a plain call, 'result' for the callback. */
  path: string;
  body: Record<string, unknown>;
  /** True when the bearer is the project's service role key (pg_cron). */
  isService: boolean;
  /** The x-triage-secret header. */
  secretHeader: string | null;
}

export interface TriageOutcome {
  status: number;
  body: unknown;
}

/** `{ action: 'run' }` from pg_cron with the service role; `POST /result` from the workflow with the shared secret. */
export async function handle(req: TriageRequest, deps: TriageDeps): Promise<TriageOutcome> {
  if (req.method !== 'POST') return { status: 405, body: { error: 'POST only' } };
  const action = req.path === 'result' ? 'result' : req.body.action;
  if (action === 'result') {
    checkCallbackSecret(req.secretHeader, deps);
    const input = readResult(req.body, deps.app);
    await applyResult(input, deps);
    return { status: 200, body: { ok: true, fingerprint: input.fingerprint, status: input.status } };
  }
  if (action === 'run') {
    if (!req.isService) return { status: 403, body: { error: 'This job runs on a schedule; it cannot be started from the app.' } };
    return { status: 200, body: await runTriage(deps) };
  }
  return { status: 400, body: { error: 'action must be run, or POST /result with the triage secret' } };
}
