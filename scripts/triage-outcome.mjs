#!/usr/bin/env node
// The last step of the triage workflow (.github/workflows/triage.yml) before GitHub is touched: reads the
// dispatch payload, Claude's outcome and explanation, Claude's own JSON answer and the diff, decides whether the
// run opens a pull request or an issue, or (since v1.3.0) nothing because nothing needs to change, and writes the
// body for it.
//
//   node scripts/triage-outcome.mjs <folder> <config.json>
//
// App-neutral: the two things a body says that differ from one app to the next come from the app's triage config,
// the second argument: `docs` is the path of the app's triage document, `resultsPage` is where a person sees the
// result, as the footer names it. Without either, or without a config, the script stops with exit 1 and writes
// nothing; no path and no value is assumed for an app.
//
// Reads from the folder: payload.json (the repository_dispatch client_payload), outcome.json and explanation.md
// (written by Claude, either may be missing), claude.json (the `--output-format json` answer, may be missing or not
// JSON), diff-stat.txt and diff.patch (the working tree after Claude, outside the folder). Writes pr-body.md,
// issue-body.md or nothing-body.md next to them. Prints GitHub Actions outputs, one per line:
// outcome=pr|issue|nothing, title=..., summary=...
// and, only when Claude wrote one, plain_summary=... Two different things: `summary` is the sentence for the
// function's note (made here from the cause and the fix, as before); `plain_summary` is Claude's own `summary`
// from outcome.json, in plain words for a reader with no technical background, which the workflow posts to the
// function as the top-level `summary` of the result. With none written the line is not printed at all.
// A pull request needs outcome "fixed" and a diff that is not empty. Nothing is opened ("nothing") only when
// Claude wrote outcome "nothing_to_do" with a `reason` and left the tree as it was: the workflow then tells the
// function the group is ignored, with the reason as the note, and nothing-body.md is what it says on an issue an
// earlier run left open. Anything else is an issue, so a run that ends badly, or one that says nothing needs to
// change without saying why, still leaves a trace a person can read.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TITLE_MAX = 70;
/** The most characters of Claude's plain summary that reach the function. */
export const PLAIN_SUMMARY_MAX = 400;

/** JSON from a file, or null when the file is missing or not JSON. */
export function readJson(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** Text from a file, or '' when it is missing. */
export function readText(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

/** A string field of an object, trimmed, or the fallback. */
const field = (o, name, fallback = '') =>
  o && typeof o[name] === 'string' && o[name].trim() ? o[name].trim() : fallback;
const list = (o, name) =>
  o && Array.isArray(o[name]) ? o[name].filter((x) => typeof x === 'string') : [];

/** One line for a GitHub Actions output: no newlines (a multi-line value needs the heredoc form, which this avoids). */
export const oneLine = (s) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();

/** The title of the pull request or issue: Claude's, cut to TITLE_MAX, with the fingerprint on the end. */
export function titleOf(payload, outcome) {
  const fp = payload?.fingerprint ?? 'unknown';
  const own = field(outcome, 'title');
  const base =
    own ||
    `${payload?.kind ?? 'error'} on ${payload?.route ?? '?'}: ${payload?.message ?? 'an error people saw'}`;
  const cut = base.length > TITLE_MAX ? base.slice(0, TITLE_MAX).trimEnd() : base;
  return `${cut} (${fp})`;
}

/**
 * The decision: a pull request only for a fixed outcome with a change in the tree; nothing at all only for
 * "nothing_to_do" with a reason and no change in the tree; an issue for everything else.
 */
export function decide(outcome, diffStat) {
  const changed = diffStat.trim().length > 0;
  const kind = field(outcome, 'outcome', 'not_fixed');
  if (kind === 'fixed' && changed) return 'pr';
  if (kind === 'nothing_to_do' && !changed && field(outcome, 'reason')) return 'nothing';
  return 'issue';
}

/** The diagnostics table every body carries. */
export function diagnosticsTable(payload) {
  const s = payload?.sample ?? {};
  const rows = [
    ['Fingerprint', payload?.fingerprint],
    [
      'Seen',
      `${payload?.count ?? '?'} time(s), ${payload?.first_seen ?? '?'} to ${payload?.last_seen ?? '?'}`,
    ],
    ['Kind', payload?.kind],
    ['Route', payload?.route],
    ['Message shown', payload?.message],
    ['Page', s.page],
    ['Record', [s.record_module, s.record_id].filter(Boolean).join(' ') || null],
    ['Action', s.action],
    ['Field', s.field],
    ['HTTP status', s.http_status == null ? null : String(s.http_status)],
    ['Server reference', s.server_ref],
    ['Thrown', s.raw],
    ['Build', s.build],
    ['Browser', s.browser],
    ['Viewport', s.viewport],
    [
      'Console errors',
      Array.isArray(s.console_errors) && s.console_errors.length
        ? s.console_errors.map((l) => `\`${String(l).replace(/`/g, "'")}\``).join('<br>')
        : null,
    ],
  ].filter(([, v]) => v !== null && v !== undefined && v !== '');
  const cell = (v) => String(v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  return ['| What | Value |', '|---|---|', ...rows.map(([k, v]) => `| ${k} | ${cell(v)} |`)].join(
    '\n',
  );
}

/** What Claude's own JSON answer says about the run: cost and turns when present. */
export function runFacts(claude, exitText) {
  const parts = [];
  const exit = /claude exit (\d+)/.exec(exitText ?? '');
  if (exit) parts.push(`Claude Code exit ${exit[1]}`);
  if (claude && typeof claude === 'object') {
    if (typeof claude.total_cost_usd === 'number')
      parts.push(`cost $${claude.total_cost_usd.toFixed(2)}`);
    if (typeof claude.num_turns === 'number') parts.push(`${claude.num_turns} turns`);
    if (claude.is_error === true) parts.push('Claude Code reported an error');
  }
  return parts.join(', ');
}

/**
 * The app's own words in a body, checked: `docs` (the path of the app's triage document, named in the first line)
 * and `resultsPage` (where a person sees the result, as the footer names it, for example "the settings page
 * /settings/errors"). Both are needed; nothing here falls back to one app's values.
 */
export function appOf(app) {
  const need = (name) => {
    const v = app?.[name];
    if (typeof v !== 'string' || !v.trim())
      throw new Error(`The triage outcome needs the app's "${name}".`);
    return oneLine(v);
  };
  return { docs: need('docs'), resultsPage: need('resultsPage') };
}

/** The body: the explanation, the outcome's facts, the diagnostics, the checks, the footer. */
export function buildBody({
  payload,
  outcome,
  explanation,
  diffStat,
  claude,
  exitText,
  kind,
  app,
}) {
  const { docs, resultsPage } = appOf(app);
  const parts = [];
  const outcomeKind = field(outcome, 'outcome', 'not_fixed');
  if (kind === 'pr') {
    parts.push(
      `Opened by the Error triage workflow from the error log (${docs}). Review it like any other change; nothing merges on its own.`,
    );
  } else if (kind === 'nothing') {
    parts.push(
      `Left by the Error triage workflow from the error log (${docs}). Claude looked at this error again and found that nothing needs to change; the reason is below. The triage closes nothing: a person decides whether to close this.`,
    );
  } else if (outcomeKind === 'nothing_to_do') {
    parts.push(
      `Opened by the Error triage workflow from the error log (${docs}). Claude said nothing needs to change, but ${diffStat.trim() ? 'left a change in the tree' : 'gave no reason'}, so this is an issue for a person to check.`,
    );
  } else if (outcomeKind === 'not_reproduced') {
    parts.push(
      `Opened by the Error triage workflow from the error log (${docs}). Claude could not make this fail from the payload; what it found is below.`,
    );
  } else if (outcomeKind === 'fixed') {
    parts.push(
      `Opened by the Error triage workflow from the error log (${docs}). Claude reported a fix but left no change in the tree, so this is an issue, not a pull request.`,
    );
  } else {
    parts.push(
      `Opened by the Error triage workflow from the error log (${docs}). Claude reproduced it or got close, and a person needs to decide the fix; what it found is below.`,
    );
  }
  if (explanation.trim()) parts.push(explanation.trim());
  else
    parts.push(
      '## What Claude found\n\nNo explanation was written: the run stopped before the end. The run log and the triage artifact carry what there is.',
    );
  const facts = [];
  const cause = field(outcome, 'cause');
  const fix = field(outcome, 'fix');
  const test = field(outcome, 'test');
  const reason = outcomeKind === 'nothing_to_do' ? field(outcome, 'reason') : '';
  if (reason) facts.push(`Why nothing needs to change: ${reason}`);
  if (cause) facts.push(`Cause: ${cause}`);
  if (fix) facts.push(`Fix: ${fix}`);
  if (test) facts.push(`Test: ${test}`);
  if (facts.length) parts.push(`## In short\n\n${facts.map((f) => `- ${f}`).join('\n')}`);
  parts.push(`## Diagnostics\n\n${diagnosticsTable(payload)}`);
  const checks = list(outcome, 'checks');
  const notRun = list(outcome, 'not_run');
  if (checks.length || notRun.length) {
    parts.push(
      `## Checks\n\n${[...checks.map((c) => `- ${c}`), ...notRun.map((c) => `- Not run here: ${c}`)].join('\n')}`,
    );
  }
  if (diffStat.trim()) parts.push(`## Files\n\n\`\`\`\n${diffStat.trim()}\n\`\`\``);
  const facts2 = runFacts(claude, exitText);
  if (kind === 'nothing')
    parts.push(
      `---\n${['Error triage workflow', facts2].filter(Boolean).join('; ')}. This run opened no pull request and no issue.`,
    );
  else parts.push(
    `---\n${['Error triage workflow', facts2].filter(Boolean).join('; ')}. The branch is \`triage/${payload?.fingerprint ?? 'unknown'}\`; ${resultsPage} shows this link beside every row of the group.`,
  );
  return parts.join('\n\n');
}

/** One sentence for the function's note column (the `note` of the result, not its `summary`: see plainSummaryOf). */
export function summaryOf(outcome, kind) {
  const outcomeKind = field(outcome, 'outcome', 'not_fixed');
  if (kind === 'pr')
    return oneLine(field(outcome, 'fix') || field(outcome, 'cause') || 'A fix is proposed.').slice(
      0,
      300,
    );
  // Nothing to do: the note is Claude's reason, as it wrote it.
  if (kind === 'nothing') return oneLine(field(outcome, 'reason')).slice(0, 300);
  if (outcomeKind === 'not_reproduced')
    return oneLine(`Could not be reproduced from the payload. ${field(outcome, 'cause')}`).slice(
      0,
      300,
    );
  return oneLine(`Needs a person. ${field(outcome, 'cause') || field(outcome, 'fix')}`).slice(
    0,
    300,
  );
}

/**
 * Claude's plain summary (`summary` in outcome.json: what went wrong and what was found or proposed, for a reader
 * with no technical background) as the function receives it: trimmed, every run of white space one space, and at
 * most PLAIN_SUMMARY_MAX characters, cut at the end of a word. A word so long that going back to its start would
 * drop more than half of the limit (a long address, say) is cut at the limit instead, so a stub is never sent.
 * Control characters count as white space. '' when Claude wrote none, wrote only white space, or wrote something
 * that is not text: the caller then leaves the field out, so the function never gets an empty one or a stand-in.
 */
export function plainSummaryOf(outcome) {
  const raw = outcome && typeof outcome.summary === 'string' ? outcome.summary : '';
  // Control characters, and half of a two-unit character with no other half, are read as a space.
  const text = oneLine(
    raw.replace(/[\u0000-\u001f\u007f-\u009f]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, ' '),
  );
  if (text.length <= PLAIN_SUMMARY_MAX) return text;
  let cut = text.slice(0, PLAIN_SUMMARY_MAX);
  // The limit fell inside a word: go back to the last whole one, unless that word is most of what is kept.
  const space = cut.lastIndexOf(' ');
  if (text[PLAIN_SUMMARY_MAX] !== ' ' && space >= PLAIN_SUMMARY_MAX / 2) cut = cut.slice(0, space);
  // Never half of a character that takes two code units.
  return cut.replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

/** The app's words from its triage config file: `docs` and `resultsPage`. A missing or broken file gives neither. */
export function appFromConfig(path) {
  const config = readJson(path);
  return { docs: config?.docs, resultsPage: config?.resultsPage };
}

/** Reads the folder, writes the body in the app's words (appOf), answers the outputs. */
export function run(dir, app) {
  appOf(app);
  const payload = readJson(join(dir, 'payload.json')) ?? {};
  const outcome = readJson(join(dir, 'outcome.json'));
  const explanation = readText(join(dir, 'explanation.md'));
  const claude = readJson(join(dir, 'claude.json'));
  const exitText = readText(join(dir, 'claude-exit.txt'));
  const diffStat = readText(join(dir, 'diff-stat.txt'));
  const kind = decide(outcome, diffStat);
  const title = titleOf(payload, outcome);
  const body = buildBody({ payload, outcome, explanation, diffStat, claude, exitText, kind, app });
  writeFileSync(join(dir, `${kind}-body.md`), body);
  const out = { outcome: kind, title: oneLine(title), summary: summaryOf(outcome, kind) };
  const plain = plainSummaryOf(outcome);
  // No key at all without one, so no empty output line and no empty field downstream.
  if (plain) out.plain_summary = plain;
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2] ?? '.triage';
  try {
    const out = run(dir, appFromConfig(process.argv[3] ?? ''));
    for (const [k, v] of Object.entries(out)) process.stdout.write(`${k}=${v}\n`);
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
}
