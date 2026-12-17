import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  VALID_AREAS,
  addBacklogItem,
  listBacklogItems,
  updateBacklogStatus,
  validateBacklog,
} from '../backlog.mjs';

const REPO = path.resolve(import.meta.dirname, '..', '..');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lightframe-backlog-test-'));

after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function buildMarkdown(activeRows = [], completedRows = []) {
  return [
    '# Project Backlog',
    '',
    '## Active Backlog',
    '',
    '| ID | Priority | Category | Area | Effort | Status | Title | Ref / Notes |',
    '|---|---|---|---|---|---|---|---|',
    ...activeRows,
    '',
    '## Completed',
    '',
    '| ID | Priority | Category | Area | Effort | Status | Title | Closed / Notes |',
    '|---|---|---|---|---|---|---|---|',
    ...completedRows,
    '',
  ].join('\n');
}

function fixtureFile(name, activeRows = null, completedRows = null) {
  const filePath = path.join(tempRoot, name);
  const content = buildMarkdown(
    activeRows ?? [
      '| BL-001 | P1 | perf | viewer-ui | S | open | First item | note-1 |',
      '| BL-002 | P2 | cleanup | scripts | M | in-progress | Second item | note-2 |',
    ],
    completedRows ?? [
      '| BL-005 | P3 | arch | rust-media | L | done | Prior archived id | 2026-12-01 |',
    ]
  );
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function runBacklogCli(args) {
  return spawnSync(process.execPath, ['scripts/backlog.mjs', ...args], {
    cwd: REPO,
    encoding: 'utf8',
  });
}

test('repo BACKLOG.md validates cleanly and VALID_AREAS is sorted', () => {
  const sorted = [...VALID_AREAS].sort();
  assert.ok(VALID_AREAS.length > 0);
  assert.deepEqual(VALID_AREAS, sorted);

  const result = runBacklogCli(['check']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Backlog OK \(\d+ active, \d+ completed\)/);
});

test('addBacklogItem starts at BL-001 on empty tables, increments max+1, escapes pipes, sorts, and validates enums', () => {
  const emptyFile = fixtureFile('empty.md', [], []);
  const first = addBacklogItem(emptyFile, {
    title: 'Bootstrap item',
    priority: 'P2',
    category: 'feature',
    area: 'scripts',
    effort: 'S',
  });
  assert.equal(first.id, 'BL-001');

  const file = fixtureFile('add.md');
  assert.throws(
    () =>
      addBacklogItem(file, {
        title: 'Bad',
        priority: 'P9',
        category: 'perf',
        area: 'viewer-ui',
        effort: 'S',
      }),
    /Invalid priority/
  );
  assert.throws(
    () =>
      addBacklogItem(file, {
        title: 'Bad',
        priority: 'P1',
        category: 'unknown',
        area: 'viewer-ui',
        effort: 'S',
      }),
    /Invalid category/
  );
  assert.throws(
    () =>
      addBacklogItem(file, {
        title: 'Bad',
        priority: 'P1',
        category: 'perf',
        area: 'nope',
        effort: 'S',
      }),
    /Invalid area/
  );
  assert.throws(
    () =>
      addBacklogItem(file, {
        title: 'Bad',
        priority: 'P1',
        category: 'perf',
        area: 'viewer-ui',
        effort: 'XL',
      }),
    /Invalid effort/
  );
  assert.throws(
    () =>
      addBacklogItem(file, {
        title: 'Bad',
        priority: 'P1',
        category: 'perf',
        area: 'viewer-ui',
        effort: 'S',
        status: 'done',
      }),
    /Invalid status/
  );
  assert.throws(
    () =>
      addBacklogItem(file, {
        title: '   ',
        priority: 'P1',
        category: 'perf',
        area: 'viewer-ui',
        effort: 'S',
      }),
    /--title is required/
  );

  const created = addBacklogItem(file, {
    title: 'Urgent A | B fix\nwith newline',
    priority: 'P0',
    category: 'bug',
    area: 'rust-authority',
    effort: 'S',
    ref: 'a|b',
  });
  assert.equal(created.id, 'BL-006');
  const active = listBacklogItems(file);
  assert.deepEqual(
    active.map((item) => item.id),
    ['BL-006', 'BL-001', 'BL-002']
  );
  assert.equal(active[0].title, 'Urgent A | B fix with newline');
  assert.equal(active[0].notes, 'a|b');
  assert.equal(validateBacklog(fs.readFileSync(file, 'utf8')).ok, true);
});

test('listBacklogItems filters by status, priority, category, area, effort, search, and emits JSON', () => {
  const file = fixtureFile('list.md');
  assert.deepEqual(
    listBacklogItems(file, { priority: 'P1' }).map((item) => item.id),
    ['BL-001']
  );
  assert.deepEqual(
    listBacklogItems(file, { category: 'cleanup', area: 'scripts' }).map((item) => item.id),
    ['BL-002']
  );
  assert.deepEqual(
    listBacklogItems(file, { effort: 'M', status: 'in-progress' }).map((item) => item.id),
    ['BL-002']
  );
  assert.deepEqual(
    listBacklogItems(file, { status: 'done' }).map((item) => item.id),
    ['BL-005']
  );
  assert.deepEqual(
    listBacklogItems(file, { status: 'all', search: 'archived' }).map((item) => item.id),
    ['BL-005']
  );

  const cli = runBacklogCli([
    '--file',
    file,
    'list',
    '--status',
    'all',
    '--priority',
    'P3',
    '--json',
  ]);
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, 'BL-005');
});

test('updateBacklogStatus moves items between Active and Completed cleanly and records close date', () => {
  const file = fixtureFile('status.md');
  const closed = updateBacklogStatus(file, 'bl-001', 'done', {
    note: 'Fixed in abc123',
    today: '2026-12-17',
  });
  assert.equal(closed.id, 'BL-001');
  assert.equal(closed.status, 'done');
  assert.equal(closed.notes, '2026-12-17: Fixed in abc123');
  assert.deepEqual(
    listBacklogItems(file).map((item) => item.id),
    ['BL-002']
  );
  assert.deepEqual(
    listBacklogItems(file, { status: 'done' }).map((item) => item.id),
    ['BL-001', 'BL-005']
  );

  const closedNoNote = updateBacklogStatus(file, 'BL-002', 'wontfix', { today: '2026-12-17' });
  assert.equal(closedNoNote.notes, '2026-12-17: note-2');

  const reopened = updateBacklogStatus(file, 'BL-001', 'in-progress', { note: 'Reopened' });
  assert.equal(reopened.status, 'in-progress');
  assert.equal(reopened.notes, 'Reopened');
  assert.deepEqual(
    listBacklogItems(file).map((item) => item.id),
    ['BL-001']
  );
  assert.equal(validateBacklog(fs.readFileSync(file, 'utf8')).ok, true);

  assert.throws(() => updateBacklogStatus(file, 'bad-id', 'done'), /Invalid backlog ID/);
  assert.throws(() => updateBacklogStatus(file, 'BL-999', 'done'), /not found/);
  assert.throws(() => updateBacklogStatus(file, 'BL-001', 'invalid'), /Invalid status/);
});

test('validateBacklog rejects missing sections, header mismatch, bad rows, duplicate IDs, and misplaced statuses', () => {
  const missing = validateBacklog('# Empty\n');
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((e) => /Missing required section "## Active Backlog"/.test(e)));
  assert.ok(missing.errors.some((e) => /Missing required section "## Completed"/.test(e)));

  const badHeader = [
    '## Active Backlog',
    '',
    '| ID | Wrong |',
    '|---|---|',
    '',
    '## Completed',
    '',
    '| ID | Priority | Category | Area | Effort | Status | Title | Closed / Notes |',
    '|---|---|---|---|---|---|---|---|',
  ].join('\n');
  assert.ok(validateBacklog(badHeader).errors.some((e) => /header mismatch/.test(e)));

  const invalid = buildMarkdown(
    [
      '| BL-001 | P1 | perf | viewer-ui | S | done | Closed in active | - |',
      '| BL-001 | P9 | badcat | badarea | XL | open |  | - |',
      '| bad-row | P1 |',
    ],
    ['| BL-001 | P1 | perf | viewer-ui | S | open | Active in completed | - |']
  );
  const res = validateBacklog(invalid);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => /not allowed in "## Active Backlog"/.test(e)));
  assert.ok(res.errors.some((e) => /not allowed in "## Completed"/.test(e)));
  assert.ok(res.errors.some((e) => /duplicate ID "BL-001"/.test(e)));
  assert.ok(res.errors.some((e) => /invalid priority "P9"/.test(e)));
  assert.ok(res.errors.some((e) => /invalid category "badcat"/.test(e)));
  assert.ok(res.errors.some((e) => /invalid area "badarea"/.test(e)));
  assert.ok(res.errors.some((e) => /invalid effort "XL"/.test(e)));
  assert.ok(res.errors.some((e) => /title must not be empty/.test(e)));
  assert.ok(res.errors.some((e) => /expected 8 columns/.test(e)));
});

test('CLI handles add, status, check, help, and error exits end-to-end', () => {
  const file = fixtureFile('cli.md', [], []);
  const addRes = runBacklogCli([
    '--file',
    file,
    'add',
    '--title',
    'CLI test item',
    '--priority',
    'P1',
    '--category',
    'bug',
    '--area',
    'viewer-ui',
    '--effort',
    'S',
    '--ref',
    'src/App.tsx',
  ]);
  assert.equal(addRes.status, 0, addRes.stderr);
  assert.match(addRes.stdout, /Added BL-001/);

  const statusRes = runBacklogCli([
    '--file',
    file,
    'status',
    'BL-001',
    'done',
    '--note',
    'Verified',
  ]);
  assert.equal(statusRes.status, 0, statusRes.stderr);
  assert.match(statusRes.stdout, /Updated BL-001 -> done/);

  const checkRes = runBacklogCli(['--file', file, 'check']);
  assert.equal(checkRes.status, 0, checkRes.stderr);
  assert.match(checkRes.stdout, /Backlog OK \(0 active, 1 completed\)/);

  const helpRes = runBacklogCli(['--help']);
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /Usage:/);

  const unknownRes = runBacklogCli(['unknown-cmd']);
  assert.equal(unknownRes.status, 1);
  assert.match(unknownRes.stderr, /Unknown subcommand/);

  const missingValRes = runBacklogCli(['list', '--priority']);
  assert.equal(missingValRes.status, 1);
  assert.match(missingValRes.stderr, /requires a value/);
});
