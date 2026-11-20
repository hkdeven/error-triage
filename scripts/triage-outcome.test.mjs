// Unit tests for the triage outcome step. Run with: node --test tools/scripts/triage-outcome.test.mjs (npm run test:tools).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appFromConfig,
  appOf,
  buildBody,
  decide,
  DEFAULT_CONFIG,
  diagnosticsTable,
  run,
  runFacts,
  summaryOf,
  titleOf,
  TITLE_MAX,
} from './triage-outcome.mjs';

const payload = {
  fingerprint: 'e6d061c3',
  count: 3,
  kind: 'server',
  route: '/projects/:id',
  message: 'Something went wrong on the server. Try again, or report the problem.',
  first_seen: '2026-10-29T14:01:00Z',
  last_seen: '2026-10-29T14:40:00Z',
  sample: {
    error_id: '00000000-0000-0000-0000-000000000001',
    seen_at: '2026-10-29T14:40:00Z',
    page: 'https://a360-uat.netlify.app/projects/demo-torres-pot',
    record_module: 'Potentials',
    record_id: 'demo-torres-pot',
    action: 'save',
    field: 'Special_Requirements',
    http_status: 500,
    server_ref: 'ab12cd34',
    build: 'abc1234 (uat)',
    raw: 'Missing ZOHO_CLIENT_ID',
    browser: 'Chrome 130 on macOS',
    viewport: '1440x900',
    console_errors: ['POST crm-write 500 | with a pipe', 'second'],
  },
};
const fixed = {
  outcome: 'fixed',
  title: 'Field edits on demo records save in A360 when the CRM step is skipped',
  cause: 'crm-write needed the Zoho secrets before saving anything.',
  fix: 'The A360 save runs first; the CRM step is skipped with a log row when the secrets are not set.',
  test: 'packages/sync/src/write.test.ts: "a record with no Zoho id saves in A360 and skips the CRM"',
  checks: ['npm run typecheck: exit 0', 'npx vitest run packages/sync/src/write.test.ts: exit 0'],
  not_run: ['supabase/tests: no Postgres here, runs in CI'],
  files: ['packages/sync/src/write.ts', 'packages/sync/src/write.test.ts'],
};
// A360's words, as tools/triage/config.json holds them (a test below reads that file).
const A360 = { docs: 'docs/ERROR-TRIAGE.md', resultsPage: 'the settings page /settings/errors' };
const DIFF =
  ' packages/sync/src/write.ts | 12 ++++---\n 1 file changed, 8 insertions(+), 4 deletions(-)\n';

test('decide: a pull request only for a fixed outcome with a change in the tree', () => {
  assert.equal(decide(fixed, DIFF), 'pr');
  assert.equal(decide(fixed, ''), 'issue', 'fixed but nothing changed is an issue');
  assert.equal(decide({ outcome: 'not_reproduced' }, ''), 'issue');
  assert.equal(decide({ outcome: 'not_fixed' }, DIFF), 'issue');
  assert.equal(decide(null, DIFF), 'issue', 'no outcome file is an issue');
});

test('titleOf: Claude title cut to the limit with the fingerprint on the end; a fallback from the payload', () => {
  const t = titleOf(payload, fixed);
  assert.equal(t, `${fixed.title} (e6d061c3)`);
  const long = titleOf(payload, { title: 'x'.repeat(100) });
  assert.ok(long.length <= TITLE_MAX + ' (e6d061c3)'.length);
  assert.ok(long.endsWith('x (e6d061c3)'));
  assert.equal(
    titleOf(payload, null),
    'server on /projects/:id: Something went wrong on the server. Try again (e6d061c3)',
  );
});

test('diagnosticsTable: every known fact as a row, pipes escaped, empty facts left out', () => {
  const table = diagnosticsTable(payload);
  assert.match(table, /\| Fingerprint \| e6d061c3 \|/);
  assert.match(table, /\| Record \| Potentials demo-torres-pot \|/);
  assert.match(table, /\| HTTP status \| 500 \|/);
  assert.match(table, /\| Console errors \| `POST crm-write 500 \\\| with a pipe`<br>`second` \|/);
  const bare = diagnosticsTable({ fingerprint: 'a', sample: { page: 'x' } });
  assert.doesNotMatch(bare, /Record|HTTP status|Console errors/);
});

test('runFacts: the exit, the cost and the turns when Claude answered with JSON', () => {
  assert.equal(
    runFacts({ total_cost_usd: 1.234, num_turns: 17 }, 'claude exit 0\n'),
    'Claude Code exit 0, cost $1.23, 17 turns',
  );
  assert.equal(runFacts(null, ''), '');
  assert.equal(
    runFacts({ is_error: true }, 'claude exit 1'),
    'Claude Code exit 1, Claude Code reported an error',
  );
});

test('buildBody: the pull request body carries the explanation, the short facts, the diagnostics, the checks and the files', () => {
  const body = buildBody({
    payload,
    outcome: fixed,
    explanation: '## What people saw\n\nA field did not save.',
    diffStat: DIFF,
    claude: { total_cost_usd: 2 },
    exitText: 'claude exit 0',
    kind: 'pr',
    app: A360,
  });
  assert.match(body, /^Opened by the Error triage workflow/);
  assert.match(body, /nothing merges on its own/);
  assert.match(body, /## What people saw/);
  assert.match(body, /- Cause: crm-write needed/);
  assert.match(body, /- Test: packages\/sync\/src\/write\.test\.ts/);
  assert.match(body, /## Diagnostics/);
  assert.match(body, /- npm run typecheck: exit 0/);
  assert.match(body, /- Not run here: supabase\/tests/);
  assert.match(body, /## Files\n\n```\npackages\/sync\/src\/write\.ts/);
  assert.match(body, /triage\/e6d061c3/);
  assert.doesNotMatch(body, /[\u2013\u2014]/, 'no long dashes');
});

test('buildBody: an issue says why it is not a pull request, and stands without an explanation', () => {
  const none = buildBody({
    payload,
    outcome: null,
    explanation: '',
    diffStat: '',
    claude: null,
    exitText: '',
    kind: 'issue',
    app: A360,
  });
  assert.match(none, /a person needs to decide/);
  assert.match(none, /No explanation was written/);
  const notRepro = buildBody({
    payload,
    outcome: { outcome: 'not_reproduced', cause: 'Needs a live session.' },
    explanation: 'x',
    diffStat: '',
    claude: null,
    exitText: '',
    kind: 'issue',
    app: A360,
  });
  assert.match(notRepro, /could not make this fail from the payload/);
  const fixedNoDiff = buildBody({
    payload,
    outcome: fixed,
    explanation: 'x',
    diffStat: '',
    claude: null,
    exitText: '',
    kind: 'issue',
    app: A360,
  });
  assert.match(fixedNoDiff, /left no change in the tree/);
});

test('summaryOf: one line for the note column, under 300 characters', () => {
  assert.equal(summaryOf(fixed, 'pr'), fixed.fix);
  assert.equal(
    summaryOf({ outcome: 'not_reproduced', cause: 'Needs a live session.' }, 'issue'),
    'Could not be reproduced from the payload. Needs a live session.',
  );
  assert.equal(
    summaryOf({ outcome: 'not_fixed', cause: 'Two fixes are possible.' }, 'issue'),
    'Needs a person. Two fixes are possible.',
  );
  assert.ok(summaryOf({ outcome: 'fixed', fix: 'x'.repeat(400) }, 'pr').length <= 300);
});

test('run: reads the folder, writes pr-body.md and answers the three outputs on one line each', () => {
  const dir = mkdtempSync(join(tmpdir(), 'triage-'));
  writeFileSync(join(dir, 'payload.json'), JSON.stringify(payload));
  writeFileSync(join(dir, 'outcome.json'), JSON.stringify(fixed));
  writeFileSync(join(dir, 'explanation.md'), '## What people saw\n\nA field did not save.\n');
  writeFileSync(join(dir, 'claude.json'), JSON.stringify({ total_cost_usd: 3.5, num_turns: 40 }));
  writeFileSync(join(dir, 'claude-exit.txt'), 'claude exit 0\n');
  writeFileSync(join(dir, 'diff-stat.txt'), DIFF);
  const out = run(dir, A360);
  assert.deepEqual(out, { outcome: 'pr', title: `${fixed.title} (e6d061c3)`, summary: fixed.fix });
  assert.ok(Object.values(out).every((v) => !/\n/.test(v)));
  assert.match(readFileSync(join(dir, 'pr-body.md'), 'utf8'), /cost \$3\.50, 40 turns/);
});

test('buildBody: A360 reads exactly as before, first line and footer; another app reads in its own words', () => {
  const args = {
    payload,
    outcome: fixed,
    explanation: 'x',
    diffStat: DIFF,
    claude: null,
    exitText: '',
    kind: 'pr',
  };
  const ours = buildBody({ ...args, app: A360 });
  assert.ok(
    ours.startsWith(
      'Opened by the Error triage workflow from the error log (docs/ERROR-TRIAGE.md). Review it like any other change; nothing merges on its own.\n\n',
    ),
  );
  assert.ok(
    ours.endsWith(
      '---\nError triage workflow. The branch is `triage/e6d061c3`; the settings page /settings/errors shows this link beside every row of the group.',
    ),
  );
  const other = { docs: 'docs/triage.md', resultsPage: 'the Errors tab at /admin/errors' };
  const theirs = buildBody({ ...args, app: other });
  assert.match(
    theirs,
    /^Opened by the Error triage workflow from the error log \(docs\/triage\.md\)\./,
  );
  assert.match(theirs, /; the Errors tab at \/admin\/errors shows this link beside every row/);
  assert.doesNotMatch(theirs, /ERROR-TRIAGE|settings/);
  // The two values are the only difference between the two bodies.
  assert.equal(
    theirs.replace(other.docs, A360.docs).replace(other.resultsPage, A360.resultsPage),
    ours,
  );
  for (const kind of ['not_reproduced', 'fixed', 'not_fixed'])
    assert.match(
      buildBody({ ...args, outcome: { outcome: kind }, diffStat: '', kind: 'issue', app: other }),
      /^Opened by the Error triage workflow from the error log \(docs\/triage\.md\)\. Claude /,
    );
});

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = fileURLToPath(new URL('./triage-outcome.mjs', import.meta.url));

test('appOf and appFromConfig: both of the app values are needed, from docs and resultsPage in the config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'triage-'));
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ ...A360, repo: 'x/y' }));
  assert.deepEqual(appOf(appFromConfig(config)), A360);
  assert.deepEqual(appFromConfig(join(ROOT, DEFAULT_CONFIG)), A360, "A360's own config");
  assert.throws(() => appOf(appFromConfig(join(dir, 'missing.json'))), /needs the app's "docs"/);
  writeFileSync(config, 'not json');
  assert.throws(() => appOf(appFromConfig(config)), /needs the app's "docs"/);
  assert.throws(
    () => appOf({ docs: 'docs/x.md', resultsPage: ' ' }),
    /needs the app's "resultsPage"/,
  );
  assert.throws(() => appOf(undefined), /needs the app's "docs"/);
  writeFileSync(join(dir, 'payload.json'), JSON.stringify(payload));
  assert.throws(() => run(dir, { docs: 'docs/x.md' }), /resultsPage/);
  assert.equal(existsSync(join(dir, 'issue-body.md')), false, 'nothing is written without them');
});

test('the command line takes the app values from the config it is given and stops without them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'triage-'));
  writeFileSync(join(dir, 'payload.json'), JSON.stringify(payload));
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ docs: 'docs/triage.md' }));
  // Run from the folder, where there is no tools/triage/config.json either.
  const without = spawnSync('node', [SCRIPT, dir, config], { encoding: 'utf8', cwd: dir });
  assert.equal(without.status, 1);
  assert.equal(without.stdout, '');
  assert.match(without.stderr, /needs the app's "resultsPage"/);
  const noConfig = spawnSync('node', [SCRIPT, dir], { encoding: 'utf8', cwd: dir });
  assert.equal(noConfig.status, 1);
  assert.match(noConfig.stderr, /needs the app's "docs"/);
  writeFileSync(config, JSON.stringify({ docs: 'docs/triage.md', resultsPage: 'the Errors tab' }));
  const withThem = spawnSync('node', [SCRIPT, dir, config], { encoding: 'utf8', cwd: dir });
  assert.equal(withThem.status, 0);
  assert.match(withThem.stdout, /^outcome=issue\ntitle=.+\nsummary=.+\n$/);
  assert.match(
    readFileSync(join(dir, 'issue-body.md'), 'utf8'),
    /\(docs\/triage\.md\)[^]*; the Errors tab shows this link/,
  );
});

test('A360: the command as the workflow ran it before the split still works from the repo root, in the same words', () => {
  // `repository_dispatch` runs the workflow file of the default branch against a checkout of uat, so between this
  // reaching uat and reaching main the old workflow runs this script with the folder alone.
  const dir = mkdtempSync(join(tmpdir(), 'triage-'));
  writeFileSync(join(dir, 'payload.json'), JSON.stringify(payload));
  const old = spawnSync('node', ['tools/scripts/triage-outcome.mjs', dir], {
    encoding: 'utf8',
    cwd: ROOT,
  });
  assert.equal(old.status, 0, old.stderr);
  const body = readFileSync(join(dir, 'issue-body.md'), 'utf8');
  assert.ok(
    body.startsWith(
      'Opened by the Error triage workflow from the error log (docs/ERROR-TRIAGE.md). Claude reproduced it or got close, and a person needs to decide the fix; what it found is below.\n\n',
    ),
  );
  assert.ok(
    body.endsWith(
      'the settings page /settings/errors shows this link beside every row of the group.',
    ),
  );
});

test('A360: the workflows hand the script the config, and the document path they name is the config one', () => {
  const read = (name) => readFileSync(join(ROOT, '.github/workflows', name), 'utf8');
  const caller = read('error-triage.yml');
  assert.ok(caller.includes(`\n      config: ${DEFAULT_CONFIG}\n`));
  assert.ok(caller.includes(`\n      docs: ${A360.docs}\n`));
  const shared = read('triage.yml');
  assert.ok(shared.includes('\n  TRIAGE_CONFIG: ${{ inputs.config }}\n'));
  assert.ok(
    shared.includes(
      'node tools/scripts/triage-outcome.mjs .triage "$RUNNER_TEMP/triage-config.json" >> "$GITHUB_OUTPUT"',
    ),
  );
});

test('run: a folder with only the payload becomes an issue with a fallback title', () => {
  const dir = mkdtempSync(join(tmpdir(), 'triage-'));
  writeFileSync(join(dir, 'payload.json'), JSON.stringify(payload));
  writeFileSync(join(dir, 'claude.json'), 'not json at all');
  const out = run(dir, A360);
  assert.equal(out.outcome, 'issue');
  assert.match(out.title, /server on \/projects\/:id/);
  assert.match(readFileSync(join(dir, 'issue-body.md'), 'utf8'), /## Diagnostics/);
});
