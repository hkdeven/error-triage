#!/usr/bin/env node
// What the triage workflow gives Claude Code, made from the app's triage config (README, "The config"): the
// prompt, which is the shared template (prompt/PROMPT.template.md) with the app's values and parts filled in, and
// the list of tools Claude may use, which is the fixed list plus one Bash rule per check the config allows.
// App-neutral: nothing here names an app; the config, the template and the base branch are arguments.
//
//   node scripts/triage-render.mjs prompt <config.json> <template.md> <base branch> [payload.json]
//   node scripts/triage-render.mjs tools <config.json>
//
// The payload is optional and read for one thing only (since v1.3.0): `guidance`, a note a person at the app wrote
// about what an earlier run missed. With a note, the template's `{{#guidance}}` ... `{{/guidance}}` section is kept
// and `{{guidance}}` in it is the note, cleaned, capped and fenced (guidanceOf, fenceGuidance). With no payload, no
// note or an empty one, that section is left out whole and the prompt is the one a run without a note always got.
//
// The config: { app, repo, docs, resultsPage, codeFolders, checks, prompt: { parts, routeExample, runOneTest, exampleChecks,
// exampleNotRun, exampleFiles } }. `prompt.parts` is a folder beside the config; `{{part:<name>}}` in the template is
// the text of `<parts>/<name>.md` without its closing line break. The other placeholders are listed in valuesOf.
// A placeholder nothing fills, or a part or value the template never uses, stops the run: a prompt with a hole in it
// or an app note that silently went nowhere must not reach Claude.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The tools every triage run may use, before and after the app's checks. */
export const TOOLS_BEFORE = ['Read', 'Glob', 'Grep', 'Edit', 'Write'];
export const TOOLS_AFTER = [
  'Bash(git diff *)',
  'Bash(git status *)',
  'Bash(git log *)',
  'Bash(ls *)',
  'Bash(cat *)',
  'Bash(mkdir -p .triage)',
];

const text = (v, name) => {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`The triage config needs "${name}".`);
  return v;
};
const texts = (v, name) => {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim()))
    throw new Error(`The triage config needs "${name}" as a list of text.`);
  return v;
};

/** A list as it reads inside the prompt's JSON example: `["a", "b"]`. */
export const jsonList = (items) => `[${items.map((x) => JSON.stringify(x)).join(', ')}]`;

/** The value placeholders of the template and what fills each. */
export function valuesOf(config, baseBranch) {
  const p = config?.prompt ?? {};
  return {
    app: text(config?.app, 'app'),
    base_branch: text(baseBranch, 'the base branch (an argument, not in the config)'),
    route_example: text(p.routeExample, 'prompt.routeExample'),
    run_one_test: text(p.runOneTest, 'prompt.runOneTest'),
    example_checks: jsonList(texts(p.exampleChecks, 'prompt.exampleChecks')),
    example_not_run: jsonList(texts(p.exampleNotRun, 'prompt.exampleNotRun')),
    example_files: jsonList(texts(p.exampleFiles, 'prompt.exampleFiles')),
  };
}

/** The most characters of a person's note that reach the prompt. The app caps it at the same number first. */
export const GUIDANCE_MAX = 2000;
/** The lines around a fenced note. Neither can come from the note: every line of the note begins with ">". */
export const GUIDANCE_START = '----- The note from a person starts here. Every line of it begins with ">". -----';
export const GUIDANCE_END = '----- The note from a person ends here. -----';
/** The unseen characters a note keeps: the zero-width non-joiner and joiner, and the emoji variation selector. */
const GUIDANCE_KEPT = [0x200c, 0x200d, 0xfe0f];

/**
 * The note a person wrote (`guidance`, a top-level string of the dispatch payload) as the prompt may carry it, or ''
 * when there is none: not a string, empty, or only white space. It is someone's free text, so it is cleaned before
 * it goes anywhere near the prompt: every kind of line break is one plain line break, every other control
 * character, every character that reorders text on screen and every half of a two-unit character is a space, the
 * characters Unicode lists as never shown are taken out (the joiners some scripts and emoji need are left), lines
 * lose their trailing spaces, three or more
 * line breaks are two, and at most GUIDANCE_MAX characters are kept. This is the copy in the prompt; the payload
 * file Claude reads holds the note as it was sent, capped by the workflow.
 */
export function guidanceOf(payload) {
  const raw =
    payload && typeof payload === 'object' && typeof payload.guidance === 'string' ? payload.guidance : '';
  const text = raw
    .replace(/\r\n?|[\u000b\u000c\u0085\u2028\u2029]/g, '\n')
    .replace(
      /[\u0000-\u0009\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
      ' ',
    )
    // Characters that are never shown (Unicode's own list: the tag block, variation selectors, soft hyphens,
    // zero-width spaces, direction marks, blank fillers) are taken out, not spaced, so a word or a path pasted
    // with one inside it stays whole. The two joiners and the emoji selector are kept: scripts and emoji need them.
    .replace(/\p{Default_Ignorable_Code_Point}|[\u{FFF9}-\u{FFFB}]/gu, (c) =>
      GUIDANCE_KEPT.includes(c.codePointAt(0)) ? c : '',
    )
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  // Counted in whole characters, so a character that takes two code units is never cut in half.
  return Array.from(text).slice(0, GUIDANCE_MAX).join('').trim();
}

/**
 * A cleaned note inside its fence: a start line, the note with "> " before every line (a bare ">" for an empty
 * one), an end line. Whatever the note holds (the end line itself, a heading, a code fence, a placeholder), it
 * stays on lines that begin with ">", so it cannot close its own section or start another.
 */
export function fenceGuidance(note) {
  return [
    GUIDANCE_START,
    ...note.split('\n').map((line) => (line ? `> ${line}` : '>')),
    GUIDANCE_END,
  ].join('\n');
}

/**
 * The template with every `{{name}}` and `{{part:name}}` filled. `parts` maps a part's name to its text. Filled text
 * is never read again for placeholders. `guidance` is a person's note as the payload carries it, or nothing: with
 * one, each `{{#guidance}}` ... `{{/guidance}}` section of the template stays and `{{guidance}}` is the fenced note;
 * without one, each such section is taken out whole, with its two marker lines.
 */
export function renderPrompt(template, config, baseBranch, parts, guidance) {
  const values = valuesOf(config, baseBranch);
  const note = guidanceOf({ guidance });
  const used = new Set();
  const body = template.replace(/\{\{#guidance\}\}\n([^]*?)\{\{\/guidance\}\}\n/g, (_, inner) =>
    note ? inner : '',
  );
  const fill = (fenced) =>
    body.replace(/\{\{([a-z_]+|part:[a-z0-9-]+)\}\}/g, (_, key) => {
      used.add(key);
      if (key.startsWith('part:')) {
        const name = key.slice(5);
        if (typeof parts[name] !== 'string')
          throw new Error(`The prompt asks for the part "${name}" and the app has none.`);
        return parts[name].replace(/\n+$/, '');
      }
      if (key === 'guidance' && note) return fenced;
      if (!(key in values))
        throw new Error(`The prompt has a placeholder nothing fills: {{${key}}}.`);
      return values[key];
    });
  // Holes are looked for with the note left out, so nothing a person wrote can be taken for one.
  const left = /\{\{[^}]*\}\}/.exec(fill(''));
  if (left && !Object.values(parts).some((t) => t.includes(left[0])))
    throw new Error(`The prompt has a placeholder nothing fills: ${left[0]}.`);
  const idle = [
    ...Object.keys(values).filter((k) => !used.has(k)),
    ...Object.keys(parts)
      .filter((k) => !used.has(`part:${k}`))
      .map((k) => `part:${k}`),
    ...(note && !used.has('guidance') ? ['guidance'] : []),
  ];
  if (idle.length) throw new Error(`The prompt never uses: ${idle.join(', ')}.`);
  return note ? fill(fenceGuidance(note)) : fill('');
}

/**
 * The value of --allowedTools: the fixed tools with one Bash rule per check the config allows, in its order. A check
 * is one command: a bracket, a comma or a line break in it could close its rule and open another, and one that
 * starts with `*` would allow any command, so each of those is refused.
 */
export function allowedTools(config) {
  const checks = texts(config?.checks, 'checks');
  if (!checks.length) throw new Error('The triage config needs at least one entry in "checks".');
  for (const c of checks)
    if (/[(),\r\n]/.test(c) || !/^[A-Za-z0-9._/-]/.test(c.trim()) || c !== c.trim())
      throw new Error(
        `The check "${c}" is not one plain command: no brackets, commas or line breaks, and it starts with the command's name.`,
      );
  return [...TOOLS_BEFORE, ...checks.map((c) => `Bash(${c})`), ...TOOLS_AFTER].join(',');
}

/** The config file read, with the parts of its `prompt.parts` folder (every .md file in it, by name). */
export function loadConfig(configPath) {
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const folder = resolve(dirname(configPath), text(config?.prompt?.parts, 'prompt.parts'));
  if (!existsSync(folder)) throw new Error(`The parts folder ${folder} is not there.`);
  const parts = {};
  for (const file of readdirSync(folder).sort())
    if (file.endsWith('.md')) parts[file.slice(0, -3)] = readFileSync(join(folder, file), 'utf8');
  return { config, parts };
}

/**
 * `guidance` of the payload file as it was written, or undefined: no path, no file, not JSON, or no such string. A
 * payload that cannot be read is not this script's to report (the workflow's payload step does), so the prompt is
 * then the one without a note.
 */
export function readGuidance(payloadPath) {
  if (!payloadPath || !existsSync(payloadPath)) return undefined;
  try {
    const payload = JSON.parse(readFileSync(payloadPath, 'utf8'));
    return payload && typeof payload.guidance === 'string' ? payload.guidance : undefined;
  } catch {
    return undefined;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [what, configPath, templatePath, baseBranch, payloadPath] = process.argv.slice(2);
  try {
    if (what === 'prompt' && configPath && templatePath) {
      const { config, parts } = loadConfig(configPath);
      process.stdout.write(
        renderPrompt(
          readFileSync(templatePath, 'utf8'),
          config,
          baseBranch,
          parts,
          readGuidance(payloadPath),
        ),
      );
    } else if (what === 'tools' && configPath) {
      process.stdout.write(`${allowedTools(loadConfig(configPath).config)}\n`);
    } else {
      throw new Error(
        'Use: triage-render.mjs prompt <config.json> <template.md> <base branch> [payload.json] | tools <config.json>',
      );
    }
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
}
