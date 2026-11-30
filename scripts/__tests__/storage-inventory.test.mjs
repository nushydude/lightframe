import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { inventory, footprint } from '../storage-inventory.mjs';

test('inventory reconciles active, external, orphan and pending worktrees without migration', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'lightframe-inventory-'));
  const root = path.join(fixture, 'main');
  fs.mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  const write = (relative, text) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  try {
    git('init', '-q');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'user.name', 'fixture');
    write('package.json', '{"name":"lightframe"}');
    git('add', '.');
    git('commit', '-qm', 'fixture');
    const external = path.join(fixture, 'external');
    git('worktree', 'add', '-qb', 'active', external);
    const pending = path.join(root, '.worktrees', 'pending');
    fs.mkdirSync(pending, { recursive: true });
    fs.mkdirSync(path.join(root, '.worktrees/orphan'));
    write(
      '.agent/runtime/pending/state.json',
      JSON.stringify({ version: 1, slug: 'pending', phase: 'CLEANUP_PENDING', worktree: pending })
    );
    write(
      '.agent/runtime/active/state.json',
      JSON.stringify({ version: 1, slug: 'active', phase: 'IMPLEMENTING', worktree: external })
    );
    write('.agent/scratch/result.bin', '12345');
    const before = fs.readFileSync(path.join(root, '.agent/runtime/pending/state.json'), 'utf8');
    const report = inventory(root);
    assert.equal(report.checkouts.find((row) => row.path === external).registered, true);
    assert.equal(report.checkouts.find((row) => row.path === pending).kind, 'CLEANUP_PENDING');
    assert.match(
      report.checkouts.find((row) => row.path === pending).guidance[0].command,
      /close --slug pending --merged/
    );
    assert.equal(
      report.checkouts.find((row) => row.path.endsWith('orphan')).kind,
      'orphaned/unregistered'
    );
    assert.equal(
      report.checkouts
        .find((row) => row.path === root)
        .generated.find((row) => row.relative === '.agent/scratch').bytes,
      5
    );
    assert.equal(
      fs.readFileSync(path.join(root, '.agent/runtime/pending/state.json'), 'utf8'),
      before
    );
    write(
      '.agent/runtime/closed/state.json',
      JSON.stringify({
        version: 2,
        slug: 'closed',
        phase: 'CLOSED',
        worktree: path.join(root, '.worktrees/closed'),
      })
    );
    const missing = inventory(root).checkouts.find((row) => row.path.endsWith('closed'));
    assert.equal(missing.kind, 'metadata only/missing path');
    assert.equal(missing.exists, false);
    assert.throws(() => inventory(path.join(root, '.agent')), /checkout root/);
    assert.equal(footprint(root, 1).complete, false);
    const link = path.join(root, '.worktrees', 'linked');
    fs.symlinkSync(external, link, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(footprint(link).complete, false);
    assert.equal(inventory(root).checkouts.find((row) => row.path === link).linked, true);
    fs.unlinkSync(link);
    write('.agent/runtime/invalid/state.json', '{');
    assert.match(inventory(root).warnings.join(), /invalid/);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
