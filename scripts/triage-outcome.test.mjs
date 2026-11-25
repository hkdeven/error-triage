// Unit tests for the triage outcome step. Run with: node --test scripts/triage-outcome.test.mjs (npm run test:scripts).
// The app in these tests is the made-up example app of fixtures/example-app, which is not any real app.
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
  diagnosticsTable,
  PLAIN_SUMMARY_MAX,
  plainSummaryOf,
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
  route: '/jobs/:id',
  message: 'Something went wrong on the server. Try again, or report the problem.',
  first_seen: '2026-10-29T14:01:00Z',
  last_seen: '2026-10-29T14:40:00Z',
  sample: {
    error_id: '00000000-0000-0000-0000-000000000001',
    seen_at: '2026-10-29T14:40:00Z',
    page: 'https://example-app.test/jobs/demo-north-yard',
    record_module: 'Jobs',
    record_id: 'demo-north-yard',
    action: 'save',
    field: 'Special_Requirements',
    http_status: 500,
    server_ref: 'ab12cd34',
    build: 'abc1234 (test)',
    raw: 'Missing PLANNER_CLIENT_ID',
    browser: 'Chrome 130 on macOS',
    viewport: '1440x900',
    console_errors: ['POST save-job 500 | with a pipe', 'second'],
  },
};
const fixed = {
  outcome: 'fixed',
  title: 'Field edits on sample jobs save when the planner step is skipped',
  cause: 'save-job needed the planner secrets before saving anything.',
  fix: 'The save runs first; the planner step is skipped with a log row when the secrets are not set.',
  test: 'web/jobs/save.test.js: "a job with no planner id saves and skips the planner"',
  checks: ['make typecheck: exit 0', 'make test FILE=web/jobs/save.test.js: exit 0'],
  not_run: ['api/tests/db: no database here, runs in CI'],
  files: ['web/jobs/save.js', 'web/jobs/save.test.js'],
};
const SCRIPT = fileURLToPath(new URL('./triage-outcome.mjs', import.meta.url));
const EXAMPLE_CONFIG = fileURLToPath(new URL('../fixtures/example-app/config.json', import.meta.url));
// The example app's words, as fixtures/example-app/config.json holds them (a test below reads that file).
const EXAMPLE = { docs: 'docs/error-triage.md', resultsPage: 'the Errors tab at /admin/errors' };
const DIFF = ' web/jobs/save.js | 12 ++++---\n 1 file changed, 8 insertions(+), 4 deletions(-)\n';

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
    'server on /jobs/:id: Something went wrong on the server. Try again, or (e6d061c3)',
  );
});

test('diagnosticsTable: every known fact as a row, pipes escaped, empty facts left out', () => {
  const table = diagnosticsTable(payload);
  assert.match(table, /\| Fingerprint \| e6d061c3 \|/);
  assert.match(table, /\| Record \| Jobs demo-north-yard \|/);
  assert.match(table, /\| HTTP status \| 500 \|/);
  assert.match(table, /\| Console errors \| `POST save-job 500 \\\| with a pipe`<br>`second` \|/);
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
    app: EXAMPLE,
  });
  assert.match(body, /^Opened by the Error triage workflow/);
  assert.match(body, /nothing merges on its own/);
  assert.match(body, /## What people saw/);
  assert.match(body, /- Cause: save-job needed/);
  assert.match(body, /- Test: web\/jobs\/save\.test\.js/);
  assert.match(body, /## Diagnostics/);
  assert.match(body, /- make typecheck: exit 0/);
  assert.match(body, /- Not run here: api\/tests\/db/);
  assert.match(body, /## Files\n\n```\nweb\/jobs\/save\.js/);
  assert.match(body, /triage\/e6d061c3/);
  const longDashes = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);
  assert.doesNotMatch(body, longDashes, 'no long dashes');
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
    app: EXAMPLE,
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
    app: EXAMPLE,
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
    app: EXAMPLE,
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

const PLAIN =
  'Saving a change to a job failed because the planning step was not set up. The save now goes through and the planning step is skipped until it is set up.';

test('plainSummaryOf: Claude summary trimmed, with every run of white space as one space', () => {
  assert.equal(plainSummaryOf({ summary: PLAIN }), PLAIN);
  assert.equal(
    plainSummaryOf({ summary: '  \n The save failed.\r\n\r\n\tA fix   is proposed. \n' }),
    'The save failed. A fix is proposed.',
  );
});

test('plainSummaryOf: at most 400 characters, cut at the end of a word', () => {
  assert.equal(PLAIN_SUMMARY_MAX, 400);
  // Exactly the limit is kept whole.
  const exact = `${'word '.repeat(79)}fives`;
  assert.equal(exact.length, 400);
  assert.equal(plainSummaryOf({ summary: exact }), exact);
  // The limit falls inside a word: the whole word goes, and the space before it.
  const inside = `${'word '.repeat(79)}sixsix more`;
  const cut = plainSummaryOf({ summary: inside });
  assert.equal(cut, 'word '.repeat(79).trimEnd());
  assert.ok(inside.startsWith(`${cut} `), 'what is kept is whole words from the start');
  // The limit falls right after a word: that word stays.
  const after = `${'word '.repeat(79)}fives and more`;
  assert.equal(plainSummaryOf({ summary: after }), exact);
  // The cap is counted after the white space is collapsed, not before.
  assert.equal(plainSummaryOf({ summary: exact.replaceAll(' ', ' \n  ') }), exact);
  // One word longer than the limit has no boundary to cut at: it is cut at the limit.
  assert.equal(plainSummaryOf({ summary: 'x'.repeat(900) }), 'x'.repeat(400));
  // The same for a very long word after a few short ones: cut at the limit, never down to a stub.
  assert.equal(plainSummaryOf({ summary: `See ${'x'.repeat(900)}` }), `See ${'x'.repeat(396)}`);
  // Control characters are white space, so none reaches the function.
  assert.equal(plainSummaryOf({ summary: 'The save\u0000failed.\u001b \u0085It is fixed.\u007f' }), 'The save failed. It is fixed.');
  // Never half of a two-unit character at the cut.
  const pair = String.fromCodePoint(0x1d11e);
  const halved = plainSummaryOf({ summary: `${'x'.repeat(399)}${pair}${'x'.repeat(50)}` });
  assert.equal(halved, 'x'.repeat(399));
  // Half a character that came in alone goes too, short or long, wherever it sits; a whole one stays.
  assert.equal(plainSummaryOf({ summary: 'The save failed \ud83d' }), 'The save failed');
  assert.equal(plainSummaryOf({ summary: 'The save\ude00 failed' }), 'The save failed');
  assert.equal(plainSummaryOf({ summary: `The save failed ${pair}` }), `The save failed ${pair}`);
  assert.equal(plainSummaryOf({ summary: `${'a'.repeat(399)}\ude00 more words` }), 'a'.repeat(399));
  assert.equal(plainSummaryOf({ summary: `${'a'.repeat(398)}\ud83d${pair} more` }), 'a'.repeat(398));
  for (const long of [inside, after, 'x'.repeat(900), `${PLAIN} `.repeat(9)]) {
    const out = plainSummaryOf({ summary: long });
    assert.ok(out.length > 0 && out.length <= 400, String(out.length));
    assert.equal(out, out.trim());
  }
});

test('plainSummaryOf: nothing when Claude wrote none, only white space, or something that is not text', () => {
  for (const outcome of [
    null,
    undefined,
    {},
    fixed,
    { summary: '' },
    { summary: ' \n\t ' },
    { summary: null },
    { summary: 42 },
    { summary: ['The save failed.'] },
    { summary: { text: 'The save failed.' } },
    'not an object',
  ])
    assert.equal(plainSummaryOf(outcome), '', JSON.stringify(outcome));
});

test('run: the plain summary is a fourth output when Claude wrote one, and no output at all when not', () => {
  const folder = (outcome) => {
    const dir = mkdtempSync(join(tmpdir(), 'triage-'));
    writeFileSync(join(dir, 'payload.json'), JSON.stringify(payload));
    if (outcome !== undefined) writeFileSync(join(dir, 'outcome.json'), JSON.stringify(outcome));
    writeFileSync(join(dir, 'diff-stat.txt'), DIFF);
    return dir;
  };
  // A pull request and an issue alike; the note's sentence (summary) is as before.
  assert.deepEqual(run(folder({ ...fixed, summary: `  ${PLAIN}\n` }), EXAMPLE), {
    outcome: 'pr',
    title: `${fixed.title} (e6d061c3)`,
    summary: fixed.fix,
    plain_summary: PLAIN,
  });
  const issue = run(folder({ outcome: 'not_reproduced', cause: 'Needs a live session.', summary: PLAIN }), EXAMPLE);
  assert.equal(issue.outcome, 'issue');
  assert.equal(issue.summary, 'Could not be reproduced from the payload. Needs a live session.');
  assert.equal(issue.plain_summary, PLAIN);
  // None written, an empty one, no outcome file (Claude did not finish): the key is not there.
  for (const outcome of [fixed, { ...fixed, summary: '  ' }, { ...fixed, summary: 7 }, undefined])
    assert.equal('plain_summary' in run(folder(outcome), EXAMPLE), false, JSON.stringify(outcome));
  // The command line: one more line with it, the same three lines as before without it.
  const withIt = spawnSync('node', [SCRIPT, folder({ ...fixed, summary: 'The save\nfailed.' }), EXAMPLE_CONFIG], { encoding: 'utf8' });
  assert.equal(withIt.status, 0, withIt.stderr);
  assert.match(withIt.stdout, /^outcome=pr\ntitle=.+\nsummary=.+\nplain_summary=The save failed\.\n$/);
  const withoutIt = spawnSync('node', [SCRIPT, folder(fixed), EXAMPLE_CONFIG], { encoding: 'utf8' });
  assert.equal(withoutIt.status, 0, withoutIt.stderr);
  assert.match(withoutIt.stdout, /^outcome=pr\ntitle=.+\nsummary=.+\n$/);
  assert.doesNotMatch(withoutIt.stdout, /plain_summary/);
});

test('the plain summary changes nothing else: the body, the title and the note are the same with and without it', () => {
  const args = { payload, explanation: 'x', diffStat: DIFF, claude: null, exitText: '', kind: 'pr', app: EXAMPLE };
  const withIt = { ...fixed, summary: PLAIN };
  assert.equal(buildBody({ ...args, outcome: withIt }), buildBody({ ...args, outcome: fixed }));
  assert.equal(titleOf(payload, withIt), titleOf(payload, fixed));
  assert.equal(summaryOf(withIt, 'pr'), summaryOf(fixed, 'pr'));
  assert.equal(decide(withIt, DIFF), decide(fixed, DIFF));
});

test('run: reads the folder, writes pr-body.md and answers the three outputs on one line each', () => {
  const dir = mkdtempSync(join(tmpdir(), 'triage-'));
  writeFileSync(join(dir, 'payload.json'), JSON.stringify(payload));
  writeFileSync(join(dir, 'outcome.json'), JSON.stringify(fixed));
  writeFileSync(join(dir, 'explanation.md'), '## What people saw\n\nA field did not save.\n');
  writeFileSync(join(dir, 'claude.json'), JSON.stringify({ total_cost_usd: 3.5, num_turns: 40 }));
  writeFileSync(join(dir, 'claude-exit.txt'), 'claude exit 0\n');
  writeFileSync(join(dir, 'diff-stat.txt'), DIFF);
  const out = run(dir, EXAMPLE);
  assert.deepEqual(out, { outcome: 'pr', title: `${fixed.title} (e6d061c3)`, summary: fixed.fix });
  assert.ok(Object.values(out).every((v) => !/\n/.test(v)));
  assert.match(readFileSync(join(dir, 'pr-body.md'), 'utf8'), /cost \$3\.50, 40 turns/);
});

test('buildBody: each app reads in its own words, first line and footer, and those two values are the only difference', () => {
  const args = {
    payload,
    outcome: fixed,
    explanation: 'x',
    diffStat: DIFF,
    claude: null,
    exitText: '',
    kind: 'pr',
  };
  const ours = buildBody({ ...args, app: EXAMPLE });
  assert.ok(
    ours.startsWith(
      'Opened by the Error triage workflow from the error log (docs/error-triage.md). Review it like any other change; nothing merges on its own.\n\n',
    ),
  );
  assert.ok(
    ours.endsWith(
      '---\nError triage workflow. The branch is `triage/e6d061c3`; the Errors tab at /admin/errors shows this link beside every row of the group.',
    ),
  );
  const other = { docs: 'handbook/triage.md', resultsPage: 'the settings page /settings/problems' };
  const theirs = buildBody({ ...args, app: other });
  assert.match(
    theirs,
    /^Opened by the Error triage workflow from the error log \(handbook\/triage\.md\)\./,
  );
  assert.match(theirs, /; the settings page \/settings\/problems shows this link beside every row/);
  assert.doesNotMatch(theirs, /error-triage\.md|admin/);
  assert.equal(
    theirs.replace(other.docs, EXAMPLE.docs).replace(other.resultsPage, EXAMPLE.resultsPage),
    ours,
  );
  for (const kind of ['not_reproduced', 'fixed', 'not_fixed'])
    assert.match(
      buildBody({ ...args, outcome: { outcome: kind }, diffStat: '', kind: 'issue', app: other }),
      /^Opened by the Error triage workflow from the error log \(handbook\/triage\.md\)\. Claude /,
    );
});

test('appOf and appFromConfig: both of the app values are needed, from docs and resultsPage in the config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'triage-'));
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ ...EXAMPLE, repo: 'x/y' }));
  assert.deepEqual(appOf(appFromConfig(config)), EXAMPLE);
  assert.deepEqual(appFromConfig(EXAMPLE_CONFIG), EXAMPLE, "the example app's own config");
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
  const without = spawnSync('node', [SCRIPT, dir, config], { encoding: 'utf8', cwd: dir });
  assert.equal(without.status, 1);
  assert.equal(without.stdout, '');
  assert.match(without.stderr, /needs the app's "resultsPage"/);
  writeFileSync(config, JSON.stringify({ docs: 'docs/triage.md', resultsPage: 'the Errors tab' }));
  const withThem = spawnSync('node', [SCRIPT, dir, config], { encoding: 'utf8', cwd: dir });
  assert.equal(withThem.status, 0);
  assert.match(withThem.stdout, /^outcome=issue\ntitle=.+\nsummary=.+\n$/);
  assert.match(
    readFileSync(join(dir, 'issue-body.md'), 'utf8'),
    /\(docs\/triage\.md\)[^]*; the Errors tab shows this link/,
  );
});

test('the command line assumes no config: with none named it stops and writes nothing, wherever it runs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'triage-'));
  writeFileSync(join(dir, 'payload.json'), JSON.stringify(payload));
  // From this repository's root and from an empty folder alike: no path is tried on an app's behalf.
  for (const cwd of [fileURLToPath(new URL('..', import.meta.url)), dir]) {
    const noConfig = spawnSync('node', [SCRIPT, dir], { encoding: 'utf8', cwd });
    assert.equal(noConfig.status, 1);
    assert.equal(noConfig.stdout, '');
    assert.match(noConfig.stderr, /needs the app's "docs"/);
  }
  assert.equal(existsSync(join(dir, 'issue-body.md')), false);
});

test('the command line as the workflow runs it: the script by its path, the folder and a copy of the app config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'triage-'));
  writeFileSync(join(dir, 'payload.json'), JSON.stringify(payload));
  const out = spawnSync('node', [SCRIPT, dir, EXAMPLE_CONFIG], { encoding: 'utf8', cwd: dir });
  assert.equal(out.status, 0, out.stderr);
  const body = readFileSync(join(dir, 'issue-body.md'), 'utf8');
  assert.ok(
    body.startsWith(
      'Opened by the Error triage workflow from the error log (docs/error-triage.md). Claude reproduced it or got close, and a person needs to decide the fix; what it found is below.\n\n',
    ),
  );
  assert.ok(
    body.endsWith('the Errors tab at /admin/errors shows this link beside every row of the group.'),
  );
});

test('run: a folder with only the payload becomes an issue with a fallback title', () => {
  const dir = mkdtempSync(join(tmpdir(), 'triage-'));
  writeFileSync(join(dir, 'payload.json'), JSON.stringify(payload));
  writeFileSync(join(dir, 'claude.json'), 'not json at all');
  const out = run(dir, EXAMPLE);
  assert.equal(out.outcome, 'issue');
  assert.match(out.title, /server on \/jobs\/:id/);
  assert.match(readFileSync(join(dir, 'issue-body.md'), 'utf8'), /## Diagnostics/);
});
