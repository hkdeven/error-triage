// Tests for the reusable workflow's choice of AI provider and its no-sign-in path. Run with:
// node --test scripts/triage-workflow.test.mjs (npm run test:scripts). The steps' own shell scripts are taken out of
// .github/workflows/triage.yml and run here with bash, as GitHub runs them, so what is tested is what runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const SHARED = readFileSync(join(root, '.github/workflows/triage.yml'), 'utf8');

/** One step of the triage job by its name: its `if:`, its env (name to raw value) and its `run: |` script. */
const step = (name) => {
  const lines = SHARED.split('\n');
  const start = lines.indexOf(`      - name: ${name}`);
  assert.ok(start >= 0, `the workflow has a step named ${name}`);
  let end = lines.findIndex((l, i) => i > start && /^      - /.test(l));
  if (end < 0) end = lines.length;
  const body = lines.slice(start + 1, end);
  const ifLine = body.find((l) => l.startsWith('        if: '));
  const env = {};
  const envAt = body.indexOf('        env:');
  if (envAt >= 0)
    for (const l of body.slice(envAt + 1)) {
      const m = /^          ([A-Z_]+): (.*)$/.exec(l);
      if (!m) break;
      env[m[1]] = m[2];
    }
  const runAt = body.indexOf('        run: |');
  const run = runAt < 0 ? '' : body.slice(runAt + 1).filter((l) => l.startsWith('          ') || l === '').map((l) => l.slice(10)).join('\n');
  return { if: ifLine ? ifLine.slice(12) : '', env, run };
};

const tmp = () => mkdtempSync(join(tmpdir(), 'triage-workflow-'));

/** Runs a script the way GitHub runs a `run:` step: bash, -e and pipefail, no profile. */
const bash = (script, env) =>
  spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
  });

/** The step outputs a run wrote to GITHUB_OUTPUT. */
const outputs = (file) =>
  Object.fromEntries(
    readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );

const AWS = { AWS_ACCESS_KEY_ID: 'test-key-id', AWS_SECRET_ACCESS_KEY: 'test-secret', AWS_REGION: 'us-east-1' };

/** Runs the provider step with the given secrets and model input; returns its outputs and output text. */
const choose = (secrets, model = '') => {
  const out = join(tmp(), 'output');
  writeFileSync(out, '');
  const r = bash(step('Choose the AI provider').run, { ...secrets, MODEL: model, GITHUB_OUTPUT: out, TRIAGE_DOCS: 'docs/error-triage.md' });
  assert.equal(r.status, 0, r.stderr);
  return { out: outputs(out), text: r.stdout };
};

test('the provider: Bedrock when the three AWS secrets are set, even with ANTHROPIC_API_KEY too', () => {
  assert.deepEqual(choose({ ...AWS, ANTHROPIC_API_KEY: 'test-api-key' }).out, {
    ready: 'true',
    provider: 'bedrock',
    model: 'us.anthropic.claude-opus-5-5',
  });
  assert.deepEqual(choose(AWS, 'us.anthropic.other-model').out.model, 'us.anthropic.other-model');
});

test('the provider: the Claude API when an AWS secret is missing and ANTHROPIC_API_KEY is set, as before', () => {
  for (const missing of Object.keys(AWS)) {
    const secrets = { ...AWS, [missing]: '', ANTHROPIC_API_KEY: 'test-api-key' };
    assert.deepEqual(choose(secrets).out, { ready: 'true', provider: 'api', model: 'claude-opus-5-5' }, missing);
  }
  assert.equal(choose({ ANTHROPIC_API_KEY: 'test-api-key' }, 'claude-other').out.model, 'claude-other');
});

test('the provider: neither is not ready, and the message names the AWS secrets first', () => {
  const { out, text } = choose({ AWS_REGION: 'us-east-1' });
  assert.deepEqual(out, { ready: 'false' });
  assert.match(text, /^::error::No AI sign-in is set/m);
  assert.ok(text.indexOf('AWS_ACCESS_KEY_ID') < text.indexOf('ANTHROPIC_API_KEY'));
  assert.ok(text.includes('AWS_SECRET_ACCESS_KEY') && text.includes('AWS_REGION'));
});

/** A value of the Run step's env as GitHub would give it, for the provider the first step chose. */
const evaluate = (raw, chosen, secrets) => {
  const m = /^\$\{\{ steps\.key\.outputs\.provider == '(\w+)' && (.+) \|\| '' \}\}$/.exec(raw);
  if (!m) {
    const plain = /^\$\{\{ steps\.key\.outputs\.(\w+) \}\}$/.exec(raw);
    if (plain) return chosen[plain[1]] ?? '';
    return raw.replace(/^'(.*)'$/, '$1');
  }
  if (chosen.provider !== m[1]) return '';
  const value = m[2];
  if (/^'.*'$/.test(value)) return value.slice(1, -1);
  const secret = /^secrets\.([A-Z_]+)$/.exec(value);
  if (secret) return secrets[secret[1]] ?? '';
  const output = /^steps\.key\.outputs\.(\w+)$/.exec(value);
  assert.ok(output, `an env value the test can read: ${raw}`);
  return chosen[output[1]] ?? '';
};

/** The environment Claude Code starts with: the Run step's env, then its script up to the call. */
const claudeEnv = (secrets, model = '') => {
  const chosen = choose(secrets, model).out;
  const run = step('Run Claude Code');
  const env = Object.fromEntries(Object.entries(run.env).map(([k, v]) => [k, evaluate(v, chosen, secrets)]));
  const before = run.run.slice(0, run.run.indexOf('set +e'));
  const r = bash(`${before}\nenv`, env);
  assert.equal(r.status, 0, r.stderr);
  const seen = Object.fromEntries(
    r.stdout
      .split('\n')
      .filter((l) => /^(CLAUDE_CODE_|AWS_|ANTHROPIC_|MODEL=)/.test(l))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
  return seen;
};

test('Claude Code on Bedrock: the Bedrock switch, the region and the keys, the Opus 5.5 profile, and no ANTHROPIC_API_KEY', () => {
  assert.deepEqual(claudeEnv({ ...AWS, ANTHROPIC_API_KEY: 'test-api-key' }), {
    CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    AWS_ACCESS_KEY_ID: 'test-key-id',
    AWS_SECRET_ACCESS_KEY: 'test-secret',
    AWS_REGION: 'us-east-1',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'us.anthropic.claude-opus-5-5',
    MODEL: 'us.anthropic.claude-opus-5-5',
  });
  assert.equal(claudeEnv({ ...AWS, AWS_SESSION_TOKEN: 'test-session' }).AWS_SESSION_TOKEN, 'test-session');
});

test('Claude Code on the Claude API: the key and claude-opus-5-5, as before, and nothing of AWS', () => {
  assert.deepEqual(claudeEnv({ AWS_REGION: 'us-east-1', ANTHROPIC_API_KEY: 'test-api-key' }), {
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ANTHROPIC_API_KEY: 'test-api-key',
    MODEL: 'claude-opus-5-5',
  });
});

test('Claude Code is given the chosen model and keeps its turn and spend guards', () => {
  const { run } = step('Run Claude Code');
  assert.ok(run.includes('--model "$MODEL" \\'));
  assert.doesNotMatch(run, /--model claude/);
  assert.ok(run.includes('--max-turns 120 \\'));
  assert.ok(run.includes('--max-budget-usd 20 \\'));
});

test('with no AI sign-in nothing is rendered, run or opened', () => {
  for (const name of ['Render the prompt and the allowed tools', 'Run Claude Code', 'Read the outcome'])
    assert.ok(step(name).if.includes("steps.key.outputs.ready == 'true'"), name);
  // The pull request and the issue need an outcome, which only Read the outcome gives.
  assert.ok(step('Open the pull request').if.includes("steps.outcome.outputs.outcome == 'pr'"));
  assert.ok(step('Open the issue').if.includes("steps.outcome.outputs.outcome == 'issue'"));
});

/** Runs Tell the function with a curl that writes the body it is given; returns that body. */
const tell = (env) => {
  const dir = tmp();
  writeFileSync(join(dir, 'curl'), `#!/bin/bash\nwhile [ $# -gt 0 ]; do [ "$1" = "-d" ] && printf '%s' "$2" > "${dir}/body.json"; shift; done\n`);
  chmodSync(join(dir, 'curl'), 0o755);
  const r = bash(step('Tell the function').run, {
    FINGERPRINT: 'a1b2c3d4',
    TRIAGE_DOCS: 'docs/error-triage.md',
    RESULT_URL: 'https://example.test/result',
    TRIAGE_CALLBACK_SECRET: 'test-callback',
    GITHUB_REPOSITORY: 'Some-Org/some-app',
    GITHUB_RUN_ID: '42',
    ...env,
    PATH: `${dir}:${process.env.PATH}`,
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(readFileSync(join(dir, 'body.json'), 'utf8'));
};

test('with no AI sign-in the function is told the group is still new, so it is sent again once the sign-in is set', () => {
  assert.deepEqual(tell({ AI_READY: 'false' }), {
    fingerprint: 'a1b2c3d4',
    status: 'new',
    note: 'No AI sign-in is set for the triage (docs/error-triage.md); sent again once it is.',
  });
});

test('a refused sign-in or model: Claude Code leaves its stderr, the check reads it, and nothing is opened', () => {
  assert.ok(step('Run Claude Code').run.includes('--output-format json > .triage/claude.json 2> .triage/claude-stderr.txt'));
  const check = step('Check the provider took the sign-in');
  assert.ok(check.if.includes("steps.key.outputs.ready == 'true'"));
  assert.equal(check.env.PROVIDER, '${{ steps.key.outputs.provider }}');
  // Read the outcome, and so the pull request and the issue, run only when the check says not refused.
  assert.ok(step('Read the outcome').if.includes("steps.access.outputs.refused == 'false'"));

  // The check as the workflow runs it, on the folder a refused Bedrock run leaves.
  const dir = tmp();
  const folder = join(dir, '.triage');
  const out = join(dir, 'output');
  writeFileSync(out, '');
  spawnSync('mkdir', [folder]);
  writeFileSync(join(folder, 'claude.json'), JSON.stringify({ type: 'result', is_error: true, result: "API Error: 403 You don't have access to the model with the specified model ID." }));
  writeFileSync(join(folder, 'claude-exit.txt'), 'claude exit 1\n');
  const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', check.run], {
    cwd: dir,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, TRIAGE_SHARED: root, TRIAGE_DOCS: 'docs/error-triage.md', PROVIDER: 'bedrock', GITHUB_OUTPUT: out },
  });
  assert.equal(r.status, 0, r.stderr);
  const note = "AWS Bedrock refused the triage's sign-in or model access (docs/error-triage.md); sent again once it is fixed.";
  assert.deepEqual(outputs(out), { refused: 'true', note });

  // The function is told the group is still new with that note, as with no sign-in.
  assert.deepEqual(tell({ AI_READY: 'true', REFUSED_NOTE: note }), { fingerprint: 'a1b2c3d4', status: 'new', note });
});

test('the other callbacks are as before', () => {
  assert.equal(tell({ AI_READY: 'true', ISSUE_URL: 'https://github.com/Some-Org/some-app/issues/7', SUMMARY: 's' }).status, 'issue_open');
  assert.equal(tell({ AI_READY: 'true', PR_URL: 'https://github.com/Some-Org/some-app/pull/8', SUMMARY: 's' }).status, 'pr_open');
  // A run that stopped before the provider was chosen (an install that failed) is "did not finish", as before.
  assert.match(tell({ AI_READY: '' }).note, /^The triage run did not finish: https:\/\/github\.com\/Some-Org\/some-app\/actions\/runs\/42$/);
});

const PR = 'https://github.com/Some-Org/some-app/pull/8';
const ISSUE = 'https://github.com/Some-Org/some-app/issues/7';
const PLAIN = 'Saving a change to a job failed because the planning step was not set up. A fix is proposed.';

test('the plain summary: a pull request or an issue carries it as a top-level summary, and nothing else changes', () => {
  assert.equal(step('Tell the function').env.PLAIN_SUMMARY, '${{ steps.outcome.outputs.plain_summary }}');
  assert.deepEqual(tell({ AI_READY: 'true', PR_URL: PR, SUMMARY: 'The note.', PLAIN_SUMMARY: PLAIN }), {
    fingerprint: 'a1b2c3d4',
    status: 'pr_open',
    pr_url: PR,
    note: 'The note.',
    summary: PLAIN,
  });
  assert.deepEqual(tell({ AI_READY: 'true', ISSUE_URL: ISSUE, SUMMARY: 'The note.', PLAIN_SUMMARY: PLAIN }), {
    fingerprint: 'a1b2c3d4',
    status: 'issue_open',
    issue_url: ISSUE,
    note: 'The note.',
    summary: PLAIN,
  });
  // Claude's words are a value all the way: quotes, a dollar and a backtick arrive as written and run nothing.
  const odd = 'It said "no" to $(whoami) and `id`; that\'s all \\ {"summary":1}';
  assert.equal(tell({ AI_READY: 'true', PR_URL: PR, SUMMARY: 's', PLAIN_SUMMARY: odd }).summary, odd);
});

test('the plain summary: without one the body is exactly the one before v1.2.0, with no summary key at all', () => {
  const pr = { fingerprint: 'a1b2c3d4', status: 'pr_open', pr_url: PR, note: 'The note.' };
  const issue = { fingerprint: 'a1b2c3d4', status: 'issue_open', issue_url: ISSUE, note: 'The note.' };
  // An empty output (Claude wrote none) and no such output at all (an outcome script from before it existed).
  for (const none of [{ PLAIN_SUMMARY: '' }, {}]) {
    assert.deepEqual(tell({ AI_READY: 'true', PR_URL: PR, SUMMARY: 'The note.', ...none }), pr);
    assert.deepEqual(tell({ AI_READY: 'true', ISSUE_URL: ISSUE, SUMMARY: 'The note.', ...none }), issue);
  }
});

test('the plain summary: a result that opened nothing never carries one, even if an output was left', () => {
  const note = "AWS Bedrock refused the triage's sign-in or model access (docs/error-triage.md); sent again once it is fixed.";
  for (const env of [{ AI_READY: 'false' }, { AI_READY: 'true', REFUSED_NOTE: note }, { AI_READY: 'true' }, { AI_READY: '' }]) {
    const body = tell({ ...env, PLAIN_SUMMARY: PLAIN });
    assert.deepEqual(Object.keys(body), ['fingerprint', 'status', 'note'], JSON.stringify(env));
    assert.equal(body.status, 'new');
  }
});

/** Runs Read the outcome on a folder holding this outcome.json and this diff stat; returns the step outputs. */
const outcomeOutputs = (outcome, diffStat = ' web/jobs/save.js | 2 +-\n') => {
  const read = step('Read the outcome');
  {
    const dir = tmp();
    const out = join(dir, 'output');
    writeFileSync(out, '');
    spawnSync('mkdir', [join(dir, '.triage')]);
    writeFileSync(join(dir, '.triage/payload.json'), JSON.stringify({ fingerprint: 'a1b2c3d4', kind: 'save', route: '/jobs/:id', message: 'Not saved.' }));
    if (outcome) writeFileSync(join(dir, '.triage/outcome.json'), JSON.stringify(outcome));
    writeFileSync(join(dir, '.triage/diff-stat.txt'), diffStat);
    // The step reads the config from git; here the example app's config is put where the step leaves it.
    const config = readFileSync(join(root, 'fixtures/example-app/config.json'), 'utf8');
    writeFileSync(join(dir, 'triage-config.json'), config);
    const script = read.run.split('\n').filter((l) => !l.startsWith('git show ')).join('\n');
    assert.ok(script.includes('triage-outcome.mjs'), 'the outcome script is what is left to run');
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, TRIAGE_SHARED: root, RUNNER_TEMP: dir, GITHUB_OUTPUT: out },
    });
    assert.equal(r.status, 0, r.stderr);
    return { ...outputs(out), dir };
  }
};

test('the plain summary: from outcome.json through the outcome script and the step to the body, as the workflow runs them', () => {
  const base = { outcome: 'fixed', title: 'Jobs save again', fix: 'The save runs first.' };
  const withIt = outcomeOutputs({ ...base, summary: `  ${PLAIN}\n\n` });
  assert.equal(withIt.plain_summary, PLAIN);
  assert.deepEqual(tell({ AI_READY: 'true', PR_URL: PR, SUMMARY: withIt.summary, PLAIN_SUMMARY: withIt.plain_summary }), {
    fingerprint: 'a1b2c3d4',
    status: 'pr_open',
    pr_url: PR,
    note: 'The save runs first.',
    summary: PLAIN,
  });
  // 400 characters at most reach the function, whole words only.
  const long = outcomeOutputs({ ...base, summary: `${PLAIN} `.repeat(9) });
  const sent = tell({ AI_READY: 'true', PR_URL: PR, SUMMARY: long.summary, PLAIN_SUMMARY: long.plain_summary }).summary;
  assert.ok(sent.length <= 400 && sent.length > 300, String(sent.length));
  assert.ok(`${PLAIN} `.repeat(9).startsWith(`${sent} `));
  // Claude wrote none, or left no outcome at all: no output, so no field.
  for (const outcome of [base, { ...base, summary: ' ' }, null]) {
    const o = outcomeOutputs(outcome);
    assert.equal('plain_summary' in o, false);
    const body = tell({ AI_READY: 'true', ISSUE_URL: ISSUE, SUMMARY: o.summary, PLAIN_SUMMARY: o.plain_summary ?? '' });
    assert.deepEqual(Object.keys(body), ['fingerprint', 'status', 'issue_url', 'note']);
  }
});

// Nothing to do (v1.3.0).
const REASON = 'The person was offline when they saved, and the page told them to try again.';
const NOTHING = { outcome: 'nothing_to_do', title: 'Saving offline shows the right message', reason: REASON, summary: PLAIN, cause: 'The request never left the browser.' };

test('nothing to do: the function is told ignored with the reason and the plain summary, and no link', () => {
  assert.equal(step('Tell the function').env.OUTCOME, '${{ steps.outcome.outputs.outcome }}');
  assert.deepEqual(tell({ AI_READY: 'true', OUTCOME: 'nothing', SUMMARY: REASON, PLAIN_SUMMARY: PLAIN }), {
    fingerprint: 'a1b2c3d4',
    status: 'ignored',
    note: REASON,
    summary: PLAIN,
  });
  // No plain summary: no summary key, as for a pull request or an issue.
  for (const none of [{ PLAIN_SUMMARY: '' }, {}])
    assert.deepEqual(tell({ AI_READY: 'true', OUTCOME: 'nothing', SUMMARY: REASON, ...none }), { fingerprint: 'a1b2c3d4', status: 'ignored', note: REASON });
  // The reason is a value all the way.
  const odd = 'It said "no" to $(whoami) and `id`; that\'s all \\ {"status":"fixed"}';
  assert.deepEqual(tell({ AI_READY: 'true', OUTCOME: 'nothing', SUMMARY: odd }), { fingerprint: 'a1b2c3d4', status: 'ignored', note: odd });
});

test('nothing to do: ignored is never sent without a reason, by another outcome, or when the run did not happen', () => {
  // No reason reached the step: the run is "did not finish", so the group stays new and is sent again.
  assert.equal(tell({ AI_READY: 'true', OUTCOME: 'nothing', SUMMARY: '' }).status, 'new');
  // An issue or a pull request that was opened wins over the word.
  assert.equal(tell({ AI_READY: 'true', OUTCOME: 'nothing', SUMMARY: REASON, ISSUE_URL: ISSUE }).status, 'issue_open');
  assert.equal(tell({ AI_READY: 'true', OUTCOME: 'nothing', SUMMARY: REASON, PR_URL: PR }).status, 'pr_open');
  // No sign-in and a refusal are still new.
  assert.equal(tell({ AI_READY: 'false', OUTCOME: 'nothing', SUMMARY: REASON }).status, 'new');
  assert.equal(tell({ AI_READY: 'true', REFUSED_NOTE: 'Refused.', OUTCOME: 'nothing', SUMMARY: REASON }).status, 'new');
  // An issue whose step failed before it had a link is "did not finish", not ignored.
  for (const OUTCOME of ['issue', 'pr', ''])
    assert.equal(tell({ AI_READY: 'true', OUTCOME, SUMMARY: REASON }).status, 'new', OUTCOME);
});

test('nothing to do: from outcome.json through the outcome script and the step to the body, as the workflow runs them', () => {
  const o = outcomeOutputs(NOTHING, '');
  assert.equal(o.outcome, 'nothing');
  assert.equal(o.summary, REASON);
  assert.deepEqual(tell({ AI_READY: 'true', OUTCOME: o.outcome, SUMMARY: o.summary, PLAIN_SUMMARY: o.plain_summary }), {
    fingerprint: 'a1b2c3d4',
    status: 'ignored',
    note: REASON,
    summary: PLAIN,
  });
  assert.match(readFileSync(join(o.dir, '.triage/nothing-body.md'), 'utf8'), /^Left by the Error triage workflow/);
  // Short of the bar (a change in the tree, or no reason) it is an issue, as before v1.3.0.
  assert.equal(outcomeOutputs(NOTHING).outcome, 'issue');
  assert.equal(outcomeOutputs({ ...NOTHING, reason: ' ' }, '').outcome, 'issue');
});

test('nothing to do: neither the pull request step nor the issue step runs, and only the comment step does', () => {
  assert.ok(step('Open the pull request').if.endsWith("steps.outcome.outputs.outcome == 'pr'"));
  assert.ok(step('Open the issue').if.endsWith("steps.outcome.outputs.outcome == 'issue'"));
  assert.equal(step('Say nothing needs to change on the open issue').if, "steps.cap.outputs.capped == 'false' && steps.outcome.outputs.outcome == 'nothing'");
});

/** Runs the comment step with a gh that answers `listed` to `issue list` and records every call it gets. */
const sayNothing = (listed, { listFails = false, commentFails = false } = {}) => {
  const dir = tmp();
  const calls = join(dir, 'calls.txt');
  writeFileSync(calls, '');
  writeFileSync(
    join(dir, 'gh'),
    `#!/bin/bash\nprintf '%s\\n' "$*" >> "${calls}"\nif [ "$1 $2" = "issue list" ]; then ${listFails ? 'exit 1' : `printf '%s' "${listed}"`}; fi\nif [ "$1 $2" = "issue comment" ]; then ${commentFails ? 'exit 1' : 'exit 0'}; fi\n`,
  );
  chmodSync(join(dir, 'gh'), 0o755);
  const out = join(dir, 'output');
  writeFileSync(out, '');
  const r = bash(step('Say nothing needs to change on the open issue').run, {
    FINGERPRINT: 'a1b2c3d4',
    GITHUB_REPOSITORY: 'Some-Org/some-app',
    GH_TOKEN: 'test-token',
    GITHUB_OUTPUT: out,
    PATH: `${dir}:${process.env.PATH}`,
  });
  return { status: r.status, text: r.stdout, calls: readFileSync(calls, 'utf8').split('\n').filter(Boolean), out: outputs(out) };
};

test('nothing to do: the open issue the step found is its url output, and the function gets it as issue_url with ignored', () => {
  assert.equal(step('Tell the function').env.OPEN_ISSUE_URL, '${{ steps.nothing.outputs.url }}');
  assert.ok(SHARED.includes('      - name: Say nothing needs to change on the open issue\n        if: steps.cap.outputs.capped == \'false\' && steps.outcome.outputs.outcome == \'nothing\'\n        id: nothing\n'));
  // Found and commented, found and the comment failed (the issue is still open): the link either way.
  assert.deepEqual(sayNothing(ISSUE).out, { url: ISSUE });
  assert.deepEqual(sayNothing(ISSUE, { commentFails: true }).out, { url: ISSUE });
  // None open, or the lookup failed: no output, so no link.
  assert.deepEqual(sayNothing('').out, {});
  assert.deepEqual(sayNothing('', { listFails: true }).out, {});
  // From the step to the body.
  const found = sayNothing(ISSUE).out.url;
  assert.deepEqual(tell({ AI_READY: 'true', OUTCOME: 'nothing', SUMMARY: REASON, PLAIN_SUMMARY: PLAIN, OPEN_ISSUE_URL: found }), {
    fingerprint: 'a1b2c3d4',
    status: 'ignored',
    issue_url: ISSUE,
    note: REASON,
    summary: PLAIN,
  });
  assert.deepEqual(tell({ AI_READY: 'true', OUTCOME: 'nothing', SUMMARY: REASON, OPEN_ISSUE_URL: found }), { fingerprint: 'a1b2c3d4', status: 'ignored', issue_url: ISSUE, note: REASON });
  // Never a pr_url with ignored, whatever else is set.
  for (const env of [{ OPEN_ISSUE_URL: found }, { OPEN_ISSUE_URL: PR }, {}])
    assert.equal('pr_url' in tell({ AI_READY: 'true', OUTCOME: 'nothing', SUMMARY: REASON, ...env }), false);
});

test('nothing to do: an address that is not an issue of this repository is left out, so the function never refuses the result', () => {
  const plain = { fingerprint: 'a1b2c3d4', status: 'ignored', note: REASON };
  for (const bad of [
    '',
    PR,
    'https://github.com/Other-Org/some-app/issues/7',
    'https://github.com/Some-Org/some-app-two/issues/7',
    'https://github.com/Some-Org/some-app/issues/7/extra',
    'https://github.com/Some-Org/some-app/issues/7?x=1',
    'https://github.com/Some-Org/some-app/issues/',
    'https://github.com/Some-Org/some-app/issues/seven',
    'https://example.test/https://github.com/Some-Org/some-app/issues/7',
    'https://github.com/Some-Org/some-app/issues/7\nhttps://example.test',
    'https://github.com/Some-Org/some-app/issues/7 "$(whoami)"',
  ])
    assert.deepEqual(tell({ AI_READY: 'true', OUTCOME: 'nothing', SUMMARY: REASON, OPEN_ISSUE_URL: bad }), plain, bad);
  // It belongs to "nothing to do" only: the other results are as they were.
  assert.deepEqual(tell({ AI_READY: 'true', PR_URL: PR, SUMMARY: 'The note.', OPEN_ISSUE_URL: ISSUE }), { fingerprint: 'a1b2c3d4', status: 'pr_open', pr_url: PR, note: 'The note.' });
  assert.deepEqual(Object.keys(tell({ AI_READY: 'true', OPEN_ISSUE_URL: ISSUE })), ['fingerprint', 'status', 'note']);
});

test('nothing to do: an issue an earlier run left open gets the reason as a comment and stays open; with none, nothing is opened', () => {
  const withIssue = sayNothing(ISSUE);
  assert.equal(withIssue.status, 0);
  assert.deepEqual(withIssue.calls, [
    'issue list --repo Some-Org/some-app --label auto-triage --state open --search a1b2c3d4 in:title --json url --jq .[0].url // empty',
    `issue comment ${ISSUE} --body-file .triage/nothing-body.md`,
  ]);
  assert.match(withIssue.text, /stays open/);
  const none = sayNothing('');
  assert.equal(none.status, 0);
  assert.equal(none.calls.length, 1, 'only the lookup');
  assert.match(none.text, /No issue is open for a1b2c3d4; nothing was opened\./);
  // A lookup or a comment that fails is a warning: the step passes, so the function is still told.
  const noList = sayNothing('', { listFails: true });
  assert.equal(noList.status, 0);
  assert.equal(noList.calls.length, 1);
  assert.match(noList.text, /^::warning::/m);
  const noComment = sayNothing(ISSUE, { commentFails: true });
  assert.equal(noComment.status, 0);
  assert.match(noComment.text, /^::warning::The reason could not be added/m);
});

// A note from a person (guidance, v1.3.0).
test('guidance: the payload file is as it came without a note or with a short one, and a long note is capped at 2,000', () => {
  /** Runs Write the payload for Claude; returns the file it left. */
  const written = (payload) => {
    const dir = tmp();
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step('Write the payload for Claude').run], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, PAYLOAD: payload },
    });
    assert.equal(r.status, 0, r.stderr);
    return readFileSync(join(dir, '.triage/payload.json'), 'utf8');
  };
  const group = { fingerprint: 'a1b2c3d4', count: 2, sample: { page: 'https://example.test/jobs/1' } };
  // Byte for byte, spacing included: nothing is rewritten unless a note is over the cap.
  for (const payload of [group, { ...group, guidance: 'Look at the save.' }, { ...group, guidance: 'x'.repeat(2000) }, { ...group, guidance: 7 }, { ...group, guidance: null }]) {
    const text = JSON.stringify(payload, null, 3);
    assert.equal(written(text), text);
  }
  const capped = JSON.parse(written(JSON.stringify({ ...group, guidance: `${'x'.repeat(2000)}${'y'.repeat(900)}` })));
  assert.deepEqual(capped, { ...group, guidance: 'x'.repeat(2000) });
  // The note is a value: quotes, a dollar and a backtick arrive as written and run nothing.
  const odd = 'It said "no" to $(whoami) and `id`; that\'s all \\ {"guidance":1}';
  assert.equal(JSON.parse(written(JSON.stringify({ ...group, guidance: odd }))).guidance, odd);
  assert.equal(JSON.parse(written(JSON.stringify({ ...group, guidance: `${odd}${'z'.repeat(3000)}` }))).guidance.length, 2000);
});

test('guidance: only the prompt reads the note; no other step of the workflow names it', () => {
  const steps = SHARED.slice(SHARED.indexOf('    steps:')).split('\n').filter((l) => !/^\s*#/.test(l));
  const naming = steps.filter((l) => /guidance/i.test(l));
  // The two lines of the payload step that cap it; the renderer gets the whole payload file.
  assert.equal(naming.length, 2, naming.join('\n'));
  for (const l of naming) assert.match(l, /^\s+(if jq -e |jq -c )/);
  // It is never an input, an env value or an expression, so it reaches no shell line and no gh or curl call.
  assert.doesNotMatch(SHARED, /\$\{\{[^}]*guidance[^}]*\}\}|GUIDANCE/);
});

test('the commands of the workflow never close or merge anything, for any outcome', () => {
  const live = SHARED.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.doesNotMatch(live, /gh (issue|pr) (close|delete|merge|lock|reopen|ready)\b/);
  assert.doesNotMatch(live, /--(state|add-label|remove-label) (closed|merged)\b|gh api\b|--delete-branch|--auto\b/);
  // Every gh call the workflow makes is one of these.
  const calls = [...live.matchAll(/\bgh ([a-z]+ [a-z]+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(calls)].sort(), ['issue comment', 'issue create', 'issue list', 'label create', 'pr create', 'pr edit', 'pr list', 'run list']);
});
