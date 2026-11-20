// Unit tests for the release script. Run with: node --test scripts/release.test.mjs (npm run test:scripts).
// Nothing here reaches GitHub: the dry runs read folders made for the test, and the one real run gets a command
// runner that records what it is asked and plays the clone from a folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  branchFor,
  bumpCaller,
  generatedCopy,
  laterThan,
  NOTICE_MARK,
  noticeFor,
  noticeTag,
  parseTag,
  planTarget,
  readArgs,
  readTargets,
  release,
  withoutNotice,
} from './release.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = join(root, 'scripts/release.mjs');
const REAL = JSON.parse(readFileSync(join(root, 'targets.json'), 'utf8'));
const SOURCE = 'Shared-Org/error-triage';
const LOGIC = 'export const one = 1;\n';
const TARGET = {
  repo: 'Example-Org/example-app',
  base: 'main',
  logic: 'functions/error-triage/logic.ts',
  caller: '.github/workflows/error-triage.yml',
};
const CONFIG = { source: SOURCE, logic: 'src/logic.ts', targets: [TARGET] };
const callerAt = (ref, sharedRef = ref) =>
  `jobs:\n  triage:\n    uses: ${SOURCE}/.github/workflows/triage.yml@${ref}\n    with:\n      shared-ref: ${sharedRef}\n      base-branch: main\n`;

/** A folder standing in for an app's checkout, with the two files as given (null leaves one out). */
function appFolder({ logic = 'export const old = 0;\n', caller = callerAt('v1') } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'release-app-'));
  for (const [path, text] of [
    [TARGET.logic, logic],
    [TARGET.caller, caller],
  ]) {
    if (text === null) continue;
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

test('parseTag: a release is vX.Y.Z and names its moving major; anything else is refused', () => {
  assert.deepEqual(parseTag('v1.2.3'), { tag: 'v1.2.3', major: 1, minor: 2, patch: 3, majorRef: 'v1' });
  assert.equal(parseTag('v12.0.0').majorRef, 'v12');
  // The moving major tag itself is not a release, so pushing it releases nothing.
  for (const bad of ['v1', 'v1.2', '1.2.3', 'v1.2.3-rc.1', 'main', '', undefined])
    assert.throws(() => parseTag(bad), /A release tag reads vX\.Y\.Z/, String(bad));
});

test('targets.json: for now the only app is A360, into uat, by pull request', () => {
  const { source, logic, targets } = readTargets(REAL);
  assert.equal(source, 'Allied-Steel-Buildings/error-triage');
  assert.equal(logic, 'src/logic.ts');
  assert.ok(existsSync(join(root, logic)));
  assert.deepEqual(targets, [
    {
      repo: 'Allied-Steel-Buildings/A360',
      base: 'uat',
      logic: 'supabase/functions/error-triage/logic.ts',
      caller: '.github/workflows/error-triage.yml',
    },
  ]);
});

test('readTargets: every value is needed, a path stays inside the repository, and no app is listed twice', () => {
  assert.deepEqual(readTargets(CONFIG), CONFIG);
  const bad = (change, reason) => assert.throws(() => readTargets(change), reason);
  bad({ ...CONFIG, source: 'error-triage' }, /"source"/);
  bad({ ...CONFIG, logic: '' }, /"logic"/);
  bad({ ...CONFIG, targets: undefined }, /"targets"/);
  bad({ ...CONFIG, targets: [{ ...TARGET, repo: 'example-app' }] }, /targets\[0\]\.repo/);
  bad({ ...CONFIG, targets: [{ ...TARGET, base: '' }] }, /targets\[0\]\.base/);
  bad({ ...CONFIG, targets: [{ ...TARGET, logic: '../outside.ts' }] }, /inside the repository/);
  bad({ ...CONFIG, targets: [{ ...TARGET, caller: '/etc/passwd' }] }, /inside the repository/);
  bad({ ...CONFIG, targets: [TARGET, { ...TARGET, repo: 'example-org/Example-App' }] }, /twice/);
  bad({ ...CONFIG, targets: [{ ...TARGET, repo: SOURCE }] }, /this repository itself/);
});

test('the generated copy says where it came from and that it is not edited in the app; the notice comes off again', () => {
  const about = { source: SOURCE, tag: 'v1.2.3', path: 'src/logic.ts' };
  const copy = generatedCopy(LOGIC, about);
  assert.equal(
    copy,
    `${NOTICE_MARK}\n// Generated from Shared-Org/error-triage at v1.2.3 (src/logic.ts) by that repository's release.\n// To change it, change it there and release: the release opens a pull request that replaces this copy.\n\n${LOGIC}`,
  );
  assert.match(NOTICE_MARK, /GENERATED/);
  assert.match(NOTICE_MARK, /DO NOT EDIT/);
  assert.ok(copy.startsWith(noticeFor(about)));
  assert.equal(withoutNotice(copy), LOGIC);
  assert.equal(withoutNotice(LOGIC), LOGIC, 'a file with no notice is left whole');
  // The real file under the real notice, too.
  const real = readFileSync(join(root, 'src/logic.ts'), 'utf8');
  assert.equal(withoutNotice(generatedCopy(real, about)), real);
});

test('bumpCaller: the ref moves only when the major changed, and shared-ref follows the uses line', () => {
  const same = bumpCaller(callerAt('v1'), SOURCE, 'v1');
  assert.deepEqual(same, { text: callerAt('v1'), changed: false, notes: [] });
  const moved = bumpCaller(callerAt('v1'), SOURCE, 'v2');
  assert.equal(moved.text, callerAt('v2'));
  assert.equal(moved.changed, true);
  assert.deepEqual(moved.notes, ['The calling workflow moves from @v1 to @v2.']);
  // Quoted and commented forms keep their shape.
  const quoted = `    uses: ${SOURCE}/.github/workflows/triage.yml@v1 # the shared half\n      shared-ref: 'v1' # same as above\n`;
  assert.equal(
    bumpCaller(quoted, SOURCE, 'v3').text,
    `    uses: ${SOURCE}/.github/workflows/triage.yml@v3 # the shared half\n      shared-ref: 'v3' # same as above\n`,
  );
  // A shared-ref that fell behind its uses line is put right.
  const behind = bumpCaller(callerAt('v2', 'v1'), SOURCE, 'v2');
  assert.equal(behind.text, callerAt('v2'));
  assert.match(behind.notes[0], /shared-ref now says v2/);
});

test('bumpCaller: a caller pinned to something else, calling another repository, or not calling yet is left alone and said so', () => {
  for (const ref of ['v1.2.3', '0123456789abcdef0123456789abcdef01234567', 'main']) {
    const out = bumpCaller(callerAt(ref), SOURCE, 'v2');
    assert.equal(out.changed, false, ref);
    assert.equal(out.text, callerAt(ref));
    assert.match(out.notes[0], /left for a person to move to v2/);
  }
  const local = 'jobs:\n  triage:\n    uses: ./.github/workflows/triage.yml\n';
  const notYet = bumpCaller(local, SOURCE, 'v1');
  assert.equal(notYet.changed, false);
  assert.match(notYet.notes[0], /does not call Shared-Org\/error-triage's workflow yet/);
  const other = 'jobs:\n  x:\n    uses: Other-Org/error-triage/.github/workflows/triage.yml@v1\n      shared-ref: v1\n';
  assert.equal(bumpCaller(other, SOURCE, 'v2').text, other);
});

test('an app already on a later major is never taken back by a patch to an older one: no ref, no logic, no pull request', () => {
  const back = bumpCaller(callerAt('v2'), SOURCE, 'v1');
  assert.equal(back.text, callerAt('v2'));
  assert.equal(back.changed, false);
  assert.equal(back.ahead, true);
  assert.match(back.notes[0], /already calls the shared workflow at @v2, a later major than v1/);
  const plan = planTarget({
    target: TARGET,
    tag: 'v1.9.1',
    source: SOURCE,
    logicPath: 'src/logic.ts',
    logicSource: LOGIC,
    files: { logic: 'export const newer = 2;\n', caller: callerAt('v2') },
  });
  assert.deepEqual(plan.writes, []);
  const dir = appFolder({ caller: callerAt('v2') });
  const out = release({ tag: 'v1.9.1', config: CONFIG, logicSource: LOGIC, dryRun: true, locals: { [TARGET.repo]: dir } });
  assert.deepEqual(out, [{ repo: TARGET.repo, result: 'in step' }]);
});

test('no way back: a caller pinned to a later full version, a copy generated from a later release, or an old tag run again', () => {
  const args = { target: TARGET, source: SOURCE, logicPath: 'src/logic.ts', logicSource: LOGIC };
  // Pinned to a full version of a later major.
  for (const ref of ['v2.0.0', 'v2.0', 'v2.0.0-rc.1', 'V2', 'v10'])
    assert.equal(bumpCaller(callerAt(ref), SOURCE, 'v1').ahead, true, ref);
  assert.equal(bumpCaller(callerAt('v1.4.0'), SOURCE, 'v1').ahead, undefined);
  // A shared-ref whose value is on the next line is moved, and no note says otherwise.
  const nextLine = bumpCaller(`    uses: ${SOURCE}/.github/workflows/triage.yml@v1\n      shared-ref:\n        v1\n`, SOURCE, 'v2');
  assert.match(nextLine.text, /shared-ref:\n        v2\n/);
  assert.deepEqual(nextLine.notes, ['The calling workflow moves from @v1 to @v2.']);
  assert.deepEqual(
    planTarget({ ...args, tag: 'v1.9.1', files: { logic: 'export const newer = 2;\n', caller: callerAt('v2.0.0') } }).writes,
    [],
  );
  // The copy says it came from a later release: the caller missing, pinned to a commit, or on the same major.
  const newer = generatedCopy('export const newer = 2;\n', { source: SOURCE, tag: 'v2.1.0', path: 'src/logic.ts' });
  for (const caller of [null, callerAt('0123456789abcdef0123456789abcdef01234567'), callerAt('v1')]) {
    const plan = planTarget({ ...args, tag: 'v1.9.1', files: { logic: newer, caller } });
    assert.deepEqual(plan.writes, [], String(caller));
    assert.ok(plan.notes.some((n) => /was generated from v2\.1\.0, a later release than v1\.9\.1/.test(n)));
  }
  // Within a major: v1.0.1 run again after the app took v1.1.0.
  const held = generatedCopy('export const newer = 2;\n', { source: SOURCE, tag: 'v1.1.0', path: 'src/logic.ts' });
  assert.deepEqual(planTarget({ ...args, tag: 'v1.0.1', files: { logic: held, caller: callerAt('v1') } }).writes, []);
  // And forwards still works.
  assert.equal(planTarget({ ...args, tag: 'v1.1.1', files: { logic: held, caller: callerAt('v1') } }).writes.length, 1);
  assert.equal(noticeTag(held), 'v1.1.0');
  assert.equal(noticeTag(LOGIC), null);
  assert.equal(laterThan('v1.10.0', 'v1.9.9'), true);
  assert.equal(laterThan('v1.0.0', 'v1.0.0'), false);
  assert.equal(laterThan('v1.9.9', 'v2.0.0'), false);
});

test('bumpCaller: a quoted shared-ref with a space after it is moved without a false note', () => {
  const text = `    uses: ${SOURCE}/.github/workflows/triage.yml@v1\n      shared-ref: "v1" \n`;
  const out = bumpCaller(text, SOURCE, 'v2');
  assert.match(out.text, /shared-ref: "v2" \n/);
  assert.deepEqual(out.notes, ['The calling workflow moves from @v1 to @v2.']);
});

test('bumpCaller: a shared-ref it cannot move (a variable, a value on the next line) is said, never left silently behind', () => {
  for (const value of ['${{ vars.TRIAGE_REF }}', '>-\n        v1', 'main']) {
    const text = `    uses: ${SOURCE}/.github/workflows/triage.yml@v1\n    with:\n      shared-ref: ${value}\n`;
    const out = bumpCaller(text, SOURCE, 'v2');
    assert.match(out.text, /triage\.yml@v2\n/);
    assert.ok(out.notes.some((n) => /shared-ref is not written as a plain v2; a person must/.test(n)), value);
  }
  assert.equal(bumpCaller(callerAt('v1'), SOURCE, 'v2').notes.length, 1, 'a plain one needs no such note');
});

test('one app that fails does not stop the next, and is reported as failed', () => {
  const second = { ...TARGET, repo: 'Example-Org/second-app' };
  const app = appFolder();
  const run = (cmd, args) => {
    if (cmd === 'git' && args[0] === 'clone') {
      if (args.includes('https://github.com/Example-Org/example-app.git')) throw new Error('clone refused');
      cpSync(app, args.at(-1), { recursive: true });
    }
    if (cmd === 'gh' && args[1] === 'create') return 'https://github.com/Example-Org/second-app/pull/1\n';
    return '';
  };
  const out = release({
    tag: 'v1.0.0',
    config: { ...CONFIG, targets: [TARGET, second] },
    logicSource: LOGIC,
    run,
    workdir: mkdtempSync(join(tmpdir(), 'release-work-')),
  });
  assert.deepEqual(out, [
    { repo: TARGET.repo, result: 'failed', error: 'clone refused' },
    { repo: second.repo, result: 'opened', url: 'https://github.com/Example-Org/second-app/pull/1' },
  ]);
});

test('planTarget: the logic is replaced under the notice; an app in step gets nothing; a missing file is said', () => {
  const args = { target: TARGET, tag: 'v1.2.3', source: SOURCE, logicPath: 'src/logic.ts', logicSource: LOGIC };
  const copy = generatedCopy(LOGIC, { source: SOURCE, tag: 'v1.2.3', path: 'src/logic.ts' });
  const first = planTarget({ ...args, files: { logic: 'export const old = 0;\n', caller: callerAt('v1') } });
  assert.equal(first.branch, 'error-triage/v1.2.3');
  assert.equal(first.base, 'main');
  assert.deepEqual(first.writes, [
    { path: TARGET.logic, content: copy, what: "replaces the app's own logic with the generated copy of v1.2.3" },
  ]);
  assert.equal(first.title, 'chore(error-triage): take the shared error triage at v1.2.3');
  assert.match(first.body, /^Opened by the release of Shared-Org\/error-triage at v1\.2\.3\./);
  assert.match(first.body, /nothing merges on its own/);
  assert.match(first.body, /is generated\. Do not edit it in this repository/);
  assert.doesNotMatch(first.body, /The major changed/);
  assert.doesNotMatch(first.body, new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`), 'no long dashes');

  // The same logic released again under a later tag: the copy is already right, whatever tag its notice names.
  const older = generatedCopy(LOGIC, { source: SOURCE, tag: 'v1.0.0', path: 'src/logic.ts' });
  const inStep = planTarget({ ...args, files: { logic: older, caller: callerAt('v1') } });
  assert.deepEqual(inStep.writes, []);
  assert.match(inStep.notes[0], /already holds this logic/);

  const changed = planTarget({ ...args, files: { logic: older.replace('one = 1', 'one = 2'), caller: callerAt('v1') } });
  assert.equal(changed.writes[0].what, "replaces the generated logic with v1.2.3's");

  const empty = planTarget({ ...args, files: { logic: null, caller: null } });
  assert.equal(empty.writes[0].what, 'adds the logic at v1.2.3 (the file was not there)');
  assert.match(empty.notes[0], /error-triage\.yml is not there/);

  assert.throws(
    () => planTarget({ ...args, target: { ...TARGET, base: 'error-triage/v1.2.3' }, files: { logic: null, caller: null } }),
    /both error-triage\/v1\.2\.3/,
  );
});

test('planTarget: a new major moves the caller in the same pull request and warns about the default branch gap', () => {
  const copy = generatedCopy(LOGIC, { source: SOURCE, tag: 'v2.0.0', path: 'src/logic.ts' });
  const plan = planTarget({
    target: TARGET,
    tag: 'v2.0.0',
    source: SOURCE,
    logicPath: 'src/logic.ts',
    logicSource: LOGIC,
    files: { logic: copy, caller: callerAt('v1') },
  });
  assert.deepEqual(plan.writes, [
    { path: TARGET.caller, content: callerAt('v2'), what: 'calls the shared workflow at v2' },
  ]);
  assert.match(plan.body, /The major changed\. A repository_dispatch runs the calling workflow as the default branch has it, against a checkout of `main`/);
});

test('a dry run prints what it would do and changes nothing: no command runs, no file is written', () => {
  const dir = appFolder();
  const before = readFileSync(join(dir, TARGET.logic), 'utf8');
  const lines = [];
  const results = release({
    tag: 'v2.0.0',
    config: CONFIG,
    logicSource: LOGIC,
    dryRun: true,
    locals: { [TARGET.repo]: dir },
    run: () => assert.fail('a dry run on a folder runs no command'),
    log: (l) => lines.push(l),
  });
  assert.equal(results[0].result, 'would open');
  const said = lines.join('\n');
  assert.match(said, /Example-Org\/example-app \(into main\)/);
  assert.match(said, /would write functions\/error-triage\/logic\.ts: replaces the app's own logic/);
  assert.match(said, /would write \.github\/workflows\/error-triage\.yml: calls the shared workflow at v2/);
  assert.match(said, /would push the branch error-triage\/v2\.0\.0 \(never main\)/);
  assert.match(said, /would open a pull request into main: chore\(error-triage\)/);
  assert.equal(readFileSync(join(dir, TARGET.logic), 'utf8'), before);
  assert.equal(readFileSync(join(dir, TARGET.caller), 'utf8'), callerAt('v1'));
  // In step: nothing to open.
  const inStep = appFolder({ logic: generatedCopy(LOGIC, { source: SOURCE, tag: 'v1.0.0', path: 'src/logic.ts' }) });
  const again = release({ tag: 'v1.0.1', config: CONFIG, logicSource: LOGIC, dryRun: true, locals: { [TARGET.repo]: inStep } });
  assert.deepEqual(again, [{ repo: TARGET.repo, result: 'in step' }]);
});

test('a real run clones the base branch, pushes only its own branch and opens the pull request into the base', () => {
  const app = appFolder();
  const workdir = mkdtempSync(join(tmpdir(), 'release-work-'));
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'git' && args[0] === 'clone') cpSync(app, args.at(-1), { recursive: true });
    if (cmd === 'gh' && args[1] === 'list') return '\n';
    if (cmd === 'gh' && args[1] === 'create') return 'https://github.com/Example-Org/example-app/pull/7\n';
    return '';
  };
  const results = release({ tag: 'v2.0.0', config: CONFIG, logicSource: LOGIC, run, workdir });
  const clone = join(workdir, 'Example-Org__example-app');
  assert.deepEqual(results, [
    { repo: TARGET.repo, result: 'opened', url: 'https://github.com/Example-Org/example-app/pull/7' },
  ]);
  assert.equal(calls[0], `git clone --quiet --depth 1 --branch main https://github.com/Example-Org/example-app.git ${clone}`);
  assert.equal(calls[1], `git -C ${clone} checkout --quiet -B error-triage/v2.0.0`);
  const pushes = calls.filter((c) => / push /.test(c));
  assert.deepEqual(pushes, [`git -C ${clone} push --quiet --force origin HEAD:refs/heads/error-triage/v2.0.0`]);
  const create = calls.find((c) => c.startsWith('gh pr create'));
  assert.match(create, /--repo Example-Org\/example-app --base main --head error-triage\/v2\.0\.0 --title chore\(error-triage\)/);
  assert.equal(calls.some((c) => /merge/.test(c)), false, 'nothing is merged');
  // The clone holds the generated copy and the moved caller, and only those two were staged.
  assert.ok(readFileSync(join(clone, TARGET.logic), 'utf8').startsWith(NOTICE_MARK));
  assert.equal(readFileSync(join(clone, TARGET.caller), 'utf8'), callerAt('v2'));
  assert.deepEqual(
    calls.filter((c) => / add /.test(c)),
    [`git -C ${clone} add -- ${TARGET.logic}`, `git -C ${clone} add -- ${TARGET.caller}`],
  );
  assert.match(readFileSync(join(workdir, 'Example-Org__example-app-body.md'), 'utf8'), /^Opened by the release/);

  // A second run for the same tag updates the open pull request instead of opening another.
  const calls2 = [];
  const run2 = (cmd, args) => {
    calls2.push([cmd, ...args].join(' '));
    if (cmd === 'git' && args[0] === 'clone') cpSync(app, args.at(-1), { recursive: true });
    if (cmd === 'gh' && args[1] === 'list') return 'https://github.com/Example-Org/example-app/pull/7\n';
    return '';
  };
  const second = release({ tag: 'v2.0.0', config: CONFIG, logicSource: LOGIC, run: run2, workdir: mkdtempSync(join(tmpdir(), 'release-work-')) });
  assert.equal(second[0].result, 'updated');
  assert.ok(calls2.some((c) => c.startsWith('gh pr edit https://github.com/Example-Org/example-app/pull/7')));
  assert.equal(calls2.some((c) => c.startsWith('gh pr create')), false);
});

test('a real run refuses a local folder, and a bad tag stops before anything is read', () => {
  const run = () => assert.fail('nothing runs');
  assert.throws(
    () => release({ tag: 'v1.0.0', config: CONFIG, logicSource: LOGIC, locals: { [TARGET.repo]: '/x' }, run }),
    /--local is for --dry-run only/,
  );
  assert.throws(() => release({ tag: 'v1', config: CONFIG, logicSource: LOGIC, run }), /vX\.Y\.Z/);
  assert.equal(branchFor('v1.2.3'), 'error-triage/v1.2.3');
});

test('the command line: a dry run against a folder, with the real logic; a wrong argument exits 1 with the usage', () => {
  const dir = appFolder();
  const targets = join(mkdtempSync(join(tmpdir(), 'release-cfg-')), 'targets.json');
  writeFileSync(targets, JSON.stringify(CONFIG));
  const out = spawnSync(
    'node',
    [SCRIPT, '--tag', 'v1.0.0', '--dry-run', '--targets', targets, '--local', `${TARGET.repo}=${dir}`],
    { encoding: 'utf8' },
  );
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /would write functions\/error-triage\/logic\.ts/);
  assert.match(out.stdout, /Example-Org\/example-app: would open\n$/);
  assert.equal(readFileSync(join(dir, TARGET.logic), 'utf8'), 'export const old = 0;\n');
  const noTag = spawnSync('node', [SCRIPT, '--dry-run', '--targets', targets], { encoding: 'utf8' });
  assert.equal(noTag.status, 1);
  assert.match(noTag.stderr, /A release tag reads vX\.Y\.Z/);
  const wrong = spawnSync('node', [SCRIPT, '--push'], { encoding: 'utf8' });
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /Unknown argument "--push"/);
  assert.deepEqual(readArgs(['--tag', 'v1.0.0', '--local', 'a/b=/c', '--dry-run']), {
    tag: 'v1.0.0',
    dryRun: true,
    targets: undefined,
    locals: { 'a/b': '/c' },
  });
});
