/**
 * The pure parts of an app's error-triage function (logic.ts): the fingerprint, the grouping, the dispatch
 * payload, which groups a run sends, the run itself over an in-memory store, and the workflow's callback. The
 * logic is plain TypeScript and needs no Deno.
 *
 * logic.ts is app-neutral: every function that needs an app's values takes a TriageApp. The tests below run with
 * the made-up example app's (fixtures/example-app/app.ts), which is not any real app, bound once here; "another
 * app's values" at the end runs the same functions with a second set, so nothing passes by one app's accident.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { TRIAGE_APP } from '../fixtures/example-app/app';
import * as logic from './logic';
import {
  applyResult,
  checkCallbackSecret,
  dispatchPayload,
  handle,
  hashKey,
  normaliseMessage,
  planRun,
  runTriage,
  serverRefPrefix,
  shouldSend,
  TRIAGE_DISPATCH_CAP,
  TriageError,
  type DispatchPayload,
  type TriageApp,
  type TriageDeps,
  type TriageErrorRow,
  type TriageRow,
  type TriageStore,
} from './logic';

// The app-taking functions with the example app's values.
const routePattern = (page: string) => logic.routePattern(page, TRIAGE_APP);
const fingerprintOf = (r: Parameters<typeof logic.fingerprintOf>[0]) =>
  logic.fingerprintOf(r, TRIAGE_APP);
const isLocalRow = (r: Parameters<typeof logic.isLocalRow>[0]) => logic.isLocalRow(r, TRIAGE_APP);
const groupByFingerprint = (rows: TriageErrorRow[]) => logic.groupByFingerprint(rows, TRIAGE_APP);
const dispatchBody = (payload: DispatchPayload) => logic.dispatchBody(payload, TRIAGE_APP);
const isRepoUrl = (v: unknown) => logic.isRepoUrl(v, TRIAGE_APP);
const readResult = (body: Record<string, unknown>) => logic.readResult(body, TRIAGE_APP);

const NOW = new Date('2026-10-29T15:00:00Z');
const SERVER = 'Something went wrong on the server. Try again, or report the problem.';

let seq = 0;
const row = (over: Partial<TriageErrorRow> = {}): TriageErrorRow => ({
  id: `00000000-0000-0000-0000-0000000000${String(++seq).padStart(2, '0')}`,
  created_at: `2026-10-29T14:${String(seq).padStart(2, '0')}:00Z`,
  kind: 'server',
  message: SERVER,
  page: 'https://example-app.test/projects/403294',
  record_module: 'Jobs',
  record_id: '403294',
  http_status: 500,
  server_ref: 'ab12cd34',
  build: 'abc1234 (test)',
  details: {
    action: 'save',
    field: 'Stage',
    raw: 'save-job 500',
    browser: 'Chrome 130 on macOS',
    viewport: '1440x900',
    consoleErrors: ['one', 'two', 'three', 'four', 'five', 'six'],
    person: 'kreyes@example-app.test',
    department: 'Project Operations',
  },
  ...over,
});

describe('fingerprint', () => {
  it('reads the route with every id taken out, the query and the hash dropped', () => {
    expect(routePattern('https://example-app.test/projects/403294?tab=tasks#x')).toBe(
      '/projects/:id',
    );
    expect(routePattern('https://example-app.test/projects/demo-torres-pot')).toBe(
      '/projects/:id',
    );
    expect(
      routePattern('http://localhost:5177/rfis/11111111-1111-4111-8111-111111111111/edit'),
    ).toBe('/rfis/:id/edit');
    expect(routePattern('https://www.example-app.test/feedback/field-service-module')).toBe(
      '/feedback/field-service-module',
    );
    expect(routePattern('/settings/errors')).toBe('/settings/errors');
    expect(routePattern('https://example-app.test/')).toBe('/');
    expect(routePattern('')).toBe('/');
  });

  it('normalises the message: case, spaces, numbers and quoted values', () => {
    expect(normaliseMessage('  Load the  error log: timeout after 30 seconds on "Stage"  ')).toBe(
      'load the error log: timeout after # seconds on "x"',
    );
    expect(normaliseMessage("Row '403294' was not found").length).toBeLessThan(40);
    expect(normaliseMessage('x'.repeat(300))).toHaveLength(200);
  });

  it('keeps only a namespaced server reference prefix; the random eight hex add nothing', () => {
    expect(serverRefPrefix('ab12cd34')).toBe('');
    expect(serverRefPrefix('save-job:ab12cd34')).toBe('save-job');
    expect(serverRefPrefix('Books/ab12cd34')).toBe('books');
    expect(serverRefPrefix(null)).toBe('');
    expect(serverRefPrefix('')).toBe('');
  });

  it('is eight hex characters, the same for two rows that differ only in ids, references and quoted values', () => {
    const a = fingerprintOf(
      row({ page: 'https://example-app.test/projects/403294', server_ref: 'ab12cd34' }),
    );
    const b = fingerprintOf(
      row({
        page: 'https://example-app.test/projects/demo-torres-pot',
        server_ref: 'ef56ab78',
      }),
    );
    expect(a.fingerprint).toMatch(/^[0-9a-f]{8}$/);
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a).toMatchObject({
      kind: 'server',
      route: '/projects/:id',
      message: SERVER.toLowerCase(),
      serverRefPrefix: '',
    });
    expect(fingerprintOf(row({ kind: 'load' })).fingerprint).not.toBe(a.fingerprint);
    expect(
      fingerprintOf(row({ page: 'https://example-app.test/estimates/5318' })).fingerprint,
    ).not.toBe(a.fingerprint);
    expect(fingerprintOf(row({ message: 'The notes could not be loaded.' })).fingerprint).not.toBe(
      a.fingerprint,
    );
    expect(hashKey('x')).toBe(hashKey('x'));
    expect(hashKey('x')).not.toBe(hashKey('y'));
  });

  it('knows an error seen on a developer machine', () => {
    expect(isLocalRow(row({ page: 'http://localhost:5177/projects/1' }))).toBe(true);
    expect(isLocalRow(row({ page: 'http://127.0.0.1:5177/' }))).toBe(true);
    expect(isLocalRow(row({ build: 'dev (local)' }))).toBe(true);
    expect(isLocalRow(row())).toBe(false);
  });
});

describe('grouping and the payload', () => {
  it('groups a run by fingerprint, oldest first, the newest row as the sample', () => {
    const a1 = row({ created_at: '2026-10-29T14:01:00Z' });
    const b = row({
      created_at: '2026-10-29T14:02:00Z',
      kind: 'load',
      message: 'The notes could not be loaded.',
      page: 'https://example-app.test/feedback/x',
    });
    const a2 = row({
      created_at: '2026-10-29T14:03:00Z',
      page: 'https://example-app.test/projects/demo-torres-pot',
      record_id: 'demo-torres-pot',
    });
    const groups = groupByFingerprint([a2, b, a1]);
    expect(groups.map((g) => g.rows.length)).toEqual([2, 1]);
    expect(groups[0]).toMatchObject({
      firstSeen: a1.created_at,
      lastSeen: a2.created_at,
      sample: a2,
      local: false,
    });
    expect(groups[1].rows).toEqual([b]);
  });

  it('a group is local only when every row is', () => {
    const local = row({ page: 'http://localhost:5177/projects/1', build: 'dev (local)' });
    const live = row();
    expect(groupByFingerprint([local])[0].local).toBe(true);
    expect(groupByFingerprint([local, live])[0].local).toBe(false);
  });

  it('the dispatch carries the diagnostics of the sample, the last five console errors, and never the person', () => {
    const r = row();
    const [group] = groupByFingerprint([r]);
    const payload = dispatchPayload(group, 7);
    expect(Object.keys(payload)).toHaveLength(8);
    expect(payload).toEqual({
      fingerprint: group.fingerprint,
      count: 7,
      kind: 'server',
      route: '/projects/:id',
      message: SERVER,
      first_seen: r.created_at,
      last_seen: r.created_at,
      sample: {
        error_id: r.id,
        seen_at: r.created_at,
        page: r.page,
        record_module: 'Jobs',
        record_id: '403294',
        action: 'save',
        field: 'Stage',
        http_status: 500,
        server_ref: 'ab12cd34',
        build: 'abc1234 (test)',
        raw: 'save-job 500',
        browser: 'Chrome 130 on macOS',
        viewport: '1440x900',
        console_errors: ['two', 'three', 'four', 'five', 'six'],
      },
    });
    expect(JSON.stringify(payload)).not.toContain('kreyes@');
    expect(JSON.stringify(payload)).not.toContain('Project Operations');
    expect(dispatchBody(payload)).toEqual({ event_type: 'example-triage', client_payload: payload });
  });

  it('a row with no details still makes a payload', () => {
    const [group] = groupByFingerprint([row({ details: null })]);
    expect(dispatchPayload(group).sample).toMatchObject({
      action: null,
      field: null,
      raw: null,
      console_errors: [],
    });
  });
});

const existingRow = (over: Partial<TriageRow> = {}): TriageRow => ({
  fingerprint: 'deadbeef',
  kind: 'server',
  route: '/projects/:id',
  message: SERVER.toLowerCase(),
  server_ref_prefix: '',
  first_seen: '2026-10-28T10:00:00Z',
  last_seen: '2026-10-28T10:00:00Z',
  count: 3,
  status: 'dispatched',
  pr_url: null,
  issue_url: null,
  note: null,
  sample_error_id: null,
  dispatched_at: '2026-10-28T10:00:00Z',
  updated_at: '2026-10-28T10:00:00Z',
  ...over,
});

describe('the plan', () => {
  const [group] = groupByFingerprint([row()]);

  it('sends a fingerprint never seen, one marked fixed that came back, and a new one whose send is a day old', () => {
    expect(shouldSend(undefined, group, NOW)).toBe(true);
    expect(shouldSend(existingRow({ status: 'fixed' }), group, NOW)).toBe(true);
    expect(shouldSend(existingRow({ status: 'new', dispatched_at: null }), group, NOW)).toBe(true);
    expect(
      shouldSend(existingRow({ status: 'new', dispatched_at: '2026-10-28T14:00:00Z' }), group, NOW),
    ).toBe(true);
    expect(
      shouldSend(existingRow({ status: 'new', dispatched_at: '2026-10-29T10:00:00Z' }), group, NOW),
    ).toBe(false);
  });

  it('only counts what GitHub already has and what came from a developer machine', () => {
    for (const status of ['dispatched', 'pr_open', 'issue_open'] as const)
      expect(shouldSend(existingRow({ status }), group, NOW)).toBe(false);
    const [local] = groupByFingerprint([row({ page: 'http://localhost:5177/projects/1' })]);
    expect(shouldSend(undefined, local, NOW)).toBe(false);
    // A developer machine is never sent, whatever the row says: ignored and fixed included.
    for (const status of ['ignored', 'fixed'] as const)
      expect(shouldSend(existingRow({ status }), local, NOW)).toBe(false);
  });

  it('an ignored one that happens again goes back to new with a note and is sent, like a fixed one', () => {
    // Whoever ignored it: a person, or the check saying nothing needs to change (its note is the reason).
    for (const note of [null, 'The person was offline when they saved.']) {
      const ignored = existingRow({
        fingerprint: group.fingerprint,
        status: 'ignored',
        pr_url: 'https://github.com/Example-Org/example-app/pull/1',
        issue_url: 'https://github.com/Example-Org/example-app/issues/2',
        note,
      });
      expect(shouldSend(ignored, group, NOW)).toBe(true);
      const [again] = planRun([group], new Map([[group.fingerprint, ignored]]), NOW);
      expect(again.send).toBe(true);
      // Its issue was never closed, so the link stays; only a fixed one drops it.
      expect(again.row).toMatchObject({
        status: 'new',
        pr_url: ignored.pr_url,
        issue_url: ignored.issue_url,
        note: 'Came back after it was ignored.',
        count: 4,
        first_seen: ignored.first_seen,
        updated_at: NOW.toISOString(),
      });
    }
    // Past the cap it still goes back to new with the note, and waits for a later run like any new one.
    const many = groupByFingerprint(
      Array.from({ length: TRIAGE_DISPATCH_CAP + 1 }, (_, i) =>
        row({ message: `Trouble ${String.fromCharCode(65 + i)} happened.` }),
      ),
    );
    const last = many[many.length - 1];
    const plan = planRun(many, new Map([[last.fingerprint, existingRow({ fingerprint: last.fingerprint, status: 'ignored' })]]), NOW);
    expect(plan[plan.length - 1]).toMatchObject({ send: false, row: { status: 'new', note: 'Came back after it was ignored.' } });
  });

  describe('a closed row comes back only on an error logged after it was closed', () => {
    // Three errors of one group, logged at 14:01, 14:02 and 14:03 on Oct 29.
    const at = (minute: string) => `2026-10-29T14:${minute}:00Z`;
    const errors = ['01', '02', '03'].map((m) => row({ created_at: at(m) }));
    const [g] = groupByFingerprint(errors);
    const links = {
      pr_url: 'https://github.com/Example-Org/example-app/pull/1',
      issue_url: 'https://github.com/Example-Org/example-app/issues/2',
    };
    const closedRow = (status: 'fixed' | 'ignored', updated_at: string) =>
      existingRow({ fingerprint: g.fingerprint, status, ...links, note: 'Closed by a person.', updated_at });

    it('errors logged before the close, and only grouped now, are counted and leave an ignored row ignored and a fixed row fixed', () => {
      for (const status of ['fixed', 'ignored'] as const) {
        // Closed after the last of them, and closed at the very second of the last of them.
        for (const closedAt of [at('05'), at('03')]) {
          const before = closedRow(status, closedAt);
          expect(shouldSend(before, g, NOW)).toBe(false);
          const [item] = planRun([g], new Map([[g.fingerprint, before]]), NOW);
          expect(item.send).toBe(false);
          expect(item.row).toMatchObject({
            status,
            ...links,
            note: 'Closed by a person.',
            count: 6,
            last_seen: at('03'),
            sample_error_id: errors[2].id,
            // The time it was closed is kept, so a later run still knows what is newer than the close.
            updated_at: closedAt,
          });
        }
      }
    });

    it('one error logged after the close reopens each: a fixed one drops its issue link, an ignored one keeps it', () => {
      for (const [status, note, issue] of [
        ['fixed', 'Came back after the fix.', null],
        ['ignored', 'Came back after it was ignored.', links.issue_url],
      ] as const) {
        // Closed between the second error and the third.
        const before = closedRow(status, '2026-10-29T14:02:30Z');
        expect(shouldSend(before, g, NOW)).toBe(true);
        const [item] = planRun([g], new Map([[g.fingerprint, before]]), NOW);
        expect(item.send).toBe(true);
        expect(item.row).toMatchObject({ status: 'new', pr_url: links.pr_url, issue_url: issue, note, count: 6, updated_at: NOW.toISOString() });
      }
    });

    it('reads the two times as times, whatever way each is written', () => {
      // The database writes an offset, the log a Z: the same moment is not "after".
      expect(logic.cameBack({ updated_at: '2026-10-29T16:03:00+02:00' }, g)).toBe(false);
      expect(logic.cameBack({ updated_at: '2026-10-29T14:03:00.000Z' }, g)).toBe(false);
      expect(logic.cameBack({ updated_at: '2026-10-29T16:02:59.999+02:00' }, g)).toBe(true);
      // As a database writes them, with an offset and six decimals: compared to the millisecond.
      expect(logic.cameBack({ updated_at: '2026-10-29T14:03:00.120000+00:00' }, { lastSeen: '2026-10-29T14:03:00.121000+00:00' })).toBe(true);
      expect(logic.cameBack({ updated_at: '2026-10-29T14:03:00.121000+00:00' }, { lastSeen: '2026-10-29T14:03:00.120999+00:00' })).toBe(false);
      expect(logic.cameBack({ updated_at: '2026-10-29T14:03:00.120100+00:00' }, { lastSeen: '2026-10-29T14:03:00.120900+00:00' })).toBe(false);
    });

    it('a row first written for a developer machine is opened by an error from the site that a later run reads', async () => {
      // A long log read in two runs: the developer's error at 14:01 first, the site's error at 14:02 in the next.
      const local = row({ page: 'http://localhost:5177/projects/1', created_at: at('01') });
      const first = memoryStore([local]);
      await runTriage(depsOf(first.store, { now: () => new Date(at('15')) }));
      // Nobody closed it, so its time is its first error's, not the run's.
      expect(first.triage[0]).toMatchObject({ status: 'ignored', updated_at: at('01') });
      const live = row({ created_at: at('02') });
      const second = memoryStore([live], first.triage);
      expect((await runTriage(depsOf(second.store, { now: () => new Date(at('30')) }))).sent).toEqual([first.triage[0].fingerprint]);
      expect(first.triage[0]).toMatchObject({ status: 'dispatched', count: 2 });
    });

    it('a row that stays closed with a time that cannot be read is written with a real time, never the bad one', () => {
      const [local] = groupByFingerprint([row({ page: 'http://localhost:5177/projects/1', created_at: at('09') })]);
      for (const bad of ['', 'not a time', null] as unknown as string[]) {
        const before = { ...closedRow('ignored', bad), fingerprint: local.fingerprint };
        const [item] = planRun([local], new Map([[local.fingerprint, before]]), NOW);
        expect(item.row).toMatchObject({ status: 'ignored', updated_at: NOW.toISOString() });
      }
    });

    it('a close time that is missing or cannot be read falls back to what a closed row did before: it comes back', () => {
      for (const status of ['fixed', 'ignored'] as const)
        for (const bad of ['', 'not a time', null, undefined] as unknown as string[]) {
          const before = closedRow(status, bad);
          expect(shouldSend(before, g, NOW)).toBe(true);
          const [item] = planRun([g], new Map([[g.fingerprint, before]]), NOW);
          expect(item.row).toMatchObject({ status: 'new', updated_at: NOW.toISOString() });
        }
      // The same when the error's own time cannot be read.
      expect(logic.cameBack({ updated_at: at('05') }, { lastSeen: 'not a time' })).toBe(true);
    });

    it('a row that stayed closed through older errors still reopens on the next newer one', async () => {
      const before = closedRow('ignored', at('05'));
      const { store, triage } = memoryStore(errors, [before]);
      const deps = depsOf(store, { now: () => new Date(at('15')) });
      expect(await runTriage(deps)).toMatchObject({ read: 3, sent: [], counted: [g.fingerprint] });
      expect(triage[0]).toMatchObject({ status: 'ignored', count: 6, updated_at: at('05') });
      // An error at 14:10 was logged after the close at 14:05, though before the run at 14:15 that counted the others.
      const later = row({ created_at: at('10') });
      const next = memoryStore([later], triage);
      const nextDeps = depsOf(next.store, { now: () => new Date(at('30')) });
      expect((await runTriage(nextDeps)).sent).toEqual([g.fingerprint]);
      expect(triage[0]).toMatchObject({ status: 'dispatched', count: 7, issue_url: links.issue_url });
    });

    it('a group seen only on a developer machine reopens nothing, on a fixed row as on an ignored one', () => {
      const [local] = groupByFingerprint([row({ page: 'http://localhost:5177/projects/1', created_at: at('09') })]);
      for (const status of ['fixed', 'ignored'] as const) {
        const before = { ...closedRow(status, at('05')), fingerprint: local.fingerprint };
        const [item] = planRun([local], new Map([[local.fingerprint, before]]), NOW);
        expect(item.send).toBe(false);
        expect(item.row).toMatchObject({ status, ...links, note: 'Closed by a person.', updated_at: at('05') });
      }
    });
  });

  it('an ignored one from a developer machine stays ignored: its links and its note are kept and it is not sent', () => {
    const [local] = groupByFingerprint([row({ page: 'http://localhost:5177/projects/1' })]);
    const ignored = existingRow({
      fingerprint: local.fingerprint,
      status: 'ignored',
      issue_url: 'https://github.com/Example-Org/example-app/issues/2',
      note: 'Left as it is.',
    });
    const [item] = planRun([local], new Map([[local.fingerprint, ignored]]), NOW);
    expect(item.send).toBe(false);
    expect(item.row).toMatchObject({ status: 'ignored', issue_url: ignored.issue_url, note: 'Left as it is.', count: 4 });
  });

  it('adds to the count and keeps the links; a fixed one starts again with a note; at most the cap is sent per run', () => {
    const before = existingRow({
      fingerprint: group.fingerprint,
      status: 'pr_open',
      pr_url: 'https://github.com/Example-Org/example-app/pull/1',
    });
    const [item] = planRun([group], new Map([[group.fingerprint, before]]), NOW);
    expect(item.send).toBe(false);
    expect(item.row).toMatchObject({
      count: 4,
      status: 'pr_open',
      pr_url: before.pr_url,
      first_seen: before.first_seen,
      last_seen: group.lastSeen,
      sample_error_id: group.sample.id,
      updated_at: NOW.toISOString(),
    });

    const fixed = existingRow({
      fingerprint: group.fingerprint,
      status: 'fixed',
      pr_url: before.pr_url,
      issue_url: 'https://github.com/Example-Org/example-app/issues/2',
    });
    const [again] = planRun([group], new Map([[group.fingerprint, fixed]]), NOW);
    expect(again.send).toBe(true);
    expect(again.row).toMatchObject({
      status: 'new',
      pr_url: before.pr_url,
      issue_url: null,
      note: 'Came back after the fix.',
    });

    const many = groupByFingerprint(
      Array.from({ length: TRIAGE_DISPATCH_CAP + 2 }, (_, i) =>
        row({ message: `Problem ${String.fromCharCode(65 + i)} happened.` }),
      ),
    );
    const plan = planRun(many, new Map(), NOW);
    expect(plan.filter((p) => p.send)).toHaveLength(TRIAGE_DISPATCH_CAP);
    expect(plan.slice(TRIAGE_DISPATCH_CAP).every((p) => !p.send && p.row.status === 'new')).toBe(
      true,
    );

    const [local] = groupByFingerprint([row({ page: 'http://localhost:5177/projects/1' })]);
    expect(planRun([local], new Map(), NOW)[0].row.status).toBe('ignored');
  });
});

/** An in-memory twin of the two tables. */
function memoryStore(errors: TriageErrorRow[], triage: TriageRow[] = []) {
  const stamped = new Map<string, { fingerprint: string; at: string }>();
  const store: TriageStore = {
    async untriaged(limit) {
      return errors.filter((e) => !stamped.has(e.id)).slice(0, limit);
    },
    async existing(fps) {
      return triage.filter((t) => fps.includes(t.fingerprint));
    },
    async upsert(r) {
      const at = triage.findIndex((t) => t.fingerprint === r.fingerprint);
      if (at >= 0) triage[at] = { ...r };
      else triage.push({ ...r });
    },
    async stamp(ids, fingerprint, at) {
      for (const id of ids) stamped.set(id, { fingerprint, at });
    },
    async setResult(fp, patch) {
      const t = triage.find((x) => x.fingerprint === fp);
      if (!t) return false;
      Object.assign(t, patch);
      return true;
    },
  };
  return { store, triage, stamped };
}

const depsOf = (store: TriageStore, over: Partial<TriageDeps> = {}): TriageDeps => ({
  app: TRIAGE_APP,
  store,
  dispatch: vi.fn(async () => {}),
  callbackSecret: 'shared-secret',
  sameSecret: (a, b) => a === b,
  now: () => NOW,
  ...over,
});

describe('the run', () => {
  it('groups, sends each new fingerprint once with its payload, stamps every row and keeps one triage row per group', async () => {
    const a1 = row();
    const a2 = row({ page: 'https://example-app.test/projects/demo-torres-pot' });
    const b = row({ kind: 'load', message: 'The notes could not be loaded.' });
    const { store, triage, stamped } = memoryStore([a1, a2, b]);
    const deps = depsOf(store);
    const out = await runTriage(deps);
    expect(out).toMatchObject({
      read: 3,
      groups: 2,
      counted: [],
      local: [],
      failed: [],
      skipped: null,
    });
    expect(out.sent).toHaveLength(2);
    expect(deps.dispatch).toHaveBeenCalledTimes(2);
    const first = (deps.dispatch as ReturnType<typeof vi.fn>).mock.calls[0][0] as ReturnType<
      typeof dispatchBody
    >;
    expect(first.event_type).toBe('example-triage');
    expect(first.client_payload).toMatchObject({
      count: 2,
      route: '/projects/:id',
      sample: { error_id: a2.id },
    });
    expect(triage).toHaveLength(2);
    expect(triage[0]).toMatchObject({
      status: 'dispatched',
      count: 2,
      dispatched_at: NOW.toISOString(),
      sample_error_id: a2.id,
    });
    expect(stamped.get(a1.id)).toEqual({
      fingerprint: triage[0].fingerprint,
      at: NOW.toISOString(),
    });
    expect(stamped.get(b.id)?.fingerprint).toBe(triage[1].fingerprint);
    // the next run reads nothing new
    expect(await runTriage(deps)).toMatchObject({ read: 0, groups: 0, sent: [] });
    expect(deps.dispatch).toHaveBeenCalledTimes(2);
  });

  it('without a GitHub token the groups are kept as new, nothing leaves, and the answer says why', async () => {
    const { store, triage } = memoryStore([row()]);
    const out = await runTriage(depsOf(store, { dispatch: null }));
    expect(out).toMatchObject({ read: 1, groups: 1, sent: [], skipped: 'not_configured' });
    expect(out.counted).toHaveLength(1);
    expect(triage[0]).toMatchObject({ status: 'new', dispatched_at: null });
  });

  it('a refusal from GitHub leaves the row new with the reason and a time, so the next run waits a day', async () => {
    const { store, triage } = memoryStore([row()]);
    const log = vi.fn();
    const deps = depsOf(store, {
      dispatch: vi.fn(async () => {
        throw new Error('GitHub answered 401: Bad credentials');
      }),
      log,
    });
    const out = await runTriage(deps);
    expect(out.failed).toEqual([
      { fingerprint: triage[0].fingerprint, error: 'GitHub answered 401: Bad credentials' },
    ]);
    expect(triage[0]).toMatchObject({
      status: 'new',
      dispatched_at: NOW.toISOString(),
      note: 'The send to GitHub failed: GitHub answered 401: Bad credentials',
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining(triage[0].fingerprint));
    // an hour later the same shape is counted, not sent again
    const { store: later } = { store: memoryStore([row()], triage).store };
    const out2 = await runTriage(
      depsOf(later, { now: () => new Date(NOW.getTime() + 60 * 60 * 1000) }),
    );
    expect(out2.sent).toEqual([]);
    expect(out2.counted).toEqual([triage[0].fingerprint]);
    expect(triage[0].count).toBe(2);
  });

  it('an error on a developer machine is counted as ignored and never sent', async () => {
    const { store, triage } = memoryStore([
      row({ page: 'http://localhost:5177/projects/1', build: 'dev (local)' }),
    ]);
    const deps = depsOf(store);
    const out = await runTriage(deps);
    expect(out.local).toHaveLength(1);
    expect(deps.dispatch).not.toHaveBeenCalled();
    expect(triage[0].status).toBe('ignored');
  });

  it('an ignored group with no new errors is untouched; with a new error it is sent again and reads dispatched', async () => {
    const ignored = existingRow({ status: 'ignored', note: 'The person was offline when they saved.' });
    const quiet = memoryStore([], [{ ...ignored }]);
    const quietDeps = depsOf(quiet.store);
    expect(await runTriage(quietDeps)).toMatchObject({ read: 0, groups: 0, sent: [] });
    expect(quiet.triage).toEqual([ignored]);
    expect(quietDeps.dispatch).not.toHaveBeenCalled();

    const error = row();
    const fingerprint = fingerprintOf(error).fingerprint;
    const back = memoryStore([error], [{ ...ignored, fingerprint }]);
    const backDeps = depsOf(back.store);
    expect((await runTriage(backDeps)).sent).toEqual([fingerprint]);
    expect(backDeps.dispatch).toHaveBeenCalledTimes(1);
    expect(back.triage[0]).toMatchObject({ status: 'dispatched', count: 4, dispatched_at: NOW.toISOString() });

    // With no GitHub token it is not sent, and the row says why it is new again.
    const held = memoryStore([row()], [{ ...ignored, fingerprint }]);
    await runTriage(depsOf(held.store, { dispatch: null }));
    expect(held.triage[0]).toMatchObject({ status: 'new', note: 'Came back after it was ignored.' });
  });
});

describe('the callback', () => {
  const PR = 'https://github.com/Example-Org/example-app/pull/412';
  const ISSUE = 'https://github.com/Example-Org/example-app/issues/413';

  it('takes a pull request, an issue or a run of this repository and nothing else', () => {
    expect(isRepoUrl(PR)).toBe(true);
    expect(isRepoUrl(ISSUE)).toBe(true);
    expect(isRepoUrl('https://github.com/Example-Org/example-app/actions/runs/99')).toBe(true);
    expect(isRepoUrl('https://github.com/someone-else/example-app/pull/1')).toBe(false);
    expect(isRepoUrl('https://evil.example/github.com/Example-Org/example-app/pull/1')).toBe(
      false,
    );
    expect(isRepoUrl(PR + '?x=1')).toBe(false);
  });

  it('reads the body and refuses what is off', () => {
    expect(
      readResult({
        fingerprint: 'deadbeef',
        status: 'pr_open',
        pr_url: PR,
        note: 'Smallest fix: the null check.',
      }),
    ).toEqual({
      fingerprint: 'deadbeef',
      status: 'pr_open',
      prUrl: PR,
      issueUrl: null,
      note: 'Smallest fix: the null check.',
    });
    expect(
      readResult({ fingerprint: 'deadbeef', status: 'issue_open', issue_url: ISSUE }),
    ).toMatchObject({ status: 'issue_open', issueUrl: ISSUE, prUrl: null, note: null });
    expect(readResult({ fingerprint: 'deadbeef', status: 'fixed' })).toMatchObject({
      status: 'fixed',
    });
    expect(() => readResult({ fingerprint: 'nope', status: 'fixed' })).toThrow(TriageError);
    expect(() => readResult({ fingerprint: 'deadbeef', status: 'merged' })).toThrow(
      /status must be one of/,
    );
    expect(() => readResult({ fingerprint: 'deadbeef', status: 'pr_open' })).toThrow(
      /pr_open needs pr_url/,
    );
    expect(() => readResult({ fingerprint: 'deadbeef', status: 'issue_open' })).toThrow(
      /issue_open needs issue_url/,
    );
    expect(() =>
      readResult({
        fingerprint: 'deadbeef',
        status: 'pr_open',
        pr_url: 'https://github.com/x/y/pull/1',
      }),
    ).toThrow(/pr_url must be a pull request of Example-Org\/example-app/);
    expect(() =>
      readResult({ fingerprint: 'deadbeef', status: 'fixed', note: 'x'.repeat(501) }),
    ).toThrow(/note/);
  });

  it('takes a result that carries the plain summary (workflow v1.2.0 on) exactly as one without it', async () => {
    // The workflow may be ahead of an app's copy of this file: the extra top-level field must change nothing.
    const without = { fingerprint: 'deadbeef', status: 'pr_open', pr_url: PR, note: 'The null check.' };
    const withIt = { ...without, summary: 'Saving a job failed. A fix is proposed.' };
    expect(readResult(withIt)).toEqual(readResult(without));
    const { store, triage } = memoryStore([], [existingRow()]);
    const result = await handle(
      { method: 'POST', path: 'result', body: withIt, isService: false, secretHeader: 'shared-secret' },
      depsOf(store),
    );
    expect(result).toEqual({ status: 200, body: { ok: true, fingerprint: 'deadbeef', status: 'pr_open' } });
    expect(triage[0]).toMatchObject({ status: 'pr_open', pr_url: PR, note: 'The null check.' });
    expect(triage[0]).not.toHaveProperty('summary');
  });

  it('takes "nothing to do" (workflow v1.3.0 on): ignored with a note and no links, with or without the summary', async () => {
    const body = { fingerprint: 'deadbeef', status: 'ignored', note: 'The person was offline when they saved.' };
    const read = { fingerprint: 'deadbeef', status: 'ignored', prUrl: null, issueUrl: null, note: body.note };
    expect(readResult(body)).toEqual(read);
    expect(readResult({ ...body, summary: 'The save failed because the connection dropped. Nothing needs to change.' })).toEqual(read);
    // The row takes the status and the reason; a link an earlier run left stays where it was.
    const { store, triage } = memoryStore([], [existingRow({ status: 'issue_open', issue_url: ISSUE, note: 'Needs a person.' })]);
    const result = await handle(
      { method: 'POST', path: 'result', body: { ...body, summary: 'Nothing needs to change.' }, isService: false, secretHeader: 'shared-secret' },
      depsOf(store),
    );
    expect(result).toEqual({ status: 200, body: { ok: true, fingerprint: 'deadbeef', status: 'ignored' } });
    expect(triage[0]).toMatchObject({ status: 'ignored', note: body.note, issue_url: ISSUE, pr_url: null });
    expect(triage[0]).not.toHaveProperty('summary');
    // With the open issue the workflow commented on: the link is taken and written, as for issue_open.
    expect(readResult({ ...body, issue_url: ISSUE })).toEqual({ ...read, issueUrl: ISSUE });
    const cleared = memoryStore([], [existingRow({ status: 'dispatched', issue_url: null, note: 'Came back after it was ignored.' })]);
    await handle(
      { method: 'POST', path: 'result', body: { ...body, issue_url: ISSUE }, isService: false, secretHeader: 'shared-secret' },
      depsOf(cleared.store),
    );
    expect(cleared.triage[0]).toMatchObject({ status: 'ignored', note: body.note, issue_url: ISSUE, pr_url: null, updated_at: NOW.toISOString() });
    // A link to anything but the app's own repository is refused with ignored as with any status.
    expect(() => readResult({ ...body, issue_url: 'https://github.com/x/y/issues/1' })).toThrow(/issue_url must be an issue/);
  });

  it('checks the shared secret in constant time, and refuses everything when the project has none', () => {
    const ok = { callbackSecret: 'shared-secret', sameSecret: (a: string, b: string) => a === b };
    expect(() => checkCallbackSecret('shared-secret', ok)).not.toThrow();
    expect(() => checkCallbackSecret('wrong', ok)).toThrow(/Wrong or missing triage secret/);
    expect(() => checkCallbackSecret(null, ok)).toThrow(TriageError);
    let status = 0;
    try {
      checkCallbackSecret('shared-secret', { ...ok, callbackSecret: null });
    } catch (e) {
      status = (e as TriageError).status;
    }
    expect(status).toBe(503);
  });

  it('writes the status and the links on the row; an unknown fingerprint is a 404', async () => {
    const { store, triage } = memoryStore([], [existingRow()]);
    await applyResult(readResult({ fingerprint: 'deadbeef', status: 'pr_open', pr_url: PR }), {
      store,
      now: () => NOW,
    });
    expect(triage[0]).toMatchObject({
      status: 'pr_open',
      pr_url: PR,
      issue_url: null,
      updated_at: NOW.toISOString(),
    });
    await applyResult(readResult({ fingerprint: 'deadbeef', status: 'fixed', note: 'Merged.' }), {
      store,
      now: () => NOW,
    });
    expect(triage[0]).toMatchObject({ status: 'fixed', pr_url: PR, note: 'Merged.' });
    await expect(
      applyResult(readResult({ fingerprint: 'cafebabe', status: 'fixed' }), {
        store,
        now: () => NOW,
      }),
    ).rejects.toThrow(/No triage row/);
  });
});

describe('the request', () => {
  it('a run needs the service role; a result needs the secret; anything else is refused in plain words', async () => {
    const { store, triage } = memoryStore([row()], [existingRow()]);
    const deps = depsOf(store);
    expect(
      await handle(
        { method: 'GET', path: '', body: {}, isService: true, secretHeader: null },
        deps,
      ),
    ).toEqual({ status: 405, body: { error: 'POST only' } });
    expect(
      (
        await handle(
          {
            method: 'POST',
            path: '',
            body: { action: 'run' },
            isService: false,
            secretHeader: null,
          },
          deps,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await handle(
          { method: 'POST', path: '', body: {}, isService: true, secretHeader: null },
          deps,
        )
      ).status,
    ).toBe(400);
    const run = await handle(
      { method: 'POST', path: '', body: { action: 'run' }, isService: true, secretHeader: null },
      deps,
    );
    expect(run.status).toBe(200);
    expect(run.body).toMatchObject({ read: 1, groups: 1 });
    await expect(
      handle(
        {
          method: 'POST',
          path: 'result',
          body: { fingerprint: 'deadbeef', status: 'fixed' },
          isService: false,
          secretHeader: 'wrong',
        },
        deps,
      ),
    ).rejects.toThrow(TriageError);
    const result = await handle(
      {
        method: 'POST',
        path: 'result',
        body: {
          fingerprint: 'deadbeef',
          status: 'pr_open',
          pr_url: 'https://github.com/Example-Org/example-app/pull/5',
        },
        isService: false,
        secretHeader: 'shared-secret',
      },
      deps,
    );
    expect(result).toEqual({
      status: 200,
      body: { ok: true, fingerprint: 'deadbeef', status: 'pr_open' },
    });
    expect(triage.find((t) => t.fingerprint === 'deadbeef')).toMatchObject({ status: 'pr_open' });
    // the body form of the callback works too, for a caller without the path
    const viaBody = await handle(
      {
        method: 'POST',
        path: '',
        body: { action: 'result', fingerprint: 'deadbeef', status: 'fixed' },
        isService: false,
        secretHeader: 'shared-secret',
      },
      deps,
    );
    expect(viaBody.status).toBe(200);
  });
});

describe("another app's values", () => {
  const OTHER: TriageApp = {
    repo: 'Some-Org/other.tool',
    event: 'other-triage',
    idPrefixes: ['sample-', 'Seed_'],
    localBuildSuffix: '[dev]',
  };

  it('the example app passes its own: the repository its config names for the workflow side, its event, its seed prefix and its local build mark', () => {
    // An app keeps this comparison: its function cannot read the config, so the repository is in two places.
    const config = JSON.parse(
      readFileSync(
        fileURLToPath(new URL('../fixtures/example-app/config.json', import.meta.url)),
        'utf8',
      ),
    ) as { repo: string };
    expect(TRIAGE_APP.repo).toBe(config.repo);
    expect(TRIAGE_APP).toEqual({
      repo: 'Example-Org/example-app',
      event: 'example-triage',
      idPrefixes: ['demo-'],
      localBuildSuffix: '(local)',
    });
  });

  it('the id prefixes decide which named segments are ids, whatever their case', () => {
    expect(logic.routePattern('/projects/sample-one', OTHER)).toBe('/projects/:id');
    expect(logic.routePattern('/projects/SEED_two', OTHER)).toBe('/projects/:id');
    expect(logic.routePattern('/projects/demo-torres-pot', OTHER)).toBe(
      '/projects/demo-torres-pot',
    );
    expect(logic.routePattern('/projects/DEMO-Torres-Pot', TRIAGE_APP)).toBe('/projects/:id');
    expect(logic.routePattern('/projects/demo-torres-pot', { idPrefixes: [] })).toBe(
      '/projects/demo-torres-pot',
    );
    expect(
      logic.fingerprintOf(row({ page: 'https://x.test/projects/demo-torres-pot' }), OTHER)
        .fingerprint,
    ).not.toBe(
      logic.fingerprintOf(row({ page: 'https://x.test/projects/demo-torres-pot' }), TRIAGE_APP)
        .fingerprint,
    );
  });

  it('the local build mark decides which builds are a developer machine; an empty one marks none', () => {
    expect(logic.isLocalRow(row({ build: 'abc1234 [dev] ' }), OTHER)).toBe(true);
    expect(logic.isLocalRow(row({ build: 'dev (local)' }), OTHER)).toBe(false);
    expect(logic.isLocalRow(row({ build: 'dev (local)  ' }), TRIAGE_APP)).toBe(true);
    expect(logic.isLocalRow(row({ build: '(local) abc1234' }), TRIAGE_APP)).toBe(false);
    expect(logic.isLocalRow(row({ build: null }), TRIAGE_APP)).toBe(false);
    expect(logic.isLocalRow(row({ build: 'anything' }), { localBuildSuffix: '' })).toBe(false);
    expect(logic.groupByFingerprint([row({ build: 'x [dev]' })], OTHER)[0].local).toBe(true);
  });

  it('the dispatch carries the app event, and a callback link must be in the app repository, its name read literally', () => {
    const [group] = logic.groupByFingerprint([row()], OTHER);
    expect(logic.dispatchBody(dispatchPayload(group), OTHER).event_type).toBe('other-triage');
    expect(logic.isRepoUrl('https://github.com/Some-Org/other.tool/pull/7', OTHER)).toBe(true);
    expect(logic.isRepoUrl('https://github.com/Some-Org/otherxtool/pull/7', OTHER)).toBe(false);
    expect(logic.isRepoUrl('https://github.com/Example-Org/example-app/pull/7', OTHER)).toBe(
      false,
    );
    expect(() =>
      logic.readResult(
        {
          fingerprint: 'deadbeef',
          status: 'pr_open',
          pr_url: 'https://github.com/Example-Org/example-app/pull/7',
        },
        OTHER,
      ),
    ).toThrow('pr_url must be a pull request of Some-Org/other.tool');
  });

  it('a run and a callback use the app in the deps', async () => {
    const { store, triage } = memoryStore([row({ page: 'https://x.test/jobs/sample-a' })]);
    const deps = depsOf(store, { app: OTHER });
    await runTriage(deps);
    const sent = (deps.dispatch as ReturnType<typeof vi.fn>).mock.calls[0][0] as ReturnType<
      typeof logic.dispatchBody
    >;
    expect(sent.event_type).toBe('other-triage');
    expect(sent.client_payload.route).toBe('/jobs/:id');
    const result = await handle(
      {
        method: 'POST',
        path: 'result',
        body: {
          fingerprint: triage[0].fingerprint,
          status: 'issue_open',
          issue_url: 'https://github.com/Some-Org/other.tool/issues/3',
        },
        isService: false,
        secretHeader: 'shared-secret',
      },
      deps,
    );
    expect(result.status).toBe(200);
  });
});
