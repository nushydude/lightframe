import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviewReleases } from '../release-retention.mjs';

const repository = 'owner/lightframe';
const release = (id, tag_name, draft = false) => ({
  id,
  tag_name,
  draft,
  prerelease: false,
  created_at: '2025-01-01T00:00:00Z',
  assets: [{ id: id * 10, name: 'LightFrame.exe', size: 123 }],
});
const releases = [
  release(1, 'app-v1.0.0'),
  release(2, 'app-v2.0.0'),
  release(3, 'app-preview-channel'),
  release(4, 'app-v3.0.0', true),
  release(5, 'app-v0.5.0'),
];
const manifest = (url) => ({ platforms: { 'windows-x86_64': { url } } });
const api = (id) => `https://api.github.com/repos/${repository}/releases/assets/${id}`;
const base = {
  repository,
  releases,
  stable: releases[1],
  manifests: { stable: manifest(api(20)), preview: manifest(api(10)) },
};

test('protects latest, fixed preview, and older cross-referenced installers; drafts only candidates', () => {
  const report = reviewReleases(base);
  assert.deepEqual(
    report.releases.map((row) => row.status),
    ['protected', 'protected', 'protected', 'review candidate only', 'review candidate only']
  );
  assert.equal(report.releases[0].bytes, 123);
  assert.ok(report.releases[0].ageDays > 0);
});
test('both channels may share installers and normal exact download URLs', () => {
  const manifests = {
    stable: manifest(api(10)),
    preview: manifest(
      'https://github.com/owner/lightframe/releases/download/app-v1.0.0/LightFrame.exe'
    ),
  };
  const report = reviewReleases({ ...base, manifests });
  assert.equal(report.uncertainty.length, 0);
  assert.equal(report.releases[0].reasons.length, 2);
});
test('missing manifests, latest, unknown mapping and foreign URLs fail closed', () => {
  for (const input of [
    { ...base, stable: undefined },
    { ...base, manifests: {} },
    { ...base, manifests: { ...base.manifests, preview: manifest(api(999)) } },
    {
      ...base,
      manifests: { ...base.manifests, preview: manifest('https://evil.invalid/LightFrame.exe') },
    },
    {
      ...base,
      manifests: {
        ...base.manifests,
        preview: manifest(
          'https://github.com/owner/lightframe/releases/download/app-v1.0.0/wrong.exe'
        ),
      },
    },
  ]) {
    const report = reviewReleases(input);
    assert.ok(report.uncertainty.length);
    assert.ok(report.releases.every((row) => row.status !== 'review candidate only'));
  }
});
