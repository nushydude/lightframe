import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bumpVersionFiles, computeNextVersion } from '../bump-version.mjs';

function createFixture(version = '8.8.1', name = 'lightframe') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bump-version-test-'));
  fs.mkdirSync(path.join(dir, 'src-tauri'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name, version }, null, 2) + '\n'
  );
  fs.writeFileSync(
    path.join(dir, 'src-tauri', 'tauri.conf.json'),
    JSON.stringify({ productName: 'LightFrame', version }, null, 2) + '\n'
  );
  fs.writeFileSync(
    path.join(dir, 'src-tauri', 'Cargo.toml'),
    `[package]\nname = "${name}"\nversion = "${version}"\nedition = "2021"\n`
  );
  fs.writeFileSync(
    path.join(dir, 'src-tauri', 'Cargo.lock'),
    `[[package]]\nname = "other"\nversion = "${version}"\n\n[[package]]\nname = "${name}"\nversion = "${version}"\n`
  );
  return dir;
}

test('computeNextVersion handles semver bumps and explicit targets', () => {
  assert.equal(computeNextVersion('8.8.1', 'patch'), '8.8.2');
  assert.equal(computeNextVersion('8.8.1', 'minor'), '8.9.0');
  assert.equal(computeNextVersion('8.8.1', 'major'), '9.0.0');
  assert.equal(computeNextVersion('8.8.1', 'v8.9.0-beta.1'), '8.9.0-beta.1');
  assert.throws(() => computeNextVersion('8.8.1', 'not-a-version'));
});

test('bumpVersionFiles updates all four files and preserves unrelated lock entries', () => {
  const dir = createFixture('8.8.1', 'lightframe');
  try {
    const dry = bumpVersionFiles(dir, 'patch', { dryRun: true });
    assert.deepEqual(dry, {
      currentVersion: '8.8.1',
      nextVersion: '8.8.2',
      dryRun: true,
    });
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version,
      '8.8.1'
    );

    const applied = bumpVersionFiles(dir, 'minor');
    assert.equal(applied.nextVersion, '8.9.0');

    assert.equal(
      JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version,
      '8.9.0'
    );
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(dir, 'src-tauri', 'tauri.conf.json'), 'utf8')).version,
      '8.9.0'
    );
    assert.match(
      fs.readFileSync(path.join(dir, 'src-tauri', 'Cargo.toml'), 'utf8'),
      /version = "8\.9\.0"/
    );
    const lock = fs.readFileSync(path.join(dir, 'src-tauri', 'Cargo.lock'), 'utf8');
    assert.match(lock, /name = "other"\nversion = "8\.8\.1"/);
    assert.match(lock, /name = "lightframe"\nversion = "8\.9\.0"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bumpVersionFiles refuses mismatched version sources', () => {
  const dir = createFixture('8.8.1', 'lightframe');
  try {
    fs.writeFileSync(
      path.join(dir, 'src-tauri', 'tauri.conf.json'),
      JSON.stringify({ productName: 'LightFrame', version: '8.8.0' }, null, 2) + '\n'
    );
    assert.throws(() => bumpVersionFiles(dir, 'patch'), /out of sync before bumping/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
