#!/usr/bin/env node
// A step of the triage workflow (.github/workflows/triage.yml) right after Claude Code runs: tells a run that
// Claude Code could not start, because the provider refused the sign-in or the model, from an ordinary run.
//
//   node scripts/triage-access.mjs <folder> <provider: bedrock | api> <docs path>
//
// A run is refused only when Claude Code wrote no outcome.json AND its answer shows an authentication, access or
// model-not-found error: claude.json says is_error with such a message, or, when claude.json is missing or not
// JSON, the exit was not 0 and claude-stderr.txt or the raw answer carries such a message. Then the workflow opens
// nothing and tells the function the group is still new, as it does with no sign-in, so the group is sent again
// once the sign-in or the model access is fixed. Any other run, Claude finding nothing included, is not refused
// and goes on to the outcome step as before.
//
// Prints GitHub Actions outputs: refused=true|false, and with true, note=... (the function's note). The message
// that matched goes to the log as an ::error:: line, never to the function.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Messages that mean the provider refused the sign-in or the model, from the Claude API, Bedrock or AWS. */
export const REFUSALS = [
  /\bauthentication_error\b/i,
  /\bpermission_error\b/i,
  /\bnot_found_error\b/i,
  /invalid (x-)?api[ -]key/i,
  /API Error[^:\n]*:\s*(401|403|404)\b/i,
  /issue with the selected model/i,
  /may not exist or you may not have access/i,
  /AccessDenied(Exception)?/,
  /UnrecognizedClientException/,
  /ExpiredToken(Exception)?/,
  /InvalidSignatureException/,
  /security token included in the request is (invalid|expired)/i,
  /request signature we calculated does not match/i,
  /is not authorized to perform/i,
  /(don't|do not) have access to the model/i,
  /model identifier is invalid/i,
  /ResourceNotFoundException/,
  /use case details have not been submitted/i,
  /on-demand throughput isn.t supported/i,
  /could not load credentials/i,
];

const PROVIDERS = { bedrock: 'AWS Bedrock', api: 'The Claude API' };

const readText = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : '');

/** The first line of the text that matches a refusal, or null. */
export function refusalIn(text) {
  for (const line of String(text ?? '').split('\n'))
    if (REFUSALS.some((r) => r.test(line))) return line.trim().slice(0, 500);
  return null;
}

/**
 * The refusal message of a run, or null for a run that is not refused. `claudeRaw` is claude.json as text,
 * `stderr` what Claude Code wrote to stderr, `exitText` the "claude exit N" line.
 */
export function refusal({ outcomeWritten, claudeRaw, stderr, exitText }) {
  if (outcomeWritten) return null;
  let claude = null;
  try {
    claude = JSON.parse(claudeRaw);
  } catch {
    claude = null;
  }
  if (claude && typeof claude === 'object' && !Array.isArray(claude)) {
    if (claude.is_error !== true) return null;
    return refusalIn(typeof claude.result === 'string' ? claude.result : '') ?? refusalIn(stderr);
  }
  const exit = /claude exit (\d+)/.exec(exitText ?? '');
  if (!exit || exit[1] === '0') return null;
  return refusalIn(stderr) ?? refusalIn(claudeRaw);
}

/** The function's note for a refused run, naming the provider. */
export function noteOf(provider, docs) {
  const name = PROVIDERS[provider] ?? 'The AI provider';
  return `${name} refused the triage's sign-in or model access (${docs}); sent again once it is fixed.`;
}

/** Reads the folder and answers the outputs, with the matched message as `reason` when refused. */
export function run(dir, provider, docs) {
  const reason = refusal({
    outcomeWritten: existsSync(join(dir, 'outcome.json')),
    claudeRaw: readText(join(dir, 'claude.json')),
    stderr: readText(join(dir, 'claude-stderr.txt')),
    exitText: readText(join(dir, 'claude-exit.txt')),
  });
  if (!reason) return { refused: 'false' };
  return { refused: 'true', note: noteOf(provider, docs), reason };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [dir = '.triage', provider = '', docs = ''] = process.argv.slice(2);
  const out = run(dir, provider, docs);
  if (out.refused === 'true')
    process.stderr.write(`::error::${out.note.replace(/\.$/, '')}: ${out.reason.replace(/[\r\n]+/g, ' ')}\n`);
  process.stdout.write(`refused=${out.refused}\n`);
  if (out.note) process.stdout.write(`note=${out.note}\n`);
}
