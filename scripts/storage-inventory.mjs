#!/usr/bin/env node
// Read-only: never import agent-task (reading legacy state there can migrate it).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const generatedPaths = [
  'src-tauri/target',
  'dist',
  'dist-ssr',
  'node_modules/.vite',
  '.agent/scratch',
];

function noLinks(target) {
  for (let current = path.resolve(target); ; current = path.dirname(current)) {
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink())
      throw new Error(`Linked path refused: ${current}`);
    if (path.dirname(current) === current) break;
  }
}

function children(target) {
  noLinks(target);
  return fs.existsSync(target) ? fs.readdirSync(target, { withFileTypes: true }) : [];
}

export function footprint(target, limit = 100000) {
  let bytes = 0;
  let entries = 0;
  const pending = [target];
  try {
    noLinks(target);
    while (pending.length) {
      if (++entries > limit) throw new Error('Entry limit exceeded');
      const current = pending.pop();
      if (!fs.existsSync(current)) continue;
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) throw new Error('Linked content refused');
      if (stat.isDirectory())
        for (const entry of fs.readdirSync(current)) pending.push(path.join(current, entry));
      else bytes += stat.size;
    }
    return { bytes, complete: true };
  } catch (error) {
    return { bytes, complete: false, uncertainty: error.message };
  }
}

function readTaskState(file, name, checkout) {
  noLinks(file);
  if (fs.statSync(file).size > 1024 * 1024) throw new Error('Oversized task state');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (
    state.slug !== name ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(state.slug) ||
    !path.isAbsolute(state.worktree)
  )
    throw new Error('Invalid task identity/path');
  return {
    slug: state.slug,
    phase: state.phase,
    path: path.resolve(state.worktree),
    stateFile: file,
    owner: checkout,
  };
}

function collectCheckout(checkout, rows, states, warnings) {
  try {
    // Inspect only immediate owned worktree directories, never archived contents.
    for (const entry of children(path.join(checkout, '.worktrees'))) {
      const target = path.join(checkout, '.worktrees', entry.name);
      if (!rows.has(target))
        rows.set(target, {
          path: target,
          registered: false,
          tasks: [],
          linked: entry.isSymbolicLink(),
        });
    }
    const runtime = path.join(checkout, '.agent/runtime');
    for (const entry of children(runtime)) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const file = path.join(runtime, entry.name, 'state.json');
      if (!fs.existsSync(file)) continue;
      try {
        states.push(readTaskState(file, entry.name, checkout));
      } catch (error) {
        warnings.push(`${file}: ${error.message}`);
      }
    }
  } catch (error) {
    warnings.push(`${checkout}: ${error.message}`);
  }
}

function checkoutKind(row) {
  if (row.tasks.some((task) => task.phase === 'CLEANUP_PENDING')) return 'CLEANUP_PENDING';
  if (row.registered) return 'registered';
  return row.exists ? 'orphaned/unregistered' : 'metadata only/missing path';
}

function taskGuidance(task) {
  if (
    ['DONE', 'CLEANUP_PENDING'].includes(task.phase) &&
    task.path === path.join(task.owner, '.worktrees', task.slug)
  )
    return {
      owner: task.owner,
      command: `node scripts/agent-task.mjs close --slug ${task.slug} --merged`,
      condition: 'Only after confirmed merge; preserve leftovers and recovery evidence on refusal.',
    };
  return {
    owner: task.owner,
    condition:
      'Held: active or nonstandard task path; verify recorded state and ownership before close.',
  };
}

function describeCheckout(row, states) {
  row.exists = fs.existsSync(row.path);
  row.kind = checkoutKind(row);
  row.guidance = row.tasks.map(taskGuidance);
  if (!row.guidance.length && !row.registered)
    row.guidance = ['Investigate ownership; preserve contents. No prune/delete fallback.'];
  // Unregistered leftovers are held, not assumed disposable or traversed.
  if (row.registered) {
    row.generated = generatedPaths.map((relative) => ({
      relative,
      ...footprint(path.join(row.path, relative)),
      disposition: 'preview cleanup only; not approval to delete',
    }));
    row.recoveryHeld = {
      disposition: 'held; runtime archives and .codex contents are not traversed',
      stateFiles: states
        .filter((state) => state.owner === row.path)
        .map((state) => ({ path: state.stateFile, bytes: fs.statSync(state.stateFile).size })),
    };
  } else row.footprint = 'unmeasured held contents (unregistered paths are not traversed)';
  return row;
}

export function inventory(root) {
  root = path.resolve(root);
  noLinks(root);
  const git = (args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  if (path.resolve(git(['rev-parse', '--show-toplevel']).trim()) !== root)
    throw new Error('Expected checkout root');
  if (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name !== 'lightframe')
    throw new Error('Expected LightFrame checkout');
  const registered = git(['worktree', 'list', '--porcelain', '-z'])
    .split('\0')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => path.resolve(line.slice(9)));
  const rows = new Map(
    registered.map((checkout) => [checkout, { path: checkout, registered: true, tasks: [] }])
  );
  const warnings = [];
  const states = [];
  for (const checkout of registered) collectCheckout(checkout, rows, states, warnings);
  for (const state of states) {
    if (!rows.has(state.path))
      rows.set(state.path, { path: state.path, registered: false, tasks: [] });
    rows.get(state.path).tasks.push(state);
  }
  for (const row of rows.values()) describeCheckout(row, states);
  return { readOnly: true, checkouts: [...rows.values()], warnings };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    console.log(JSON.stringify(inventory(process.argv[2] || process.cwd()), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
