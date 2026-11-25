# error-triage

Shared automatic error triage for A360 and, later, the Manufacturing Tool.

## What this is

An app writes every error a person is shown to an error log. Every quarter hour the app's own function groups
the new rows by what they have in common (a fingerprint) and sends each new group to GitHub. A workflow then runs
Claude Code on the app's code: it finds the cause, writes a failing test where it can, makes the smallest fix and
opens a pull request for review, or an issue with what it found when it cannot. When it can show that nothing
needs to change, it opens nothing and says why. The workflow tells the app's function the outcome, so the app can
show a link or the reason beside each error.

Nothing merges on its own. A pull request from the triage is reviewed and merged like any other change. The triage
never closes an issue or a pull request either.

This repository holds the half of that which is the same for every app, so that the apps stay in step. It names
no app. Everything that differs from one app to the next reaches it as a value the app passes in.

## What lives here and what stays in each app

Here, the same for every app:

| File | What it is |
|---|---|
| `src/logic.ts` | The pure logic of the app's function: the fingerprint, the grouping, what GitHub receives, which groups are sent and which are only counted, and the callback. It takes the app's values as a `TriageApp`. Each app runs a copy of this file, replaced by a pull request on every release |
| `.github/workflows/triage.yml` | The reusable workflow (`on: workflow_call`) that does the work for one error group |
| `prompt/PROMPT.template.md` | What Claude is told, as a template with named placeholders |
| `scripts/triage-render.mjs` | Fills the template from the app's config and prompt parts, adds a person's note from the payload when there is one, and builds the list of tools Claude may use |
| `scripts/triage-access.mjs` | Tells a run the provider refused (sign-in or model) from an ordinary one |
| `scripts/triage-outcome.mjs` | Decides between a pull request, an issue and nothing to do, writes the body and readies Claude's plain summary for the function |
| `scripts/release.mjs`, `targets.json`, `.github/workflows/release.yml` | The release: a pull request into each listed app |
| `fixtures/example-app/` | A made-up app (config, prompt parts, `TriageApp`, calling workflow) that the tests run on, and a pattern to copy |

In each app, and never here:

| What | Where A360 keeps it |
|---|---|
| The triage config, one small JSON file | `tools/triage/config.json` |
| The app's eight paragraphs of the prompt | `tools/triage/prompt/*.md` |
| The calling workflow: the trigger, the concurrency group, the permissions and the app's values | `.github/workflows/error-triage.yml` |
| The app's `TriageApp` | `supabase/functions/error-triage/app.ts` |
| The function's wiring: the tables, the GitHub call, the environment | `supabase/functions/error-triage/index.ts` |
| The generated copy of `logic.ts` | `supabase/functions/error-triage/logic.ts` |
| The tables, the schedule, the secrets, the page that shows the result, the app's triage document | The app's migrations, settings and docs |

## How an app adopts it

### 1. The calling workflow

Add `.github/workflows/error-triage.yml` to the app. This is the whole file for an app that installs with npm
(`fixtures/example-app/error-triage.yml` is one for an app that does not):

```yaml
name: Error triage
on:
  repository_dispatch:
    types: [error-triage]

concurrency:
  group: error-triage-${{ github.event.client_payload.fingerprint }}
  cancel-in-progress: false

permissions:
  contents: write
  pull-requests: write
  issues: write
  actions: read

jobs:
  triage:
    uses: Allied-Steel-Buildings/error-triage/.github/workflows/triage.yml@v1
    with:
      # Always the same ref as after the @ above.
      shared-ref: v1
      fingerprint: ${{ github.event.client_payload.fingerprint }}
      payload: ${{ toJson(github.event.client_payload) }}
      caller-workflow: error-triage.yml
      base-branch: uat
      config: tools/triage/config.json
      docs: docs/ERROR-TRIAGE.md
      # {0} is where the TRIAGE_RESULT_REF secret below goes.
      result-url: https://{0}.supabase.co/functions/v1/error-triage/result
      bot: my-app-error-triage
      node-version: '24'
      install-command: npm ci
    secrets:
      AWS_ACCESS_KEY_ID: ${{ secrets.AWS_ACCESS_KEY_ID }}
      AWS_SECRET_ACCESS_KEY: ${{ secrets.AWS_SECRET_ACCESS_KEY }}
      AWS_REGION: ${{ secrets.AWS_REGION }}
      AWS_SESSION_TOKEN: ${{ secrets.AWS_SESSION_TOKEN }}
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      TRIAGE_CALLBACK_SECRET: ${{ secrets.TRIAGE_CALLBACK_SECRET }}
      TRIAGE_GITHUB_TOKEN: ${{ secrets.TRIAGE_GITHUB_TOKEN }}
      TRIAGE_RESULT_REF: ${{ secrets.SUPABASE_PROJECT_REF_UAT }}
      TRIAGE_SHARED_TOKEN: ${{ secrets.TRIAGE_SHARED_TOKEN }}
```

The inputs:

| Input | Needed | What it is |
|---|---|---|
| `shared-ref` | yes | The ref of this repository the scripts and the template are taken from. Always the same as after the `@` in `uses`. GitHub does not tell a reusable workflow which ref it was called at, so the app says it twice; a release that changes the major changes both |
| `payload` | yes | The error group as JSON, as the function sent it |
| `fingerprint` | no, but an empty one stops the run | The eight hex characters naming the group |
| `caller-workflow` | yes | The file name of the calling workflow; its runs today are counted against the daily cap |
| `base-branch` | yes | The branch Claude works on and the pull request goes into |
| `config` | yes | The path of the app's triage config |
| `docs` | yes | The path of the app's triage document, named in messages. The same as `docs` in the config |
| `result-url` | yes | The address the outcome is posted to, with `{0}` where the `TRIAGE_RESULT_REF` secret goes |
| `bot` | yes | The name the pull request's commit is made under |
| `node-version` | yes | The Node version for the app's checks, the shared scripts and Claude Code |
| `install-command` | yes | What installs the app's dependencies, for example `npm ci` |
| `cache` | no, `npm` | The package manager whose downloads are cached: `npm`, `yarn` or `pnpm`. Pass `''` for an app with none of those |
| `daily-cap` | no, `5` | At most this many runs a day |
| `shared-repo` | no | This repository. Only a fork or a rename changes it |
| `model` | no, empty | The model Claude Code runs. Empty means `us.anthropic.claude-opus-5-5` on Bedrock and `claude-opus-5-5` with `ANTHROPIC_API_KEY`. With the AWS secrets set it must be a Bedrock id |

The secrets, all optional so that a missing one is reported by the step that needs it:

| Secret | What it is |
|---|---|
| `AWS_ACCESS_KEY_ID` | The access key of the AWS user Claude Code runs on Bedrock with (see "Claude Code on AWS Bedrock") |
| `AWS_SECRET_ACCESS_KEY` | The secret of that access key |
| `AWS_REGION` | The AWS region Bedrock is called in, for example `us-east-1`. A US region, because the default model is the US inference profile |
| `AWS_SESSION_TOKEN` | Only for temporary AWS keys: the session token that goes with them |
| `ANTHROPIC_API_KEY` | The Claude API key Claude Code runs with when the three AWS secrets are not set |
| `TRIAGE_CALLBACK_SECRET` | The shared secret the app's function checks on the outcome; the same value in the app's function settings |
| `TRIAGE_GITHUB_TOKEN` | A fine-grained token for the app's repository (Contents, Pull requests, Issues: read and write), so the pull request it opens runs CI. Without it the workflow's own token is used and the pull request opens but starts no checks |
| `TRIAGE_RESULT_REF` | The secret part of the result address |
| `TRIAGE_SHARED_TOKEN` | A fine-grained token that can read this repository (Contents: read-only). Needed while this repository is private, because the app's own workflow token cannot check out another private repository |

Two settings are needed once, because this repository is private:

1. In this repository: Settings, Actions, General, Access, "Accessible from repositories in the
   'Allied-Steel-Buildings' organization". Without it the app cannot call the workflow at all.
2. In the app: the `TRIAGE_SHARED_TOKEN` secret above.

#### Claude Code on AWS Bedrock

Which sign-in Claude Code runs with, in this order:

1. AWS Bedrock, when `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_REGION` are all set
   (`AWS_SESSION_TOKEN` too for temporary keys). Claude Code runs with `CLAUDE_CODE_USE_BEDROCK=1` and the model
   `us.anthropic.claude-opus-5-5`, the US cross-region inference profile of Claude Opus 5.5. Its background model
   is set to the same one, so the AWS user needs access to that one model only. `ANTHROPIC_API_KEY` is not given
   to Claude Code, even when it is set.
2. The Claude API, when the AWS secrets are not all set and `ANTHROPIC_API_KEY` is: the model `claude-opus-5-5`,
   as before v1.1.0.
3. Neither: nothing is run and nothing is opened. The run's error names the secrets to set, and the function is
   told the group is still `new` with the note "No AI sign-in is set for the triage (the docs path); sent again
   once it is." The function sends a `new` group again a day after its last send, so once a sign-in is set the
   group comes back by itself.

When a sign-in is set but the provider refuses it or the model (a bad key, no model access, a policy that falls
short, a model id it does not know), Claude Code stops without an outcome. Then too nothing is opened and the
function is told the group is still `new`, with the note "AWS Bedrock (or The Claude API) refused the triage's
sign-in or model access (the docs path); sent again once it is fixed." The run's error carries the provider's own
message. `scripts/triage-access.mjs` tells such a run from one where Claude ran and found nothing, which opens an
issue as before.

What Bedrock needs once, in the AWS account:

1. Bedrock model access for Anthropic's models: in the AWS console, Amazon Bedrock, Model access, request access
   to Claude Opus 5.5 (Anthropic) in the region you set as `AWS_REGION`.
2. An IAM user for the triage, with a policy that allows `bedrock:InvokeModel` and
   `bedrock:InvokeModelWithResponseStream` on:
   - the Opus 5.5 foundation model in every US region, because the `us.` profile sends each request to any of
     them: `arn:aws:bedrock:*::foundation-model/anthropic.claude-opus-5-5*`
   - the inference profile: `arn:aws:bedrock:*:<account id>:inference-profile/us.anthropic.claude-opus-5-5*`

   and `bedrock:GetInferenceProfile` and `bedrock:ListInferenceProfiles`, which Claude Code uses to read the
   profile. For example:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Action": [
           "bedrock:InvokeModel",
           "bedrock:InvokeModelWithResponseStream",
           "bedrock:GetInferenceProfile"
         ],
         "Resource": [
           "arn:aws:bedrock:*::foundation-model/anthropic.claude-opus-5-5*",
           "arn:aws:bedrock:*:<account id>:inference-profile/us.anthropic.claude-opus-5-5*"
         ]
       },
       {
         "Effect": "Allow",
         "Action": "bedrock:ListInferenceProfiles",
         "Resource": "*"
       }
     ]
   }
   ```

   The first call to an Anthropic model newly enabled in the account may also need the AWS Marketplace
   subscription actions (see https://code.claude.com/docs/en/amazon-bedrock). Either have an admin enable the
   model in the console first (step 1), or add this statement for the first call:

   ```json
   {
     "Effect": "Allow",
     "Action": ["aws-marketplace:ViewSubscriptions", "aws-marketplace:Subscribe"],
     "Resource": "*",
     "Condition": { "StringEquals": { "aws:CalledViaLast": "bedrock.amazonaws.com" } }
   }
   ```
3. An access key for that user. Put its id and secret, and the region, in the app's repository secrets
   `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_REGION`, and pass them in the calling workflow as above.

`--max-turns 120` stops a long run. `--max-budget-usd 20` stays too, but on any provider it is Claude Code's own
estimate at list price, not what AWS bills; set an AWS budget on the account for a real limit.

### 2. The config

One JSON file in the app, at the path the `config` input names:

```json
{
  "app": "Example App",
  "repo": "Example-Org/example-app",
  "docs": "docs/error-triage.md",
  "resultsPage": "the Errors tab at /admin/errors",
  "codeFolders": ["web", "api"],
  "checks": ["make typecheck", "make test *"],
  "prompt": {
    "parts": "prompt",
    "routeExample": "/jobs/:id",
    "runOneTest": "Run it by file: `make test FILE=<file>`. Never run the whole suite.",
    "exampleChecks": ["make typecheck: exit 0", "make test FILE=web/jobs/save.test.js: exit 0"],
    "exampleNotRun": ["api/tests/db: no database here, runs in CI"],
    "exampleFiles": ["web/jobs/save.js", "web/jobs/save.test.js"]
  }
}
```

- `app`: the app's name as Claude and people read it.
- `repo`: the app's repository, `owner/name`.
- `docs`: the path of the app's triage document; the first line of every pull request and issue names it.
- `resultsPage`: where a person sees the result, as the footer says it: "the Errors tab at /admin/errors shows
  this link beside every row of the group".
- `codeFolders`: the folders the app's code is in. The prompt part `about.md` should name each.
- `checks`: the commands Claude may run, one rule each, with `*` for "anything after this". Each is one plain
  command: no brackets, no commas, no line breaks, and it starts with the command's name. A change to this list
  is a change to what Claude is allowed to run, so review it as one.
- `prompt.parts`: the folder of the prompt parts, beside the config.
- `prompt.routeExample`, `prompt.runOneTest`, `prompt.exampleChecks`, `prompt.exampleNotRun`,
  `prompt.exampleFiles`: the app's own examples inside the prompt.

A missing value stops the run with a plain reason. Nothing falls back to another app's values.

### 3. The prompt parts

Eight short Markdown files in the `prompt.parts` folder. Each is dropped into the template where its name
appears, so most are a phrase or a short list, not a page. `fixtures/example-app/prompt/` has a small set and
`fixtures/example-app/PROMPT.expected.md` shows the whole prompt they make.

| File | What it says |
|---|---|
| `about.md` | What the app is and where its code is, as the end of a sentence |
| `payload-kinds.md` | The kinds of error the app reports and what each means |
| `payload-record.md` | What `record_module` and `record_id` are in this app |
| `payload-server-ref.md` | What `server_ref` is and where it is written |
| `code-path.md` | A list: where the page for a route is, where reads and writes live, where server errors come from |
| `tests.md` | How the app's tests are laid out and run |
| `rules.md` | A list: the app's own rules a fix must follow |
| `checks.md` | A list: the checks to run before finishing, matching `checks` in the config |

A part the template does not use, or a part the template asks for that is missing, stops the run: the function
is told "The triage run did not finish" with the run's link, and the group is sent again the next time the error
is seen, a day or more later. To see the
prompt an app's config and parts make before merging a change to them, run the renderer from a checkout of this
repository:

`node scripts/triage-render.mjs prompt /path/to/app/tools/triage/config.json prompt/PROMPT.template.md uat`

Add the path of a payload file as a fifth argument to see the prompt with a person's note in it (see "A note from a
person"); `fixtures/example-app/payload.guidance.json` is one, and `fixtures/example-app/PROMPT.guidance.expected.md`
is the prompt it makes.

### 4. The function

The app's function is its own: it reads its own tables and holds its own secrets. It needs three files.

`logic.ts`: the copy of `src/logic.ts` from here. Do not write it by hand and do not edit it. Add the app to
`targets.json` (see "How to release") and the next release opens the pull request that puts it there.

`app.ts`: the app's `TriageApp`.

```ts
import type { TriageApp } from './logic.ts';

export const TRIAGE_APP: TriageApp = {
  // owner/name: where the dispatch goes, and the only repository a callback's links may point at.
  repo: 'Example-Org/example-app',
  // The event_type of the repository_dispatch; the calling workflow listens for it.
  event: 'error-triage',
  // A path segment starting with one of these is an id, like a number or a UUID.
  idPrefixes: ['demo-'],
  // A build label ending with this was made on a developer's machine; its errors are never sent.
  localBuildSuffix: '(local)',
};
```

`index.ts`: the wiring. It builds a `TriageDeps` (the `TriageApp`, a `TriageStore` over the app's two tables, a
`dispatch` that posts to GitHub or `null` when there is no token, the callback secret, a constant-time compare, the
clock) and passes each request to `handle`. A360's is the one to read.

`repo` is in two places, the config and `app.ts`, because a deployed function cannot read the config. Keep a test
in the app that compares them (`src/logic.test.ts` here does it for the example app).

### 5. What the app must own

- Two tables: the error log, with a fingerprint and a triaged-at time on each row, and one triage row per
  fingerprint (`TriageErrorRow` and `TriageRow` in `logic.ts` are their shapes). Row level security on both.
- A schedule that posts `{ "action": "run" }` to the function every 15 minutes with the service key.
- The function's secrets: a GitHub token that may send a `repository_dispatch` to the app's repository, and
  `TRIAGE_CALLBACK_SECRET`.
- The repository secrets the calling workflow passes on (the table above).
- A page that shows each group's status and link, and a triage document at the `docs` path.

## What the function is told

When a run ends, the workflow posts one JSON body to the app's result address, with the callback secret in the
`x-triage-secret` header. A pull request with a plain summary:

```json
{
  "fingerprint": "e6d061c3",
  "status": "pr_open",
  "pr_url": "https://github.com/Example-Org/example-app/pull/412",
  "note": "The save runs first; the planner step is skipped when it is not set up.",
  "summary": "Saving a change to a job failed because the planning step was not set up. The save now goes through and the planning step is skipped until it is set up."
}
```

| Field | Always there | What it is |
|---|---|---|
| `fingerprint` | yes | The eight hex characters naming the group |
| `status` | yes | `pr_open`, `issue_open`, `ignored` when Claude showed that nothing needs to change (since v1.3.0), or `new` when the run did not happen (the daily cap, no AI sign-in, a refused sign-in, a run that did not finish) |
| `pr_url` | with `pr_open` only | The pull request |
| `issue_url` | with `issue_open`; with `ignored` only when an issue is open for the group | The issue. With `ignored` it is the issue an earlier run left open, which the workflow commented on and did not close |
| `note` | yes | One sentence for the people who look after the app: for a pull request or an issue made from the cause and the fix and at most 300 characters, for `ignored` Claude's reason in plain English and at most 300 characters, for `new` the reason the run did not happen |
| `summary` | no | Since v1.2.0. Claude's plain summary for a reader with no technical background: one or two sentences saying what went wrong and what was found or proposed. A string of 1 to 400 characters, on one line |

Nothing to do, since v1.3.0:

```json
{
  "fingerprint": "e6d061c3",
  "status": "ignored",
  "note": "The person was offline when they saved, and the page told them to try again.",
  "summary": "A save did not go through because the connection dropped. The page said so, and nothing needs to change."
}
```

The rules for nothing to do:

- Claude ends with `"outcome": "nothing_to_do"` and a `"reason"` in `.triage/outcome.json` only when the payload
  and the code show that no change is needed: a later build already fixed it, the person was offline, a one-off
  outside the app's control, or the app did what it is meant to do. The prompt sets a high bar and sends every
  doubt to an issue, as before.
- `scripts/triage-outcome.mjs` takes it only with a reason and with no change left in the tree. Without either it
  is an issue, as before, and the issue says which was missing.
- The workflow then opens no pull request and no issue. The body has `status: "ignored"`, the reason as `note`
  (one line, at most 300 characters) and `summary` on the same terms as the others. It never has a `pr_url`.
- When an earlier run left an issue open for the group, the workflow adds the reason to it as a comment and leaves
  it open. Nothing in the workflow closes an issue or a pull request. The body then also has `issue_url`, that
  issue's address, so the app keeps the link beside the error. With no issue open, or an address that is not an
  issue of the app's repository, the field is not in the body.
- `logic.ts` of every release takes this body: `readResult` has always taken `ignored` with a note, with or
  without an issue link. A link an earlier result stored stays on the row.

The rules for `summary`:

- The prompt asks Claude for it as `summary` in `.triage/outcome.json`, for every outcome: plain English, no
  jargon, no code identifiers, no file paths, no long dashes, no emoji.
- `scripts/triage-outcome.mjs` trims it, makes every run of white space one space and keeps at most 400
  characters, cut at the end of a word (a single very long word is cut at the limit).
- Only a `pr_open`, `issue_open` or (since v1.3.0) `ignored` result carries it, and only when Claude wrote one.
  Otherwise the field is not in the body at all: never an empty string, never `null`, never a stand-in. A function
  must treat it as optional.
- It is in Claude's words, so an app shows it as text, never as markup.
- Nothing else in the body changed with it. The `handle` and `readResult` of `logic.ts` read the fields they know
  and pass over any other, so a function on an earlier `logic.ts` takes a result with `summary` as it took one
  without. `logic.ts` does not store it: an app that wants it reads `summary` from the request body in its own
  wiring.

## A note from a person

Since v1.3.0 the dispatch payload (the `client_payload` of the `repository_dispatch`) may carry one more top-level
field, `guidance`: what a person at the app wrote about what an earlier run on the group missed.

```json
{
  "fingerprint": "e6d061c3",
  "count": 3,
  "kind": "server",
  "route": "/jobs/:id",
  "message": "Something went wrong on the server. Try again, or report the problem.",
  "first_seen": "2026-10-29T14:01:00Z",
  "last_seen": "2026-10-29T14:40:00Z",
  "sample": {},
  "guidance": "It only happens on sample jobs. Look at the planner step in the save, not at the form."
}
```

The rules for `guidance`:

- Optional, and a string. A payload without it, or with one that is empty, only white space or not a string,
  behaves exactly as before: the prompt is byte for byte the one a run without a note gets
  (`fixtures/example-app/PROMPT.expected.md`).
- The app trims it and caps it at 2,000 characters before sending. It is capped again here, in the payload file
  Claude reads and in the prompt.
- `logic.ts` does not send it. An app that offers it adds the field to the payload in its own wiring, when a
  person asks for a group to be looked at again. It is the ninth top-level key of the ten GitHub allows.
- The calling workflow needs no change: it already passes the whole payload.
- `scripts/triage-render.mjs` reads it from the payload file and puts it in a section of its own in the prompt.
  The note is a person's free text, so it is treated as untrusted: every kind of line break becomes a plain one,
  control characters become spaces, the characters Unicode lists as never shown are taken out (the joiners that
  some scripts and emoji need stay), and every line of it is written behind `>` between
  a start line and an end line. Nothing in a note can end its section, start another or be filled as a
  placeholder. That is the copy in the prompt. The payload file Claude also reads holds the note as it was sent,
  capped, as one JSON string; the prompt says the same rules hold for it there.
- The prompt tells Claude it is a hint from a person about where to look: weigh it, check it against the code and
  the payload, and answer it in `summary`.
- It never widens what the triage may do. The allowed tools come from the config alone, and the run still ends in
  a pull request, an issue or nothing to do in the app's repository. A note that asks for anything else (a merge,
  a push to a base branch, a secret) is not followed, and the explanation says it asked.
- No other step of the workflow reads it, and no script copies it into a pull request, an issue or the result.
  Claude answers it, so what the note said may be told again in Claude's own words in `summary` and in the
  explanation. The note itself is in the run's `.triage` artifact, inside the payload file, for 14 days.

## An ignored error that happens again

Since v1.3.0 of `logic.ts`, an ignored error that happens again goes back to `new` by itself, the same way a fixed
one does: the status is `new`, the note is "Came back after it was ignored." (a fixed one keeps "Came back after
the fix."), and it is sent to the triage again. It makes no difference who ignored it, a person or the triage's
"nothing to do". An ignored one keeps its issue link, because its issue was never closed; a fixed one drops it, as
before.

"Happens again" means an error logged after the row was closed, for an ignored row and a fixed row alike:

- The time a row was closed is its `updated_at`. The callback sets it when it writes a result, and an app that
  lets a person close a row must set it then too. The app's database must store the `updated_at` a run writes
  as it is: a trigger that sets it to the current time on every write moves the close time to each run, and
  errors logged between the close and that run then no longer reopen the row.
- Errors logged before that time and only grouped afterwards (the run is every quarter hour) are added to the
  count and to the last-seen time, and leave the row closed. While a row stays closed a run does not change its
  `updated_at`, so the time it was closed is not lost.
- One error logged after that time reopens it.
- An `updated_at` that is missing or cannot be read as a time counts as "happens again", which is what a fixed
  row always did. Times are compared to the millisecond.
- An ignored group with no new errors is left as it is. A run whose errors for the group all came from a
  developer's own machine reopens nothing and sends nothing. A row first written for such errors was closed by
  nobody, so its `updated_at` is the time of its first error, and any later error from the test site or production
  opens it.

So an error the triage keeps answering with "nothing to do" is looked at again each time it comes back, within the
daily cap and the five sends a run.

This rule is in `logic.ts`, so an app has it once it merges the release's pull request and deploys. Until then
its copy keeps an ignored error ignored, and everything else here works with that copy.

## Releases

- v1.3.0: three things.
  - A third verdict, "nothing to do": when Claude shows that nothing needs to change, the workflow opens nothing
    and tells the function `status: "ignored"` with the reason as `note` and the plain `summary` (see "What the
    function is told"). An issue an earlier run left open gets the reason as a comment and stays open, and its
    address goes with the result as `issue_url`.
  - A note from a person: the payload may carry `guidance`, which reaches the prompt as a fenced hint (see "A note
    from a person"). A caller that sends none gets the prompt it got before.
  - An ignored error that happens again goes back to `new` and is sent again, keeping its issue link. For an
    ignored row and a fixed row alike, "happens again" now means an error logged after the row was closed; errors
    logged before that and grouped later are counted and no longer reopen it (see "An ignored error that happens
    again"). An error from a developer's own machine no longer clears the issue link and the note of a fixed row.

  `src/logic.ts` changed for the third, so this release opens a pull request in every app in `targets.json` that
  replaces its copy; the app has that rule once it merges and deploys it. The first two need nothing from an app:
  an app on an earlier `logic.ts` and an earlier function takes an `ignored` result as it always could, and shows
  the reason and offers the note once its own function and page do.
- v1.2.0: each pull request or issue result may carry `summary`, Claude's plain summary of what went wrong and
  what was found or proposed, for a reader with no technical background (see "What the function is told"). The
  prompt asks for it, the outcome step tidies it and caps it at 400 characters, and the field is left out when
  there is none. `src/logic.ts` is unchanged, so the release opens no pull request in an app already on v1.1.0's
  copy. No app needs to change anything; an app shows the summary once its own function reads the new field.
- v1.1.0: Claude Code runs on AWS Bedrock when the app passes the AWS secrets, and on the Claude API with
  `ANTHROPIC_API_KEY` otherwise; a new optional `model` input. A run with no AI sign-in now opens nothing and
  leaves the group `new`, so it is sent again once a sign-in is set (before, it opened an issue and the group
  was never sent again). No app needs to change anything.
- v1.0.0: the first release.

## How to release

A release is a tag `vX.Y.Z` on `main`, and moving the major tag `v1` to it. Apps call the workflow at `@v1`, so
moving `v1` is what makes them run the new workflow, scripts and template.

1. Merge the change into `main` by pull request. `npm run check` must pass. Only a commit of `main` can be
   released; a tag anywhere else stops the release.
2. Choose the number. Patch or minor when an app needs to change nothing. A new major when an app must change
   something to keep working: an input or a secret renamed or removed, a new required input, a `TriageApp` or a
   config value added or changed.
3. Tag and push the version:
   `git checkout main && git pull && git tag v1.0.1 && git push origin v1.0.1`
4. Move the major tag to the same commit:
   `git tag -f v1 v1.0.1 && git push -f origin v1`
   For a new major, create the new tag instead (`git tag v2 v2.0.0 && git push origin v2`) and leave `v1` where
   it is, so apps that have not moved keep working.
5. Pushing the version starts `.github/workflows/release.yml`. For each app in `targets.json` it opens a pull
   request into the app's base branch that replaces the app's `logic.ts` with the released one and, when the
   major changed, moves `@vN` and `shared-ref` in the app's calling workflow. An app already in step gets no pull
   request. Nothing is ever pushed to an app's `uat` or `main`: pull requests only, reviewed and merged in the app.

Moving `v1` on its own starts nothing: only a full version does.

`targets.json` lists the apps. For each: `repo`, `base` (the branch the pull request goes into), `logic` (where
the app's copy of `logic.ts` is) and `caller` (its calling workflow). Today it lists A360 only. The Manufacturing
Tool is added once its owner agrees.

The release needs one secret in this repository, `RELEASE_TOKEN`: a fine-grained token for each app in
`targets.json` with Contents, Pull requests and Workflows, read and write (Workflows because a new major changes
the app's calling workflow file, and GitHub refuses that push without it). No secret is kept in the repository's
files.

A release never takes an app back: an app already calling a later major (`@v2` or `@v2.0.0`), or whose `logic.ts`
says it was generated from a later release, gets nothing from an older one. (An app that pins the workflow to a
bare commit and still holds a hand-written `logic.ts` gives the release nothing to read its version from; keep
callers on `@vN`.) Running the release again for the same tag rebuilds its branch in the app from the base
branch, so do not add commits to an `error-triage/<tag>` branch by hand.

To see what a release would do without touching anything:

`node scripts/release.mjs --tag v1.0.1 --dry-run --local Allied-Steel-Buildings/A360=/path/to/A360`

Two things reach an app at different times. The workflow, the scripts and the template change for every app the
moment `v1` moves. `logic.ts` changes in an app only when the app merges the release's pull request and deploys.
So a release must work with the `logic.ts` of the release before it; the payload's field names in particular are
a contract between the two.

## The rule every change here must keep

Inherited from A360 ADR 0023. GitHub runs a `repository_dispatch` with the workflow file of the app's default
branch (`main`) against a checkout of the base branch (`uat`). So for as long as a change is on `uat` and not yet
on `main`, the old calling workflow runs on the new files.

What that means here:

- Within a major, never remove or rename an input or a secret, never make an optional one required, and never
  make the workflow need something new from the app's config, parts or `TriageApp`. An app's `main` may call with
  yesterday's inputs against a `uat` that has today's config, and the other way round.
- A change that breaks that is a new major. The app's `main` keeps calling the old major, which still works on
  its own tag, until the pull request that moves it reaches `main`. The app's config and parts on `uat` must suit
  both majors for that time, so make config changes additive: add the new value first, remove the old one after
  `main` has moved.
- The same holds inside an app: its calling workflow on `main` and its config on `uat` are read together.

## Working here

- `npm ci`, then `npm run check`: the typecheck (TypeScript strict) and every test. CI runs it on each pull
  request, with actionlint over the workflows.
- The tests run on the made-up app in `fixtures/example-app`. A test fails when a shared file names an app.
- To change what Claude is told, change `prompt/PROMPT.template.md` and `fixtures/example-app/PROMPT.expected.md`
  in the same pull request, so the change is read as a prompt and not only as a template. The same prompt with a
  person's note in it is `fixtures/example-app/PROMPT.guidance.expected.md`; a change to the template outside its
  `{{#guidance}}` section changes both files, and a change inside it changes only that one.
- Do not reformat `src/logic.ts`: each app holds a copy, and a reformat is a pull request in every app.
- Never commit to `main`; work on a branch and open a pull request. Conventional Commit titles.
