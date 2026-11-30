#!/usr/bin/env node
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

function installerOwners(reference, repository, releases) {
  try {
    if (typeof reference !== 'string') throw new Error('Missing URL');
    const url = new URL(reference);
    if (url.protocol !== 'https:' || url.search || url.hash) throw new Error('Unexpected URL');
    return releases.filter((release) =>
      (release.assets || []).some((asset) => {
        const apiPath = `/repos/${repository}/releases/assets/${asset.id}`;
        const downloadPath = `/${repository}/releases/download/${encodeURIComponent(release.tag_name)}/${encodeURIComponent(asset.name)}`;
        return (
          (url.hostname === 'api.github.com' && url.pathname === apiPath) ||
          (url.hostname === 'github.com' && url.pathname === downloadPath)
        );
      })
    );
  } catch {
    return []; // Unrecognized URLs fail closed in manifest protection.
  }
}

function protectManifest(channel, manifest, { repository, releases, uncertainty, protect }) {
  if (
    !manifest ||
    !manifest.platforms ||
    Array.isArray(manifest.platforms) ||
    typeof manifest.platforms !== 'object' ||
    !Object.keys(manifest.platforms).length
  ) {
    uncertainty.push(`Missing/invalid ${channel} manifest`);
    return;
  }
  for (const platform of Object.values(manifest.platforms)) {
    const reference = platform?.url;
    const matches = installerOwners(reference, repository, releases);
    if (matches.length !== 1) uncertainty.push(`Unmapped ${channel} installer: ${reference}`);
    else {
      protect(matches[0], `${channel} manifest installer`);
      if (matches[0].draft) uncertainty.push(`${channel} installer belongs to a draft release`);
    }
  }
}

export function reviewReleases({
  repository,
  releases,
  stable,
  manifests,
  errors = [],
  now = Date.now(),
}) {
  const uncertainty = [...errors];
  const protectedIds = new Map();
  const protect = (release, reason) => {
    if (!release) {
      uncertainty.push(`Missing release: ${reason}`);
      return;
    }
    protectedIds.set(release.id, [...(protectedIds.get(release.id) || []), reason]);
  };
  protect(
    releases.find((release) => release.id === stable?.id && !release.draft && !release.prerelease),
    'current stable'
  );
  protect(
    releases.find((release) => release.tag_name === 'app-preview-channel'),
    'fixed preview channel'
  );
  for (const channel of ['stable', 'preview'])
    protectManifest(channel, manifests[channel], { repository, releases, uncertainty, protect });
  return {
    readOnly: true,
    repository,
    uncertainty,
    releases: releases.map((release) => {
      const reasons = protectedIds.get(release.id) || [];
      const versioned = /^(?:app-)?v\d+\.\d+\.\d+(?:[-+].*)?$/.test(release.tag_name);
      const date = release.published_at || release.created_at;
      return {
        id: release.id,
        tag: release.tag_name,
        draft: release.draft,
        date,
        ageDays: date ? Math.floor((now - Date.parse(date)) / 86400000) : null,
        bytes: (release.assets || []).reduce((sum, asset) => sum + asset.size, 0),
        reasons,
        status: reasons.length
          ? 'protected'
          : uncertainty.length
            ? 'held: incomplete live inventory'
            : versioned || release.draft
              ? 'review candidate only'
              : 'held: unrecognized tag',
      };
    }),
  };
}

export function liveReview(repository) {
  const gh = (args) =>
    execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  repository ||= JSON.parse(gh(['repo', 'view', '--json', 'nameWithOwner'])).nameWithOwner;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('Expected owner/repository');
  const releases = JSON.parse(
    gh(['api', '--paginate', '--slurp', `repos/${repository}/releases?per_page=100`])
  ).flat();
  const errors = [];
  let stable;
  try {
    stable = JSON.parse(gh(['api', `repos/${repository}/releases/latest`]));
  } catch {
    errors.push('Cannot resolve current latest stable release');
  }
  const manifests = {};
  for (const [channel, tag] of [
    ['stable', stable?.tag_name],
    ['preview', 'app-preview-channel'],
  ]) {
    try {
      const release = releases.find((item) => item.tag_name === tag);
      const assets = release?.assets?.filter((asset) => asset.name === 'latest.json') || [];
      if (assets.length !== 1) throw new Error('Missing/ambiguous manifest');
      manifests[channel] = JSON.parse(
        gh([
          'api',
          '-H',
          'Accept: application/octet-stream',
          `repos/${repository}/releases/assets/${assets[0].id}`,
        ])
      );
    } catch {
      errors.push(`Cannot read current ${channel} latest.json`);
    }
  }
  return reviewReleases({ repository, releases, stable, manifests, errors });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    console.log(JSON.stringify(liveReview(process.argv[2]), null, 2));
  } catch (error) {
    console.error(`No release candidates: ${error.message}`);
    process.exitCode = 1;
  }
}
