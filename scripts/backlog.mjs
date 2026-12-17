#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const DEFAULT_BACKLOG_PATH = path.join(REPO_ROOT, 'BACKLOG.md');

const VALID_PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
const VALID_CATEGORIES = ['perf', 'ux', 'cleanup', 'bug', 'feature', 'arch'];
export const VALID_AREAS = [
  'ai',
  'docs',
  'media-frontend',
  'release',
  'rust-authority',
  'rust-commands',
  'rust-media',
  'scripts',
  'state-actions',
  'viewer-ui',
];
const VALID_EFFORTS = ['S', 'M', 'L'];
const ACTIVE_STATUSES = ['open', 'in-progress', 'blocked'];
const CLOSED_STATUSES = ['done', 'wontfix'];
const VALID_STATUSES = [...ACTIVE_STATUSES, ...CLOSED_STATUSES];

const ID_RE = /^BL-(\d{3,})$/;
const ACTIVE_HEADING = '## Active Backlog';
const COMPLETED_HEADING = '## Completed';
const ACTIVE_HEADER_CELLS = [
  'ID',
  'Priority',
  'Category',
  'Area',
  'Effort',
  'Status',
  'Title',
  'Ref / Notes',
];
const COMPLETED_HEADER_CELLS = [
  'ID',
  'Priority',
  'Category',
  'Area',
  'Effort',
  'Status',
  'Title',
  'Closed / Notes',
];

function splitMarkdownRow(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return null;
  const inner = trimmed.slice(1, -1);
  const cells = [];
  let current = '';
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '\\' && i + 1 < inner.length && inner[i + 1] === '|') {
      current += '|';
      i += 1;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isSeparatorRow(cells) {
  return (
    Array.isArray(cells) && cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell))
  );
}

function normalizeText(value) {
  return String(value ?? '')
    .replace(/\r?\n+/g, ' ')
    .trim();
}

function sanitizeCell(value) {
  return normalizeText(value).replace(/\|/g, '\\|');
}

function formatTableRow(item) {
  const cols = [
    item.id,
    item.priority,
    item.category,
    item.area,
    item.effort,
    item.status,
    sanitizeCell(item.title),
    sanitizeCell(item.notes),
  ];
  return `| ${cols.join(' | ')} |`;
}

function toRowObject(rowIdx, cells) {
  return {
    lineNumber: rowIdx + 1,
    cells,
    id: cells[0] || '',
    priority: cells[1] || '',
    category: cells[2] || '',
    area: cells[3] || '',
    effort: cells[4] || '',
    status: cells[5] || '',
    title: cells[6] || '',
    notes: cells[7] || '',
  };
}

function parseTableSection(lines, heading) {
  const headingIdx = lines.findIndex((line) => line.trim() === heading);
  if (headingIdx === -1) {
    return { found: false, headerIdx: -1, sepIdx: -1, endIdx: -1, headerCells: null, rows: [] };
  }
  let idx = headingIdx + 1;
  while (idx < lines.length && lines[idx].trim() === '') idx += 1;
  const headerCells = idx < lines.length ? splitMarkdownRow(lines[idx]) : null;
  const headerIdx = idx;
  const sepCells = idx + 1 < lines.length ? splitMarkdownRow(lines[idx + 1]) : null;
  const sepIdx = isSeparatorRow(sepCells) ? idx + 1 : -1;
  if (!headerCells || sepIdx === -1) {
    return { found: true, headerIdx, sepIdx, endIdx: idx, headerCells, rows: [] };
  }
  const rows = [];
  let rowIdx = sepIdx + 1;
  while (rowIdx < lines.length) {
    const trimmed = lines[rowIdx].trim();
    if (!trimmed || trimmed.startsWith('## ')) break;
    const cells = splitMarkdownRow(lines[rowIdx]);
    if (!cells) break;
    rows.push(toRowObject(rowIdx, cells));
    rowIdx += 1;
  }
  return { found: true, headerIdx, sepIdx, endIdx: rowIdx, headerCells, rows };
}

function parseBacklog(markdown) {
  const eol = markdown.includes('\r\n') ? '\r\n' : '\n';
  const lines = markdown.split(/\r?\n/);
  return {
    eol,
    lines,
    active: parseTableSection(lines, ACTIVE_HEADING),
    completed: parseTableSection(lines, COMPLETED_HEADING),
  };
}

function priorityRank(priority) {
  const idx = VALID_PRIORITIES.indexOf(priority);
  return idx === -1 ? VALID_PRIORITIES.length : idx;
}

function numericId(id) {
  const match = ID_RE.exec(String(id || '').trim());
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

function formatId(num) {
  return `BL-${String(num).padStart(3, '0')}`;
}

function nextBacklogId(parsed) {
  let maxId = 0;
  for (const row of [...parsed.active.rows, ...parsed.completed.rows]) {
    const match = ID_RE.exec(row.id);
    if (match) {
      const n = Number(match[1]);
      if (n > maxId) maxId = n;
    }
  }
  return formatId(maxId + 1);
}

function sortActiveRows(rows) {
  return [...rows].sort((a, b) => {
    const pDiff = priorityRank(a.priority) - priorityRank(b.priority);
    if (pDiff !== 0) return pDiff;
    return numericId(a.id) - numericId(b.id) || a.id.localeCompare(b.id);
  });
}

function serializeWithTables(parsed, activeRows, completedRows) {
  if (parsed.active.sepIdx === -1 || parsed.completed.sepIdx === -1) {
    throw new Error('BACKLOG.md is missing the Active Backlog or Completed markdown table.');
  }
  const activeBeforeCompleted = parsed.active.sepIdx < parsed.completed.sepIdx;
  const activeSec = {
    start: parsed.active.sepIdx + 1,
    end: parsed.active.endIdx,
    rows: activeRows,
  };
  const completedSec = {
    start: parsed.completed.sepIdx + 1,
    end: parsed.completed.endIdx,
    rows: completedRows,
  };
  const sections = activeBeforeCompleted ? [activeSec, completedSec] : [completedSec, activeSec];
  const outLines = [...parsed.lines];
  // Replace from bottom up so earlier indices remain valid.
  for (let i = sections.length - 1; i >= 0; i -= 1) {
    const sec = sections[i];
    outLines.splice(sec.start, sec.end - sec.start, ...sec.rows.map(formatTableRow));
  }
  return outLines.join(parsed.eol);
}

function writeAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.tmp`);
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function assertValidEnum(value, allowed, label) {
  if (!allowed.includes(value)) {
    throw new Error(`Invalid ${label} "${value}". Expected one of: ${allowed.join(', ')}.`);
  }
}

function validateSectionHeader(section, heading, expectedHeader, errors) {
  if (!section.found) {
    errors.push(`Missing required section "${heading}".`);
    return;
  }
  if (section.sepIdx === -1 || !section.headerCells) {
    errors.push(`Section "${heading}" is missing a valid Markdown table.`);
    return;
  }
  if (JSON.stringify(section.headerCells) !== JSON.stringify(expectedHeader)) {
    errors.push(`Section "${heading}" header mismatch. Expected: ${expectedHeader.join(' | ')}`);
  }
}

function validateRowId(row, sectionName, seenIds, errors) {
  if (!ID_RE.test(row.id)) {
    errors.push(
      `Line ${row.lineNumber} (${sectionName}): invalid ID "${row.id}" (expected BL-NNN).`
    );
    return;
  }
  if (seenIds.has(row.id)) {
    errors.push(
      `Line ${row.lineNumber} (${sectionName}): duplicate ID "${row.id}" (first seen on line ${seenIds.get(row.id)}).`
    );
    return;
  }
  seenIds.set(row.id, row.lineNumber);
}

function validateRowEnums(row, validAreas, expectedStatuses, sectionName, errors) {
  const checks = [
    [VALID_PRIORITIES, row.priority, 'priority'],
    [VALID_CATEGORIES, row.category, 'category'],
    [validAreas, row.area, 'area'],
    [VALID_EFFORTS, row.effort, 'effort'],
  ];
  for (const [allowed, value, label] of checks) {
    if (!allowed.includes(value)) {
      errors.push(`Line ${row.lineNumber} (${row.id}): invalid ${label} "${value}".`);
    }
  }
  if (!VALID_STATUSES.includes(row.status)) {
    errors.push(`Line ${row.lineNumber} (${row.id}): invalid status "${row.status}".`);
  } else if (!expectedStatuses.includes(row.status)) {
    errors.push(
      `Line ${row.lineNumber} (${row.id}): status "${row.status}" is not allowed in "${sectionName}".`
    );
  }
}

function validateRow(row, expectedStatuses, sectionName, validAreas, seenIds, errors) {
  if (row.cells.length !== 8) {
    errors.push(
      `Line ${row.lineNumber} (${sectionName}): expected 8 columns, got ${row.cells.length}.`
    );
    return;
  }
  validateRowId(row, sectionName, seenIds, errors);
  validateRowEnums(row, validAreas, expectedStatuses, sectionName, errors);
  if (!row.title.trim()) {
    errors.push(`Line ${row.lineNumber} (${row.id}): title must not be empty.`);
  }
}

function validateSectionRows(section, expectedStatuses, sectionName, validAreas, seenIds, errors) {
  if (section.sepIdx === -1) return;
  for (const row of section.rows) {
    validateRow(row, expectedStatuses, sectionName, validAreas, seenIds, errors);
  }
}

export function validateBacklog(markdown, { validAreas = VALID_AREAS } = {}) {
  const errors = [];
  const parsed = parseBacklog(markdown);

  validateSectionHeader(parsed.active, ACTIVE_HEADING, ACTIVE_HEADER_CELLS, errors);
  validateSectionHeader(parsed.completed, COMPLETED_HEADING, COMPLETED_HEADER_CELLS, errors);

  const seenIds = new Map();
  validateSectionRows(parsed.active, ACTIVE_STATUSES, ACTIVE_HEADING, validAreas, seenIds, errors);
  validateSectionRows(
    parsed.completed,
    CLOSED_STATUSES,
    COMPLETED_HEADING,
    validAreas,
    seenIds,
    errors
  );

  return {
    ok: errors.length === 0,
    errors,
    activeCount: parsed.active.rows.length,
    completedCount: parsed.completed.rows.length,
  };
}

function tagSection(rows, section) {
  return rows.map((row) => ({ ...row, section }));
}

function selectPoolByStatus(parsed, statusFilter) {
  if (statusFilter === 'all') {
    return [
      ...tagSection(parsed.active.rows, 'active'),
      ...tagSection(parsed.completed.rows, 'completed'),
    ];
  }
  if (!statusFilter) {
    return tagSection(parsed.active.rows, 'active');
  }
  assertValidEnum(statusFilter, VALID_STATUSES, 'status');
  const pool = CLOSED_STATUSES.includes(statusFilter)
    ? tagSection(parsed.completed.rows, 'completed')
    : tagSection(parsed.active.rows, 'active');
  return pool.filter((row) => row.status === statusFilter);
}

function applyListFilters(items, filters) {
  let result = items;
  if (filters.priority) {
    const p = String(filters.priority).trim().toUpperCase();
    assertValidEnum(p, VALID_PRIORITIES, 'priority');
    result = result.filter((row) => row.priority === p);
  }
  if (filters.category) {
    const c = String(filters.category).trim().toLowerCase();
    assertValidEnum(c, VALID_CATEGORIES, 'category');
    result = result.filter((row) => row.category === c);
  }
  if (filters.area) {
    const a = String(filters.area).trim();
    assertValidEnum(a, filters.validAreas || VALID_AREAS, 'area');
    result = result.filter((row) => row.area === a);
  }
  if (filters.effort) {
    const e = String(filters.effort).trim().toUpperCase();
    assertValidEnum(e, VALID_EFFORTS, 'effort');
    result = result.filter((row) => row.effort === e);
  }
  if (filters.search) {
    const needle = String(filters.search).trim().toLowerCase();
    result = result.filter(
      (row) =>
        row.id.toLowerCase().includes(needle) ||
        row.title.toLowerCase().includes(needle) ||
        row.notes.toLowerCase().includes(needle)
    );
  }
  return result;
}

export function listBacklogItems(filePath = DEFAULT_BACKLOG_PATH, filters = {}) {
  const markdown = fs.readFileSync(filePath, 'utf8');
  const parsed = parseBacklog(markdown);
  const statusFilter = filters.status ? String(filters.status).trim().toLowerCase() : '';
  const pool = selectPoolByStatus(parsed, statusFilter);
  const items = applyListFilters(pool, filters);

  return items.map(({ id, priority, category, area, effort, status, title, notes, section }) => ({
    id,
    priority,
    category,
    area,
    effort,
    status,
    title,
    notes,
    section,
  }));
}

export function addBacklogItem(
  filePath = DEFAULT_BACKLOG_PATH,
  input = {},
  { validAreas = VALID_AREAS } = {}
) {
  const title = normalizeText(input.title);
  if (!title) throw new Error('--title is required and cannot be empty.');
  const priority = String(input.priority || '')
    .trim()
    .toUpperCase();
  const category = String(input.category || '')
    .trim()
    .toLowerCase();
  const area = String(input.area || '').trim();
  const effort = String(input.effort || '')
    .trim()
    .toUpperCase();
  const status = String(input.status || 'open')
    .trim()
    .toLowerCase();
  const notes = normalizeText(input.ref ?? input.notes ?? '');

  assertValidEnum(priority, VALID_PRIORITIES, 'priority');
  assertValidEnum(category, VALID_CATEGORIES, 'category');
  assertValidEnum(area, validAreas, 'area');
  assertValidEnum(effort, VALID_EFFORTS, 'effort');
  assertValidEnum(status, ACTIVE_STATUSES, 'status for new active item');

  const markdown = fs.readFileSync(filePath, 'utf8');
  const parsed = parseBacklog(markdown);
  const id = nextBacklogId(parsed);
  const item = { id, priority, category, area, effort, status, title, notes };
  const nextActive = sortActiveRows([...parsed.active.rows, item]);
  writeAtomic(filePath, serializeWithTables(parsed, nextActive, parsed.completed.rows));
  return item;
}

function takeItemById(parsed, id) {
  const activeHit = parsed.active.rows.find((row) => row.id === id);
  if (activeHit) {
    return {
      found: activeHit,
      activeRows: parsed.active.rows.filter((row) => row.id !== id),
      completedRows: [...parsed.completed.rows],
    };
  }
  const completedHit = parsed.completed.rows.find((row) => row.id === id);
  if (completedHit) {
    return {
      found: completedHit,
      activeRows: [...parsed.active.rows],
      completedRows: parsed.completed.rows.filter((row) => row.id !== id),
    };
  }
  throw new Error(`Backlog item "${id}" not found.`);
}

function formatClosedNote(today, cleanNote, existingNotes) {
  if (cleanNote) return `${today}: ${cleanNote}`;
  return existingNotes ? `${today}: ${existingNotes}` : today;
}

export function updateBacklogStatus(
  filePath = DEFAULT_BACKLOG_PATH,
  rawId,
  rawStatus,
  { note = '', today = new Date().toISOString().slice(0, 10) } = {}
) {
  const id = String(rawId || '')
    .trim()
    .toUpperCase();
  if (!ID_RE.test(id)) throw new Error(`Invalid backlog ID "${rawId}". Expected format BL-NNN.`);
  const nextStatus = String(rawStatus || '')
    .trim()
    .toLowerCase();
  assertValidEnum(nextStatus, VALID_STATUSES, 'status');

  const markdown = fs.readFileSync(filePath, 'utf8');
  const parsed = parseBacklog(markdown);
  const { found, activeRows, completedRows } = takeItemById(parsed, id);
  const cleanNote = normalizeText(note);

  if (CLOSED_STATUSES.includes(nextStatus)) {
    const updatedItem = {
      ...found,
      status: nextStatus,
      notes: formatClosedNote(today, cleanNote, found.notes),
    };
    completedRows.unshift(updatedItem);
    writeAtomic(filePath, serializeWithTables(parsed, activeRows, completedRows));
    return updatedItem;
  }

  const updatedItem = { ...found, status: nextStatus, notes: cleanNote || found.notes };
  const nextActive = sortActiveRows([...activeRows, updatedItem]);
  writeAtomic(filePath, serializeWithTables(parsed, nextActive, completedRows));
  return updatedItem;
}

function parseCliArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const key = token.slice(2);
    if (key === 'json' || key === 'help') {
      flags[key] = true;
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      flags[key] = argv[i + 1];
      i += 1;
    } else {
      throw new Error(`Flag --${key} requires a value.`);
    }
  }
  return { positional, flags };
}

function printUsage() {
  console.log(
    [
      'Usage:',
      '  node scripts/backlog.mjs [--file <path>] list [--status <s>|all] [--priority <P0-P3>] [--category <cat>] [--area <area>] [--effort <S|M|L>] [--search <q>] [--json]',
      '  node scripts/backlog.mjs [--file <path>] add --title <text> --priority <P0-P3> --category <cat> --area <area> --effort <S|M|L> [--status open|in-progress|blocked] [--ref <text>]',
      '  node scripts/backlog.mjs [--file <path>] status <BL-NNN> <open|in-progress|blocked|done|wontfix> [--note <text>]',
      '  node scripts/backlog.mjs [--file <path>] check',
    ].join('\n')
  );
}

function handleCheck(filePath) {
  const markdown = fs.readFileSync(filePath, 'utf8');
  const result = validateBacklog(markdown);
  if (!result.ok) {
    for (const err of result.errors) console.error(`ERROR: ${err}`);
    return 1;
  }
  console.log(`Backlog OK (${result.activeCount} active, ${result.completedCount} completed)`);
  return 0;
}

function handleList(filePath, flags) {
  const items = listBacklogItems(filePath, {
    status: flags.status,
    priority: flags.priority,
    category: flags.category,
    area: flags.area,
    effort: flags.effort,
    search: flags.search,
  });
  if (flags.json) {
    console.log(JSON.stringify(items, null, 2));
    return 0;
  }
  if (!items.length) {
    console.log('No matching backlog items.');
    return 0;
  }
  for (const item of items) {
    const suffix = item.notes ? ` -- ${item.notes}` : '';
    console.log(
      `${item.id} [${item.priority}] (${item.category}/${item.area}, ${item.effort}, ${item.status}) ${item.title}${suffix}`
    );
  }
  return 0;
}

function handleAdd(filePath, flags) {
  const item = addBacklogItem(filePath, {
    title: flags.title,
    priority: flags.priority,
    category: flags.category,
    area: flags.area,
    effort: flags.effort,
    status: flags.status,
    ref: flags.ref,
  });
  console.log(`Added ${item.id}: ${formatTableRow(item)}`);
  return 0;
}

function handleStatus(filePath, positional, flags) {
  const [, id, nextStatus] = positional;
  if (!id || !nextStatus) {
    throw new Error('Usage: backlog.mjs status <BL-NNN> <new-status> [--note <text>]');
  }
  const updated = updateBacklogStatus(filePath, id, nextStatus, { note: flags.note || '' });
  console.log(`Updated ${updated.id} -> ${updated.status}: ${formatTableRow(updated)}`);
  return 0;
}

function runCli(argv = process.argv.slice(2)) {
  const { positional, flags } = parseCliArgs(argv);
  const cmd = positional[0];
  const filePath = flags.file ? path.resolve(flags.file) : DEFAULT_BACKLOG_PATH;

  if (!cmd || cmd === 'help' || flags.help) {
    printUsage();
    return 0;
  }

  const handlers = {
    check: () => handleCheck(filePath),
    list: () => handleList(filePath, flags),
    add: () => handleAdd(filePath, flags),
    status: () => handleStatus(filePath, positional, flags),
  };

  const handler = handlers[cmd];
  if (!handler) {
    throw new Error(`Unknown subcommand "${cmd}".`);
  }
  return handler();
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    process.exit(runCli());
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
