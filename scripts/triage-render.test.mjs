// Unit tests for the triage prompt and allowed-tools renderer. Run with: node --test scripts/triage-render.test.mjs
// (npm run test:scripts). The first tests run the real template and the real command line for the made-up example
// app in fixtures/example-app, which is not any real app: what works for it works for any app that brings a
// config and the eight parts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allowedTools, jsonList, loadConfig, renderPrompt, valuesOf } from './triage-render.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const at = (...p) => join(root, ...p);
const SCRIPT = at('scripts/triage-render.mjs');
const TEMPLATE = at('prompt/PROMPT.template.md');
const CONFIG = at('fixtures/example-app/config.json');
// The example app's prompt, whole, as the template must render it. To change what Claude is told, change the
// template and this file in the same pull request, so the change is read as a prompt, not only as a template.
const EXPECTED = at('fixtures/example-app/PROMPT.expected.md');
const CALLER = readFileSync(at('fixtures/example-app/error-triage.yml'), 'utf8');
const SHARED = readFileSync(at('.github/workflows/triage.yml'), 'utf8');
const SHARED_REPO = JSON.parse(readFileSync(at('targets.json'), 'utf8')).source;

/** One `with:` value of the example app's calling workflow. */
const callerInput = (name) => {
  const m = new RegExp(`^      ${name}: (.+)$`, 'm').exec(CALLER);
  assert.ok(m, `the example caller passes ${name}`);
  return m[1].replace(/^'(.*)'$/, '$1');
};

const EXAMPLE_TOOLS =
  'Read,Glob,Grep,Edit,Write,Bash(make typecheck),Bash(make test *),Bash(git diff *),Bash(git status *),Bash(git log *),Bash(ls *),Bash(cat *),Bash(mkdir -p .triage)';

test('the example app: the real template renders to its whole prompt, byte for byte, with nothing left to fill', () => {
  const expected = readFileSync(EXPECTED, 'utf8');
  const { config, parts } = loadConfig(CONFIG);
  const rendered = renderPrompt(
    readFileSync(TEMPLATE, 'utf8'),
    config,
    callerInput('base-branch'),
    parts,
  );
  assert.equal(rendered, expected);
  // The command line as the workflow runs it: the app's config, the shared template, the caller's branch.
  const cli = execFileSync('node', [SCRIPT, 'prompt', CONFIG, TEMPLATE, callerInput('base-branch')], {
    encoding: 'utf8',
  });
  assert.equal(cli, expected);
  assert.doesNotMatch(rendered, /\{\{/);
  assert.match(rendered, /checkout of the `main` branch of Example App /);
});

test('the example app: the allowed tools are the fixed list around its own checks', () => {
  assert.equal(allowedTools(loadConfig(CONFIG).config), EXAMPLE_TOOLS);
  const cli = execFileSync('node', [SCRIPT, 'tools', CONFIG], { encoding: 'utf8' });
  assert.equal(cli, `${EXAMPLE_TOOLS}\n`);
});

test('the example app: the prompt names every code folder of its config', () => {
  const { config, parts } = loadConfig(CONFIG);
  const rendered = renderPrompt(readFileSync(TEMPLATE, 'utf8'), config, 'main', parts);
  assert.ok(config.codeFolders.length > 0);
  for (const folder of config.codeFolders)
    assert.ok(rendered.includes(`\`${folder}\``), `the prompt names ${folder}`);
});

test('the shared files carry no app: not the example one, and none of the words that mark the first app they came from', () => {
  for (const [name, text] of [
    ['prompt/PROMPT.template.md', readFileSync(TEMPLATE, 'utf8')],
    ['.github/workflows/triage.yml', SHARED],
    ['scripts/triage-render.mjs', readFileSync(SCRIPT, 'utf8')],
    ['scripts/triage-outcome.mjs', readFileSync(at('scripts/triage-outcome.mjs'), 'utf8')],
    ['src/logic.ts', readFileSync(at('src/logic.ts'), 'utf8')],
  ]) {
    // Comments may explain; what runs may not name an app. The shared repository's own name is not an app's.
    const live = text
      .split('\n')
      .filter((l) => name.endsWith('.md') || !/^\s*(#|\/\/|\/\*|\*)/.test(l))
      .join('\n')
      .replaceAll(SHARED_REPO, '');
    assert.doesNotMatch(
      live,
      /A360|a360|Allied|apps\/web|supabase|\buat\b|Manufacturing|example-app|Example App/,
      name,
    );
  }
});

test('the reusable workflow runs the scripts and the template from the shared checkout, never from the app', () => {
  assert.match(SHARED, /^on:\n  workflow_call:\n/m);
  // The shared repository is checked out at the ref the caller names, without leaving its token behind.
  assert.match(
    SHARED,
    /repository: \$\{\{ inputs\.shared-repo \}\}\n          ref: \$\{\{ inputs\.shared-ref \}\}\n          path: \.triage-shared\n          token: \$\{\{ secrets\.TRIAGE_SHARED_TOKEN \|\| github\.token \}\}\n          persist-credentials: false\n/,
  );
  assert.ok(SHARED.includes(`        default: ${SHARED_REPO}\n`), 'shared-repo defaults to this repository');
  // Every node call is a script under the shared folder; the template too.
  const nodeCalls = SHARED.split('\n').filter((l) => /^\s*node /.test(l));
  assert.equal(nodeCalls.length, 4);
  for (const l of nodeCalls) assert.match(l, /^\s*node "\$TRIAGE_SHARED\/scripts\/triage-(render|access|outcome)\.mjs" /);
  assert.ok(SHARED.includes('"$TRIAGE_SHARED/prompt/PROMPT.template.md"'));
  assert.ok(
    SHARED.includes(
      'node "$TRIAGE_SHARED/scripts/triage-outcome.mjs" .triage "$RUNNER_TEMP/triage-config.json" >> "$GITHUB_OUTPUT"',
    ),
  );
  // The app's config is read from the app's checkout, by the path the caller gives.
  assert.ok(SHARED.includes('\n  TRIAGE_CONFIG: ${{ inputs.config }}\n'));
  // Claude's title reaches the shell as a value, never inside the script.
  assert.doesNotMatch(SHARED, /"[^"\n]*\$\{\{ steps\.outcome\.outputs\.title \}\}/);
  // Nothing about the package manager is fixed.
  assert.ok(SHARED.includes('          cache: ${{ inputs.cache }}\n'));
  assert.ok(SHARED.includes('        run: ${{ inputs.install-command }}\n'));
});

test('the example caller keeps its trigger, group and permissions and passes every input the reusable workflow requires', () => {
  assert.match(CALLER, /^on:\n  repository_dispatch:\n    types: \[example-triage\]\n/m);
  assert.match(
    CALLER,
    /^concurrency:\n  group: error-triage-\$\{\{ github\.event\.client_payload\.fingerprint \}\}\n  cancel-in-progress: false\n/m,
  );
  assert.match(
    CALLER,
    /^permissions:\n  contents: write\n  pull-requests: write\n  issues: write\n  actions: read\n/m,
  );
  const uses = new RegExp(`^    uses: ${SHARED_REPO}/\\.github/workflows/triage\\.yml@(v\\d+)$`, 'm').exec(
    CALLER,
  );
  assert.ok(uses, 'the caller calls the shared workflow at a major tag');
  assert.equal(callerInput('shared-ref'), uses[1], 'shared-ref is the ref after the @');
  const required = [
    ...SHARED.matchAll(/^      ([a-z-]+):\n(?:        .+\n)*?        required: true$/gm),
  ].map((m) => m[1]);
  assert.deepEqual(required, [
    'payload',
    'caller-workflow',
    'base-branch',
    'config',
    'docs',
    'result-url',
    'bot',
    'node-version',
    'install-command',
    'shared-ref',
  ]);
  for (const name of required) callerInput(name);
  // Every input the caller passes is one the reusable workflow declares.
  const declared = [...SHARED.matchAll(/^      ([a-z-]+):\n        description: /gm)].map((m) => m[1]);
  const passed = [...CALLER.matchAll(/^      ([a-z-]+): /gm)].map((m) => m[1]);
  for (const name of passed) assert.ok(declared.includes(name), `${name} is declared`);
  // The app's own config agrees with what the caller says.
  const { config } = loadConfig(CONFIG);
  assert.equal(callerInput('docs'), config.docs);
  for (const name of [
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_REGION',
    'AWS_SESSION_TOKEN',
    'ANTHROPIC_API_KEY',
    'TRIAGE_CALLBACK_SECRET',
    'TRIAGE_GITHUB_TOKEN',
    'TRIAGE_RESULT_REF',
    'TRIAGE_SHARED_TOKEN',
  ]) {
    assert.match(CALLER, new RegExp(`^      ${name}: \\$\\{\\{ secrets\\.[A-Z_]+ \\}\\}$`, 'm'), name);
    assert.match(SHARED, new RegExp(`^      ${name}:\\n`, 'm'), name);
  }
});

// Another app again, small enough to read in one look: its own values, parts and checks.
const OTHER = {
  app: 'Other Tool',
  repo: 'Some-Org/other-tool',
  codeFolders: ['src'],
  checks: ['make test', 'make lint *'],
  prompt: {
    parts: 'parts',
    routeExample: '/jobs/:id',
    runOneTest: 'Run `make test FILE=<file>`.',
    exampleChecks: ['make test: exit 0', 'a "quoted" one'],
    exampleNotRun: [],
    exampleFiles: ['src/a.py'],
  },
};
const OTHER_TEMPLATE =
  'On `{{base_branch}}` of {{app}} ({{part:about}}). {{app}} again.\n{{route_example}} {{run_one_test}}\n{{example_checks}} {{example_not_run}} {{example_files}}\n';

test('renderPrompt: another app fills the same template with its own values and parts', () => {
  const out = renderPrompt(OTHER_TEMPLATE, OTHER, 'main', { about: 'a planning tool\n\n' });
  assert.equal(
    out,
    'On `main` of Other Tool (a planning tool). Other Tool again.\n/jobs/:id Run `make test FILE=<file>`.\n["make test: exit 0", "a \\"quoted\\" one"] [] ["src/a.py"]\n',
  );
  assert.equal(jsonList(['a', 'b']), '["a", "b"]');
  assert.equal(valuesOf(OTHER, 'main').base_branch, 'main');
});

test('renderPrompt: a hole, a missing part, an unused part or value, or a missing config value stops it', () => {
  const parts = { about: 'x' };
  assert.throws(
    () => renderPrompt(`${OTHER_TEMPLATE}{{nobody}}`, OTHER, 'main', parts),
    /nothing fills: \{\{nobody\}\}/,
  );
  assert.throws(
    () => renderPrompt(`${OTHER_TEMPLATE}{{Not A Name}}`, OTHER, 'main', parts),
    /nothing fills: \{\{Not A Name\}\}/,
  );
  assert.throws(
    () => renderPrompt(`${OTHER_TEMPLATE}{{part:rules}}`, OTHER, 'main', parts),
    /part "rules" and the app has none/,
  );
  assert.throws(
    () => renderPrompt(OTHER_TEMPLATE, OTHER, 'main', { ...parts, extra: 'y' }),
    /never uses: part:extra/,
  );
  assert.throws(
    () => renderPrompt(OTHER_TEMPLATE.replace('{{run_one_test}}', ''), OTHER, 'main', parts),
    /never uses: run_one_test/,
  );
  assert.throws(() => renderPrompt(OTHER_TEMPLATE, OTHER, '', parts), /base branch/);
  assert.throws(
    () => renderPrompt(OTHER_TEMPLATE, { ...OTHER, app: '' }, 'main', parts),
    /needs "app"/,
  );
  assert.throws(
    () =>
      renderPrompt(
        OTHER_TEMPLATE,
        { ...OTHER, prompt: { ...OTHER.prompt, exampleFiles: 'src/a.py' } },
        'main',
        parts,
      ),
    /prompt\.exampleFiles/,
  );
  // Text a part brings is never read again for placeholders.
  assert.match(
    renderPrompt(OTHER_TEMPLATE, OTHER, 'main', { about: 'see {{app}} and {{later}}' }),
    /\(see \{\{app\}\} and \{\{later\}\}\)/,
  );
});

test('the real template stops for an app that lacks one of its parts', () => {
  const { config, parts } = loadConfig(CONFIG);
  const { rules: _rules, ...withoutRules } = parts;
  assert.throws(
    () => renderPrompt(readFileSync(TEMPLATE, 'utf8'), config, 'main', withoutRules),
    /part "rules" and the app has none/,
  );
  assert.deepEqual(Object.keys(parts), [
    'about',
    'checks',
    'code-path',
    'payload-kinds',
    'payload-record',
    'payload-server-ref',
    'rules',
    'tests',
  ]);
});

test('allowedTools: one Bash rule per check, in the config order, between the fixed tools; no checks is refused', () => {
  assert.equal(
    allowedTools(OTHER),
    'Read,Glob,Grep,Edit,Write,Bash(make test),Bash(make lint *),Bash(git diff *),Bash(git status *),Bash(git log *),Bash(ls *),Bash(cat *),Bash(mkdir -p .triage)',
  );
  assert.throws(() => allowedTools({ ...OTHER, checks: [] }), /at least one/);
  assert.throws(() => allowedTools({ ...OTHER, checks: 'make test' }), /"checks"/);
  // A check that would close its rule and open another, or allow everything, is refused.
  for (const bad of [
    'x),Bash(*',
    'make test, make all',
    '*',
    '* --version',
    'make\ntest',
    ' make test',
  ])
    assert.throws(() => allowedTools({ ...OTHER, checks: [bad] }), /not one plain command/, bad);
});

test('the command line reads the parts folder beside the config and exits 1 with a reason when it cannot render', () => {
  const dir = mkdtempSync(join(tmpdir(), 'triage-render-'));
  mkdirSync(join(dir, 'parts'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify(OTHER));
  writeFileSync(join(dir, 'parts', 'about.md'), 'a planning tool\n');
  writeFileSync(join(dir, 'parts', 'notes.txt'), 'not a part');
  writeFileSync(join(dir, 'template.md'), OTHER_TEMPLATE);
  const ok = spawnSync(
    'node',
    [SCRIPT, 'prompt', join(dir, 'config.json'), join(dir, 'template.md'), 'main'],
    { encoding: 'utf8' },
  );
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /^On `main` of Other Tool \(a planning tool\)\./);
  // The script runs from anywhere: the workflow calls it from the app's checkout by its path in the shared one.
  const elsewhere = spawnSync(
    'node',
    [SCRIPT, 'prompt', 'config.json', 'template.md', 'main'],
    { encoding: 'utf8', cwd: dir },
  );
  assert.equal(elsewhere.status, 0);
  assert.equal(elsewhere.stdout, ok.stdout);
  const noBranch = spawnSync(
    'node',
    [SCRIPT, 'prompt', join(dir, 'config.json'), join(dir, 'template.md')],
    { encoding: 'utf8' },
  );
  assert.equal(noBranch.status, 1);
  assert.equal(noBranch.stdout, '');
  assert.match(noBranch.stderr, /base branch/);
  const usage = spawnSync('node', [SCRIPT, 'nothing'], { encoding: 'utf8' });
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /^Use: /);
});
