#!/usr/bin/env node
// What a release does to the apps that use this repository (README, "How to release"). For each app listed in
// targets.json it prepares one pull request into the app's base branch which
//   (a) replaces the app's copy of logic.ts with the released one, under a notice saying it is generated, and
//   (b) moves the @vN ref of the app's calling workflow (and its shared-ref input) when the major changed.
// It never pushes to an app's base branch: it pushes one branch, error-triage/<tag>, and opens or updates the
// pull request from it. An app that is already in step gets no pull request.
//
//   node scripts/release.mjs --tag v1.2.3 [--dry-run] [--targets targets.json] [--local <owner/name>=<folder>]...
//
// --dry-run prints what it would do and changes nothing, anywhere. --local reads an app from a folder on this
// machine instead of cloning it, and is allowed only with --dry-run, so a real release always starts from a fresh
// clone of the base branch. A real run needs git and gh signed in with a token that can read and write the apps
// (the release workflow gives it RELEASE_TOKEN).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The first line of the notice on every generated copy; how a copy is known to be one. */
export const NOTICE_MARK = '// GENERATED FILE, DO NOT EDIT IT HERE.';

/** `v1.2.3` read: its numbers and the moving major ref (`v1`) an app calls the workflow at. */
export function parseTag(tag) {
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(String(tag ?? ''));
  if (!m) throw new Error(`A release tag reads vX.Y.Z, for example v1.2.3; got "${tag ?? ''}".`);
  return { tag: m[0], major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), majorRef: `v${m[1]}` };
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** A path inside a repository: relative, forward slashes, never climbing out. */
function repoPath(v, name) {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`targets.json needs "${name}".`);
  if (isAbsolute(v) || v.includes('\\') || normalize(v).split('/').includes('..'))
    throw new Error(`targets.json: "${name}" must be a path inside the repository; got "${v}".`);
  return v;
}

/** targets.json checked: this repository, where its logic is, and the apps with their four values each. */
export function readTargets(json) {
  if (typeof json?.source !== 'string' || !REPO.test(json.source))
    throw new Error('targets.json needs "source", this repository as owner/name.');
  const logic = repoPath(json.logic, 'logic');
  if (!Array.isArray(json.targets)) throw new Error('targets.json needs "targets", a list.');
  const seen = new Set();
  const targets = json.targets.map((t, i) => {
    const at = `targets[${i}]`;
    if (typeof t?.repo !== 'string' || !REPO.test(t.repo))
      throw new Error(`targets.json needs "${at}.repo" as owner/name.`);
    if (t.repo.toLowerCase() === json.source.toLowerCase())
      throw new Error(`targets.json: ${at} is this repository itself.`);
    if (seen.has(t.repo.toLowerCase())) throw new Error(`targets.json lists ${t.repo} twice.`);
    seen.add(t.repo.toLowerCase());
    if (typeof t.base !== 'string' || !/^[A-Za-z0-9._/-]+$/.test(t.base))
      throw new Error(`targets.json needs "${at}.base", the branch the pull request goes into.`);
    return {
      repo: t.repo,
      base: t.base,
      logic: repoPath(t.logic, `${at}.logic`),
      caller: repoPath(t.caller, `${at}.caller`),
    };
  });
  return { source: json.source, logic, targets };
}

/** The notice at the top of an app's copy. */
export function noticeFor({ source, tag, path }) {
  return [
    NOTICE_MARK,
    `// Generated from ${source} at ${tag} (${path}) by that repository's release.`,
    '// To change it, change it there and release: the release opens a pull request that replaces this copy.',
    '',
  ].join('\n');
}

/** A copy without its notice: the leading comment lines from the mark down, and the one empty line after them. */
export function withoutNotice(text) {
  if (!text.startsWith(NOTICE_MARK)) return text;
  const lines = text.split('\n');
  let i = 0;
  while (i < lines.length && lines[i].startsWith('//')) i++;
  if (lines[i] === '') i++;
  return lines.slice(i).join('\n');
}

/** The release a generated copy says it came from (`v1.2.3`), or null for a file with no notice. */
export function noticeTag(text) {
  if (!text.startsWith(NOTICE_MARK)) return null;
  return /^\/\/ Generated from \S+ at (v\d+\.\d+\.\d+) /m.exec(text.split('\n').slice(0, 3).join('\n'))?.[1] ?? null;
}

/** True when release `a` is later than release `b`. */
export function laterThan(a, b) {
  const x = parseTag(a);
  const y = parseTag(b);
  for (const k of ['major', 'minor', 'patch']) if (x[k] !== y[k]) return x[k] > y[k];
  return false;
}

/** The released logic as an app holds it: the notice, an empty line, the file. */
export function generatedCopy(logicSource, about) {
  return `${noticeFor(about)}\n${logicSource}`;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * The calling workflow with its refs moved to the release's major. Only a moving major ref (`@v1`) is moved; a
 * caller pinned to anything else (a commit, a full version, a branch) is left as it is and said so. The
 * `shared-ref` input follows the `uses` line, since the two must name the same ref.
 */
export function bumpCaller(text, source, majorRef) {
  const uses = new RegExp(
    `^(\\s*(?:-\\s*)?uses:\\s*['"]?${escapeRe(source)}/\\.github/workflows/[\\w.-]+\\.ya?ml@)([^\\s'"#]+)`,
    'gim',
  );
  const found = [...text.matchAll(uses)].map((m) => m[2]);
  if (!found.length)
    return {
      text,
      changed: false,
      notes: [`It does not call ${source}'s workflow yet, so no ref was moved.`],
    };
  // An app already on a later major is never taken back: a patch to an old major is not for it. This reads a
  // moving major (v2) and anything that starts like one (v2.0.0, v2.0, v2.0.0-rc.1) alike, and comes before
  // anything else is decided. A caller pinned to a bare commit says nothing of its major; the copy's notice does.
  const major = Number(majorRef.slice(1));
  const later = found.filter((r) => Number(/^v(\d+)(?!\d)/i.exec(r)?.[1] ?? -1) > major);
  if (later.length)
    return {
      text,
      changed: false,
      ahead: true,
      notes: [`It already calls the shared workflow at @${later.join(', @')}, a later major than ${majorRef}, so nothing was changed.`],
    };
  const pinned = found.filter((r) => !/^v\d+$/.test(r));
  if (pinned.length)
    return {
      text,
      changed: false,
      notes: [
        `It calls the shared workflow at ${pinned.join(', ')}, not at a moving major tag, so the ref was left for a person to move to ${majorRef}.`,
      ],
    };
  const from = [...new Set(found.filter((r) => r !== majorRef))];
  let out = text.replace(uses, (_, before) => `${before}${majorRef}`);
  // shared-ref: v1, 'v1' or "v1", whatever follows on the line.
  out = out.replace(/^(\s*shared-ref:\s*['"]?)v\d+(?=['"]?\s*(?:#.*)?$)/gm, (_, before) => `${before}${majorRef}`);
  const changed = out !== text;
  const notes = [];
  if (from.length) notes.push(`The calling workflow moves from @${from.join(', @')} to @${majorRef}.`);
  else if (changed) notes.push(`The calling workflow's shared-ref now says ${majorRef}, like its uses line.`);
  // A shared-ref written any other way (on the next line, from a variable) cannot be moved here.
  const refs = [...out.matchAll(/^[ \t]*shared-ref:\s*(.*)$/gm)].map((m) => m[1].replace(/\s+#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2'));
  if (refs.some((r) => r !== majorRef))
    notes.push(`shared-ref is not written as a plain ${majorRef}; a person must make it name the same ref as the uses line.`);
  return { text: out, changed, notes };
}

/** The branch a release's pull request comes from, one per tag, the same name in every app. */
export const branchFor = (tag) => `error-triage/${tag}`;

/**
 * What one app's pull request holds, worked out from the app's two files as its base branch has them (null for a
 * file that is not there). `writes` is empty when the app is already in step.
 */
export function planTarget({ target, tag, source, logicPath, logicSource, files }) {
  const { majorRef } = parseTag(tag);
  const branch = branchFor(tag);
  if (branch === target.base)
    throw new Error(`${target.repo}: the release branch and the base branch are both ${branch}.`);
  const writes = [];
  const notes = [];
  let bumped = files.caller === null ? null : bumpCaller(files.caller, source, majorRef);
  const copy = generatedCopy(logicSource, { source, tag, path: logicPath });
  // A copy generated from a later release than this one is never taken back, whatever the caller says: an old
  // tag run again, or a patch to an old major, changes nothing in an app that has moved on.
  const held = files.logic === null ? null : noticeTag(files.logic);
  if (held && laterThan(held, tag)) {
    notes.push(`${target.logic} was generated from ${held}, a later release than ${tag}, so nothing was changed.`);
    bumped = { text: files.caller, changed: false, ahead: true, notes: [] };
  }
  if (bumped?.ahead) {
    // Ahead already: neither its caller nor its logic is taken back to this release.
  } else if (files.logic === null) {
    writes.push({ path: target.logic, content: copy, what: `adds the logic at ${tag} (the file was not there)` });
  } else if (withoutNotice(files.logic) !== logicSource) {
    const hadNotice = files.logic.startsWith(NOTICE_MARK);
    writes.push({
      path: target.logic,
      content: copy,
      what: hadNotice
        ? `replaces the generated logic with ${tag}'s`
        : `replaces the app's own logic with the generated copy of ${tag}`,
    });
  } else {
    notes.push(`${target.logic} already holds this logic, so it was left as it is.`);
  }
  if (bumped === null) {
    notes.push(`${target.caller} is not there, so no ref was moved.`);
  } else {
    notes.push(...bumped.notes);
    if (bumped.changed)
      writes.push({ path: target.caller, content: bumped.text, what: `calls the shared workflow at ${majorRef}` });
  }
  const title = `chore(error-triage): take the shared error triage at ${tag}`;
  const majorMoved = writes.some((w) => w.path === target.caller);
  const body = [
    `Opened by the release of ${source} at ${tag}. Review it like any other change; nothing merges on its own.`,
    `## What changes\n\n${writes.map((w) => `- \`${w.path}\`: ${w.what}.`).join('\n')}`,
    notes.length ? `## Notes\n\n${notes.map((n) => `- ${n}`).join('\n')}` : '',
    `## Before merging\n\n- \`${target.logic}\` is generated. Do not edit it in this repository: change it in ${source} and release.\n- This app's own triage files (its config, its prompt parts, its \`TriageApp\`, its wiring) are not touched. Run this app's checks on this branch; they prove its values still fit the logic.${
      majorMoved
        ? `\n- The major changed. A repository_dispatch runs the calling workflow as the default branch has it, against a checkout of \`${target.base}\`. Until this reaches the default branch, the old major's workflow runs on these files, so read ${source}'s release notes for ${tag} before merging.`
        : ''
    }`,
    `Release notes: https://github.com/${source}/releases/tag/${tag}`,
  ]
    .filter(Boolean)
    .join('\n\n');
  return { repo: target.repo, base: target.base, branch, writes, notes, title, body };
}

const readOrNull = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null);

/** Runs a command and answers what it printed. The one place this script touches git and GitHub. */
function runCommand(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts });
}

/**
 * The release for every target. `locals` maps owner/name to a folder (dry run only). `run` is the command runner,
 * `log` takes each line of the account. Answers one result per target: 'opened', 'updated', 'in step', 'would open' or 'failed'.
 */
export function release({ tag, config, logicSource, dryRun = false, locals = {}, run = runCommand, log = () => {}, workdir }) {
  parseTag(tag);
  const { source, logic: logicPath, targets } = readTargets(config);
  if (!dryRun && Object.keys(locals).length)
    throw new Error('--local is for --dry-run only: a real release starts from a fresh clone of the base branch.');
  const results = [];
  for (const target of targets) {
    // One app that cannot be reached or pushed to does not stop the others; it is reported as failed.
    try {
    log(`\n${target.repo} (into ${target.base})`);
    let dir = locals[target.repo];
    if (dir) {
      log(`  reading the folder ${dir}`);
    } else {
      const root = workdir ?? mkdtempSync(join(tmpdir(), 'error-triage-release-'));
      dir = join(root, target.repo.replace('/', '__'));
      log(`  cloning ${target.base}`);
      run('git', ['clone', '--quiet', '--depth', '1', '--branch', target.base, `https://github.com/${target.repo}.git`, dir]);
    }
    const plan = planTarget({
      target,
      tag,
      source,
      logicPath,
      logicSource,
      files: { logic: readOrNull(join(dir, target.logic)), caller: readOrNull(join(dir, target.caller)) },
    });
    for (const n of plan.notes) log(`  note: ${n}`);
    if (!plan.writes.length) {
      log('  in step already: no pull request.');
      results.push({ repo: target.repo, result: 'in step' });
      continue;
    }
    if (dryRun) {
      for (const w of plan.writes) log(`  would write ${w.path}: ${w.what}`);
      log(`  would push the branch ${plan.branch} (never ${target.base})`);
      log(`  would open a pull request into ${target.base}: ${plan.title}`);
      log(plan.body.replace(/^/gm, '  | '));
      results.push({ repo: target.repo, result: 'would open', plan });
      continue;
    }
    const git = (...args) => run('git', ['-C', dir, ...args]);
    git('checkout', '--quiet', '-B', plan.branch);
    for (const w of plan.writes) {
      mkdirSync(dirname(join(dir, w.path)), { recursive: true });
      writeFileSync(join(dir, w.path), w.content);
      git('add', '--', w.path);
      log(`  wrote ${w.path}: ${w.what}`);
    }
    git(
      '-c',
      'user.name=error-triage-release',
      '-c',
      'user.email=error-triage-release@users.noreply.github.com',
      'commit',
      '--quiet',
      '-m',
      plan.title,
      '-m',
      `Generated by the release of ${source} at ${tag}.`,
    );
    // The branch only, by its full name; the base branch is never a push target.
    git('push', '--quiet', '--force', 'origin', `HEAD:refs/heads/${plan.branch}`);
    const bodyFile = join(dirname(dir), `${target.repo.replace('/', '__')}-body.md`);
    writeFileSync(bodyFile, plan.body);
    const open = run('gh', ['pr', 'list', '--repo', target.repo, '--head', plan.branch, '--base', target.base, '--state', 'open', '--json', 'url', '--jq', '.[0].url // empty']).trim();
    let url = open;
    if (open) {
      run('gh', ['pr', 'edit', open, '--title', plan.title, '--body-file', bodyFile]);
    } else {
      url = run('gh', ['pr', 'create', '--repo', target.repo, '--base', target.base, '--head', plan.branch, '--title', plan.title, '--body-file', bodyFile]).trim();
    }
    log(`  pull request: ${url}`);
    results.push({ repo: target.repo, result: open ? 'updated' : 'opened', url });
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      log(`  failed: ${error}`);
      results.push({ repo: target.repo, result: 'failed', error });
    }
  }
  return results;
}

/** The command line read: --tag, --dry-run, --targets, and any number of --local owner/name=folder. */
export function readArgs(argv) {
  const out = { tag: undefined, dryRun: false, targets: undefined, locals: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--tag') out.tag = argv[++i];
    else if (a === '--targets') out.targets = argv[++i];
    else if (a === '--local') {
      const m = /^([^=]+)=(.+)$/.exec(argv[++i] ?? '');
      if (!m) throw new Error('--local reads owner/name=folder.');
      out.locals[m[1]] = m[2];
    } else throw new Error(`Unknown argument "${a}". Use: release.mjs --tag vX.Y.Z [--dry-run] [--targets targets.json] [--local owner/name=folder]`);
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const args = readArgs(process.argv.slice(2));
    const config = JSON.parse(readFileSync(args.targets ?? join(root, 'targets.json'), 'utf8'));
    const { logic } = readTargets(config);
    const results = release({
      tag: args.tag,
      config,
      logicSource: readFileSync(join(root, logic), 'utf8'),
      dryRun: args.dryRun,
      locals: args.locals,
      log: (line) => process.stdout.write(`${line}\n`),
    });
    process.stdout.write(`\n${results.map((r) => `${r.repo}: ${r.result}${r.url ? ` ${r.url}` : ''}`).join('\n')}\n`);
    if (results.some((r) => r.result === 'failed')) process.exit(1);
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
}
