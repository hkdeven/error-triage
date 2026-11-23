// Tests for the check that tells a refused sign-in or model from an ordinary run. Run with:
// node --test scripts/triage-access.test.mjs (npm run test:scripts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { noteOf, refusal, run } from './triage-access.mjs';

const SCRIPT = fileURLToPath(new URL('./triage-access.mjs', import.meta.url));
const answer = (result, extra = {}) =>
  JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result, num_turns: 1, ...extra });

const REFUSED = [
  ['the Claude API, a bad key', answer('Invalid API key · Fix external API key')],
  ['the Claude API, a 401', answer('API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}')],
  ['the Claude API, an unknown model', answer('API Error: 404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-nope"}}')],
  ['Claude Code, a model it cannot use', answer("There's an issue with the selected model (claude-nope). It may not exist or you may not have access to it.")],
  ['Bedrock, no model access', answer("API Error (us.anthropic.claude-opus-5-5): 403 You don't have access to the model with the specified model ID.")],
  ['Bedrock, an IAM policy short', answer('API Error: 403 User: arn:aws:iam::000000000000:user/triage is not authorized to perform: bedrock:InvokeModelWithResponseStream')],
  ['Bedrock, a bad key', answer('API Error: 403 The security token included in the request is invalid.')],
  ['Bedrock, a bad model id', answer('API Error: 400 The provided model identifier is invalid.')],
  ['Bedrock, the marketplace subscription', answer('AccessDeniedException: Model access is denied due to IAM user or service role is not authorized to perform the required AWS Marketplace actions')],
];

for (const [name, claudeRaw] of REFUSED)
  test(`refused: ${name}`, () => {
    assert.ok(refusal({ outcomeWritten: false, claudeRaw, stderr: '', exitText: 'claude exit 1' }));
  });

test('refused: no JSON answer, a non-zero exit and the refusal on stderr', () => {
  const stderr = 'Error: Could not load credentials from any providers\n    at somewhere';
  assert.equal(
    refusal({ outcomeWritten: false, claudeRaw: '', stderr, exitText: 'claude exit 1' }),
    'Error: Could not load credentials from any providers',
  );
});

test('not refused: an outcome was written, whatever the answer says', () => {
  assert.equal(refusal({ outcomeWritten: true, claudeRaw: REFUSED[0][1], stderr: '', exitText: 'claude exit 1' }), null);
});

test('not refused: Claude ran and found nothing, or stopped at its limits, as before', () => {
  const ordinary = [
    // It ran and ended without writing the outcome; its own words name a 403, as the error it chased may.
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'The save fails with API Error: 403 forbidden.', num_turns: 40 }),
    JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 120 }),
    answer('Exceeded the budget'),
  ];
  for (const claudeRaw of ordinary)
    assert.equal(refusal({ outcomeWritten: false, claudeRaw, stderr: '', exitText: 'claude exit 1' }), null, claudeRaw);
});

test('not refused: no JSON answer with exit 0, or a crash that names no refusal', () => {
  assert.equal(refusal({ outcomeWritten: false, claudeRaw: '', stderr: 'AccessDeniedException', exitText: 'claude exit 0' }), null);
  assert.equal(refusal({ outcomeWritten: false, claudeRaw: '', stderr: 'npm ERR! network timeout', exitText: 'claude exit 1' }), null);
  assert.equal(refusal({ outcomeWritten: false, claudeRaw: '', stderr: '', exitText: '' }), null);
});

test('the note names the provider and that the sign-in or the model access was refused', () => {
  assert.equal(
    noteOf('bedrock', 'docs/error-triage.md'),
    "AWS Bedrock refused the triage's sign-in or model access (docs/error-triage.md); sent again once it is fixed.",
  );
  assert.match(noteOf('api', 'docs/error-triage.md'), /^The Claude API refused the triage's sign-in or model access/);
});

const folder = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'triage-access-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
};

test('run: reads the folder the Run Claude Code step leaves', () => {
  const refused = folder({ 'claude.json': REFUSED[4][1], 'claude-exit.txt': 'claude exit 1\n' });
  assert.deepEqual(Object.keys(run(refused, 'bedrock', 'docs/error-triage.md')), ['refused', 'note', 'reason']);
  const ordinary = folder({ 'claude.json': REFUSED[4][1], 'claude-exit.txt': 'claude exit 1\n', 'outcome.json': '{}' });
  assert.deepEqual(run(ordinary, 'bedrock', 'docs/error-triage.md'), { refused: 'false' });
});

test('the command line prints the outputs on one line each and the reason only as an error line', () => {
  const dir = folder({ 'claude.json': REFUSED[5][1], 'claude-exit.txt': 'claude exit 1\n' });
  const r = spawnSync(process.execPath, [SCRIPT, dir, 'bedrock', 'docs/error-triage.md'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    r.stdout,
    "refused=true\nnote=AWS Bedrock refused the triage's sign-in or model access (docs/error-triage.md); sent again once it is fixed.\n",
  );
  assert.match(r.stderr, /^::error::AWS Bedrock refused .*is not authorized to perform: bedrock:InvokeModelWithResponseStream\n$/);
  const none = spawnSync(process.execPath, [SCRIPT, folder({}), 'api', 'docs/error-triage.md'], { encoding: 'utf8' });
  assert.equal(none.stdout, 'refused=false\n');
});
