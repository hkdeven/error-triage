#!/usr/bin/env node
// What the triage workflow gives Claude Code, made from the app's triage config (20 November 2026, ADR 0023;
// docs/ERROR-TRIAGE.md "What is shared and what stays per app"): the prompt, which is the shared template with the
// app's values and parts filled in, and the list of tools Claude may use, which is the fixed list plus one Bash rule
// per check the config allows. App-neutral: nothing here names an app; the config, the template and the base branch
// are arguments.
//
//   node tools/scripts/triage-render.mjs prompt <config.json> <template.md> <base branch>
//   node tools/scripts/triage-render.mjs tools <config.json>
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

/**
 * The template with every `{{name}}` and `{{part:name}}` filled. `parts` maps a part's name to its text. Filled text
 * is never read again for placeholders.
 */
export function renderPrompt(template, config, baseBranch, parts) {
  const values = valuesOf(config, baseBranch);
  const used = new Set();
  const out = template.replace(/\{\{([a-z_]+|part:[a-z0-9-]+)\}\}/g, (_, key) => {
    used.add(key);
    if (key.startsWith('part:')) {
      const name = key.slice(5);
      if (typeof parts[name] !== 'string')
        throw new Error(`The prompt asks for the part "${name}" and the app has none.`);
      return parts[name].replace(/\n+$/, '');
    }
    if (!(key in values))
      throw new Error(`The prompt has a placeholder nothing fills: {{${key}}}.`);
    return values[key];
  });
  const left = /\{\{[^}]*\}\}/.exec(out);
  if (left && !Object.values(parts).some((t) => t.includes(left[0])))
    throw new Error(`The prompt has a placeholder nothing fills: ${left[0]}.`);
  const idle = [
    ...Object.keys(values).filter((k) => !used.has(k)),
    ...Object.keys(parts)
      .filter((k) => !used.has(`part:${k}`))
      .map((k) => `part:${k}`),
  ];
  if (idle.length) throw new Error(`The prompt never uses: ${idle.join(', ')}.`);
  return out;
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

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [what, configPath, templatePath, baseBranch] = process.argv.slice(2);
  try {
    if (what === 'prompt' && configPath && templatePath) {
      const { config, parts } = loadConfig(configPath);
      process.stdout.write(
        renderPrompt(readFileSync(templatePath, 'utf8'), config, baseBranch, parts),
      );
    } else if (what === 'tools' && configPath) {
      process.stdout.write(`${allowedTools(loadConfig(configPath).config)}\n`);
    } else {
      throw new Error(
        'Use: triage-render.mjs prompt <config.json> <template.md> <base branch> | tools <config.json>',
      );
    }
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
}
