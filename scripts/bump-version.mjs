#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SEMVER_RE =
  /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function computeNextVersion(currentVersion, target) {
  const match = SEMVER_RE.exec(currentVersion);
  if (!match) {
    throw new Error(`Invalid current semver version: "${currentVersion}"`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);

  if (target === 'patch') return `${major}.${minor}.${patch + 1}`;
  if (target === 'minor') return `${major}.${minor + 1}.0`;
  if (target === 'major') return `${major + 1}.0.0`;

  const cleaned = target.startsWith('v') ? target.slice(1) : target;
  if (!SEMVER_RE.test(cleaned)) {
    throw new Error(
      `Invalid target "${target}". Use patch, minor, major, or an explicit semver like 8.9.0.`
    );
  }
  return cleaned;
}

function replaceOnce(content, pattern, replacement, label) {
  if (!pattern.test(content)) {
    throw new Error(`Could not locate version entry in ${label}`);
  }
  return content.replace(pattern, replacement);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readPackageVersions(rootDir) {
  const pkgPath = path.join(rootDir, 'package.json');
  const cargoTomlPath = path.join(rootDir, 'src-tauri', 'Cargo.toml');
  const cargoLockPath = path.join(rootDir, 'src-tauri', 'Cargo.lock');
  const tauriConfPath = path.join(rootDir, 'src-tauri', 'tauri.conf.json');

  const pkgText = fs.readFileSync(pkgPath, 'utf8');
  const cargoTomlText = fs.readFileSync(cargoTomlPath, 'utf8');
  const cargoLockText = fs.readFileSync(cargoLockPath, 'utf8');
  const tauriConfText = fs.readFileSync(tauriConfPath, 'utf8');

  const pkgJson = JSON.parse(pkgText);
  const tauriJson = JSON.parse(tauriConfText);
  const cargoName = cargoTomlText.match(/^name\s*=\s*"([^"]+)"/m)?.[1];
  const cargoVersion = cargoTomlText.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
  if (!cargoName) {
    throw new Error('Could not find package name in src-tauri/Cargo.toml');
  }

  const lockPattern = new RegExp(
    `(name = "${escapeRegExp(cargoName)}"\\r?\\nversion = )"([^"]+)"`,
    'm'
  );
  const lockVersion = cargoLockText.match(lockPattern)?.[2];

  return {
    cargoName,
    lockPattern,
    files: { pkgPath, cargoTomlPath, cargoLockPath, tauriConfPath },
    texts: { pkgText, cargoTomlText, cargoLockText, tauriConfText },
    versions: {
      'package.json': pkgJson.version,
      'src-tauri/Cargo.toml': cargoVersion,
      'src-tauri/Cargo.lock': lockVersion,
      'src-tauri/tauri.conf.json': tauriJson.version,
    },
  };
}

export function bumpVersionFiles(rootDir, target, { dryRun = false } = {}) {
  const state = readPackageVersions(rootDir);
  const distinct = new Set(Object.values(state.versions));
  const missing = Object.entries(state.versions).filter(([, v]) => !v);
  if (missing.length > 0 || distinct.size !== 1) {
    const details = Object.entries(state.versions)
      .map(([file, version]) => `  ${file}: ${version ?? 'missing'}`)
      .join('\n');
    throw new Error(`Version sources are out of sync before bumping:\n${details}`);
  }

  const currentVersion = [...distinct][0];
  const nextVersion = computeNextVersion(currentVersion, target);
  if (nextVersion === currentVersion) {
    throw new Error(`Version is already ${currentVersion}`);
  }

  const escapedOld = escapeRegExp(currentVersion);
  const updatedPkg = replaceOnce(
    state.texts.pkgText,
    new RegExp(`("version"\\s*:\\s*)"${escapedOld}"`),
    `$1"${nextVersion}"`,
    'package.json'
  );
  const updatedTauri = replaceOnce(
    state.texts.tauriConfText,
    new RegExp(`("version"\\s*:\\s*)"${escapedOld}"`),
    `$1"${nextVersion}"`,
    'src-tauri/tauri.conf.json'
  );
  const updatedCargoToml = replaceOnce(
    state.texts.cargoTomlText,
    new RegExp(`(^version\\s*=\\s*)"${escapedOld}"`, 'm'),
    `$1"${nextVersion}"`,
    'src-tauri/Cargo.toml'
  );
  const updatedCargoLock = replaceOnce(
    state.texts.cargoLockText,
    state.lockPattern,
    `$1"${nextVersion}"`,
    'src-tauri/Cargo.lock'
  );

  if (!dryRun) {
    fs.writeFileSync(state.files.pkgPath, updatedPkg, 'utf8');
    fs.writeFileSync(state.files.tauriConfPath, updatedTauri, 'utf8');
    fs.writeFileSync(state.files.cargoTomlPath, updatedCargoToml, 'utf8');
    fs.writeFileSync(state.files.cargoLockPath, updatedCargoLock, 'utf8');
  }

  return { currentVersion, nextVersion, dryRun };
}

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const positional = args.filter((arg) => arg !== '--dry-run');
  const target = positional[0];

  if (!target) {
    console.error('Usage: pnpm run version:bump <patch|minor|major|x.y.z> [--dry-run]');
    process.exit(1);
  }

  const rootDir = path.resolve(import.meta.dirname, '..');
  const result = bumpVersionFiles(rootDir, target, { dryRun });
  const prefix = result.dryRun ? '[dry-run] Would bump' : 'Bumped';
  console.log(`${prefix} version: ${result.currentVersion} -> ${result.nextVersion} (4 files)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
