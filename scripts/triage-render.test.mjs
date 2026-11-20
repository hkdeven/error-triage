// Unit tests for the triage prompt and allowed-tools renderer. Run with: node --test tools/scripts/triage-render.test.mjs
// (npm run test:tools). The first two pin A360: its prompt and its allowed tools must stay exactly what they were
// before the template and the config were split (20 November 2026, ADR 0023).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allowedTools, jsonList, loadConfig, renderPrompt, valuesOf } from './triage-render.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const at = (...p) => join(root, ...p);
const SCRIPT = at('tools/scripts/triage-render.mjs');
const CONFIG = at('tools/triage/config.json');
const TEMPLATE = at('tools/triage/PROMPT.template.md');
// The prompt as it was before the split, untouched: the workflow on the default branch reads it until this reaches it.
const EXPECTED = at('tools/triage/PROMPT.md');
const CALLER = readFileSync(at('.github/workflows/error-triage.yml'), 'utf8');
const SHARED = readFileSync(at('.github/workflows/triage.yml'), 'utf8');

/** One `with:` value of the calling workflow, as A360 passes it. */
const callerInput = (name) => {
  const m = new RegExp(`^      ${name}: (.+)$`, 'm').exec(CALLER);
  assert.ok(m, `error-triage.yml passes ${name}`);
  return m[1].replace(/^'(.*)'$/, '$1');
};

// The allowed tools exactly as the workflow listed them before the split.
const A360_TOOLS =
  'Read,Glob,Grep,Edit,Write,Bash(npm run typecheck),Bash(npm run lint:ui),Bash(npx vitest run *),Bash(node --test *),Bash(git diff *),Bash(git status *),Bash(git log *),Bash(ls *),Bash(cat *),Bash(mkdir -p .triage)';

test('A360: the rendered prompt is, byte for byte, the prompt as it was before the split', () => {
  const expected = readFileSync(EXPECTED, 'utf8');
  const { config, parts } = loadConfig(CONFIG);
  const rendered = renderPrompt(
    readFileSync(TEMPLATE, 'utf8'),
    config,
    callerInput('base-branch'),
    parts,
  );
  assert.equal(rendered, expected);
  // The command line the workflow runs, with the caller's own paths and branch.
  const cli = execFileSync(
    'node',
    [SCRIPT, 'prompt', callerInput('config'), callerInput('prompt'), callerInput('base-branch')],
    { cwd: root, encoding: 'utf8' },
  );
  assert.equal(cli, expected);
  assert.doesNotMatch(rendered, /\{\{/);
});

test('A360: the allowed tools are the list as it was before the split', () => {
  assert.equal(allowedTools(loadConfig(CONFIG).config), A360_TOOLS);
  const cli = execFileSync('node', [SCRIPT, 'tools', callerInput('config')], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(cli, `${A360_TOOLS}\n`);
});

test('A360: the config names the repository and code folders the prompt talks about', () => {
  const { config, parts } = loadConfig(CONFIG);
  assert.equal(config.app, 'A360');
  assert.equal(config.repo, 'Allied-Steel-Buildings/A360');
  const rendered = renderPrompt(readFileSync(TEMPLATE, 'utf8'), config, 'uat', parts);
  assert.ok(config.codeFolders.length > 0);
  for (const folder of config.codeFolders)
    assert.ok(rendered.includes(`\`${folder}\``), `the prompt names ${folder}`);
});

test('the shared files carry none of the words that mark A360 (its name, Allied, apps/web, supabase, uat) outside comments', () => {
  const template = readFileSync(TEMPLATE, 'utf8');
  for (const [name, text] of [
    ['tools/triage/PROMPT.template.md', template],
    ['.github/workflows/triage.yml', SHARED],
    ['tools/scripts/triage-render.mjs', readFileSync(SCRIPT, 'utf8')],
    [
      'tools/scripts/triage-outcome.mjs',
      readFileSync(at('tools/scripts/triage-outcome.mjs'), 'utf8'),
    ],
    [
      'supabase/functions/error-triage/logic.ts',
      readFileSync(at('supabase/functions/error-triage/logic.ts'), 'utf8'),
    ],
  ]) {
    // Comments may point at A360's documents; what runs may not.
    const live = text
      .split('\n')
      .filter((l) => name.endsWith('.md') || !/^\s*(#|\/\/|\/\*|\*)/.test(l))
      .join('\n');
    assert.doesNotMatch(live, /A360|a360|Allied|apps\/web|supabase|\buat\b/, name);
  }
});

test('the calling workflow keeps its trigger, group and permissions and passes every input the reusable one needs', () => {
  assert.match(CALLER, /^on:\n  repository_dispatch:\n    types: \[error-triage\]\n/m);
  assert.match(
    CALLER,
    /^concurrency:\n  group: error-triage-\$\{\{ github\.event\.client_payload\.fingerprint \}\}\n  cancel-in-progress: false\n/m,
  );
  assert.match(
    CALLER,
    /^permissions:\n  contents: write\n  pull-requests: write\n  issues: write\n  actions: read\n/m,
  );
  assert.match(CALLER, /^    uses: \.\/\.github\/workflows\/triage\.yml$/m);
  assert.match(SHARED, /^on:\n  workflow_call:\n/m);
  const required = [
    ...SHARED.matchAll(/^      ([a-z-]+):\n(?:        .+\n)*?        required: true$/gm),
  ].map((m) => m[1]);
  assert.ok(required.length >= 10, `required inputs found: ${required.join(', ')}`);
  for (const name of required) callerInput(name);
  assert.equal(callerInput('caller-workflow'), 'error-triage.yml');
  assert.equal(callerInput('base-branch'), 'uat');
  assert.equal(callerInput('daily-cap'), '5');
  assert.equal(
    callerInput('result-url'),
    'https://{0}.supabase.co/functions/v1/error-triage/result',
  );
  for (const [theirs, ours] of [
    ['ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY'],
    ['TRIAGE_CALLBACK_SECRET', 'TRIAGE_CALLBACK_SECRET'],
    ['TRIAGE_GITHUB_TOKEN', 'TRIAGE_GITHUB_TOKEN'],
    ['TRIAGE_RESULT_REF', 'SUPABASE_PROJECT_REF_UAT'],
  ]) {
    assert.ok(
      CALLER.includes(`      ${theirs}: \${{ secrets.${ours} }}`),
      `${theirs} from ${ours}`,
    );
    assert.match(SHARED, new RegExp(`^      ${theirs}:\\n`, 'm'));
  }
});

// Another app: its own values, parts and checks.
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
