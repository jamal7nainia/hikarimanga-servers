#!/usr/bin/env node
/**
 * Syncs `baseDownloads` inside `servers.json` using GitHub Releases API stats.
 *
 * Math invariant (zero double-counting, zero sudden drops):
 *   baseDownloads = archivedOffset + currentGitHubDownloadCount
 *
 * `baseDownloads` in `servers.json` stores the real cumulative total downloads known
 * at sync time (archived downloads from deleted/replaced assets + current release asset's
 * downloads). A companion `.downloads-state.json` tracks `archivedOffset`, `lastRawApi`,
 * and `lastAssetId` separately so repeated runs never add the same downloads twice.
 *
 * Usage:
 *   node sync-base-downloads.js           # Fetches GitHub API & updates servers.json
 *   node sync-base-downloads.js --dry-run # Preview changes without writing files
 */

'use strict';

const fs = require('fs');
const path = require('path');

const REPO_API_URL =
  'https://api.github.com/repos/jamal7nainia/Hikari-Manga-Extensions/releases?per_page=100';
const DIR = __dirname;
const SERVERS_PATH = path.join(DIR, 'servers.json');
const STATE_PATH = path.join(DIR, '.downloads-state.json');
const MAX_PAGES = 10;

const isDryRun = process.argv.includes('--dry-run');

function toNonNegInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.floor(num);
}

function normalizeUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '').toLowerCase();
}

function canonicalAssetKey(fileLinkOrUrl, assetName) {
  const cleanName = String(assetName || '').trim().toLowerCase();
  if (cleanName) return cleanName;

  const norm = normalizeUrl(fileLinkOrUrl);
  if (!norm) return null;
  const noQuery = norm.split('?')[0].split('#')[0];
  const lastSlash = noQuery.lastIndexOf('/');
  const fileName = lastSlash >= 0 ? noQuery.slice(lastSlash + 1) : noQuery;
  return fileName || noQuery;
}

function extractNextGitHubLink(linkHeader) {
  if (!linkHeader || typeof linkHeader !== 'string') return null;
  const parts = linkHeader.split(',');
  for (const part of parts) {
    const match = part.match(/<([^>]+)>;\s*rel="next"/i);
    if (match && match[1] && match[1].toLowerCase().startsWith('https://api.github.com/')) {
      return match[1];
    }
  }
  return null;
}

async function fetchAllReleases() {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'HikariManga-BaseDownloadsSync/1.0'
  };
  if (process.env.GITHUB_TOKEN && process.env.GITHUB_TOKEN.trim()) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN.trim()}`;
  }

  const allReleases = [];
  let nextUrl = REPO_API_URL;
  let page = 0;

  while (nextUrl && page < MAX_PAGES) {
    page++;
    const response = await fetch(nextUrl, { headers });
    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      throw new Error(
        `GitHub API HTTP ${response.status} (${response.statusText})${errBody ? ': ' + errBody.slice(0, 200) : ''}`
      );
    }

    const parsed = await response.json();
    if (!Array.isArray(parsed)) {
      throw new Error('Unexpected GitHub API response format (expected JSON array)');
    }
    allReleases.push(...parsed);

    const candidateNext = extractNextGitHubLink(response.headers.get('link'));
    nextUrl = parsed.length >= 100 && candidateNext ? candidateNext : null;
  }

  return allReleases;
}

function buildReleaseIndex(releases) {
  const byUrl = new Map();
  const byTagAndName = new Map();
  const byName = new Map();

  for (const release of releases) {
    const tag = String(release?.tag_name || '').trim().toLowerCase();
    const assets = Array.isArray(release?.assets) ? release.assets : [];

    for (const asset of assets) {
      const rawName = String(asset?.name || '').trim();
      const rawUrl = String(asset?.browser_download_url || '').trim();
      if (!rawName && !rawUrl) continue;

      const entry = {
        id: asset?.id ? Number(asset.id) : null,
        name: rawName,
        downloadCount: toNonNegInt(asset?.download_count),
        size: toNonNegInt(asset?.size),
        url: rawUrl
      };

      const normUrl = normalizeUrl(rawUrl);
      if (normUrl && !byUrl.has(normUrl)) {
        byUrl.set(normUrl, entry);
      }

      const normName = rawName.toLowerCase();
      if (normName) {
        if (tag && !byTagAndName.has(`${tag}/${normName}`)) {
          byTagAndName.set(`${tag}/${normName}`, entry);
        }
        if (!byName.has(normName)) {
          byName.set(normName, entry);
        }
      }
    }
  }

  return { byUrl, byTagAndName, byName };
}

function resolveReleaseAsset(fileLink, index) {
  if (!fileLink) return null;
  const normUrl = normalizeUrl(fileLink);
  if (!normUrl) return null;

  if (index.byUrl.has(normUrl)) return index.byUrl.get(normUrl);

  const cleanNoQuery = normUrl.split('?')[0].split('#')[0];
  const marker = '/releases/download/';
  const markerIdx = cleanNoQuery.indexOf(marker);
  if (markerIdx >= 0) {
    const suffix = cleanNoQuery.slice(markerIdx + marker.length);
    const slashIdx = suffix.indexOf('/');
    if (slashIdx > 0) {
      const tag = suffix.slice(0, slashIdx);
      const name = suffix.slice(suffix.lastIndexOf('/') + 1);
      if (tag && name && index.byTagAndName.has(`${tag}/${name}`)) {
        return index.byTagAndName.get(`${tag}/${name}`);
      }
    }
  }

  const lastSlash = cleanNoQuery.lastIndexOf('/');
  const fileName = lastSlash >= 0 ? cleanNoQuery.slice(lastSlash + 1) : cleanNoQuery;
  return fileName ? index.byName.get(fileName) || null : null;
}

function writeJsonAtomic(filePath, data, { eol = '\n', trailingNewline = false } = {}) {
  let serialized = JSON.stringify(data, null, 2);
  if (eol === '\r\n') {
    serialized = serialized.replace(/\n/g, '\r\n');
  }
  if (trailingNewline) {
    serialized += eol;
  }

  // Round-trip validation before touching the target file
  JSON.parse(serialized);

  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, serialized, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

async function main() {
  if (!fs.existsSync(SERVERS_PATH)) {
    throw new Error(`Missing servers.json at ${SERVERS_PATH}`);
  }

  const rawServersText = fs.readFileSync(SERVERS_PATH, 'utf8');
  const eol = rawServersText.includes('\r\n') ? '\r\n' : '\n';
  const trailingNewline = rawServersText.endsWith('\n');

  const serversJson = JSON.parse(rawServersText);
  if (!serversJson || !Array.isArray(serversJson.data)) {
    throw new Error('Invalid servers.json: expected top-level "data" array');
  }

  let state = { version: 1, assets: {} };
  if (fs.existsSync(STATE_PATH)) {
    try {
      const parsedState = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
      if (parsedState && typeof parsedState === 'object' && parsedState.assets) {
        state = {
          version: parsedState.version || 1,
          assets: { ...parsedState.assets }
        };
      }
    } catch (err) {
      throw new Error(`Corrupt .downloads-state.json (${err.message}). Fix or remove it before syncing.`);
    }
  }

  console.log(`Fetching GitHub releases from ${REPO_API_URL}...`);
  const releases = await fetchAllReleases();
  const releaseIndex = buildReleaseIndex(releases);
  console.log(
    `Loaded ${releases.length} release(s), ${releaseIndex.byName.size} unique asset name(s).`
  );

  let matchedCount = 0;
  let unmatchedCount = 0;
  let replacementsDetected = 0;
  let serversModified = 0;
  const nowIso = new Date().toISOString();

  const prevAssets = { ...state.assets };

  for (const serverObj of serversJson.data) {
    if (!serverObj || typeof serverObj !== 'object') continue;

    const existingJsonBase = toNonNegInt(serverObj.baseDownloads);
    const asset = resolveReleaseAsset(serverObj.fileLink, releaseIndex);
    const assetKey = canonicalAssetKey(serverObj.fileLink, asset?.name);

    if (!assetKey) {
      unmatchedCount++;
      if (serverObj.baseDownloads !== existingJsonBase) {
        serverObj.baseDownloads = existingJsonBase;
        serversModified++;
      }
      continue;
    }

    const prevState = prevAssets[assetKey] || null;
    const currentRaw = asset ? toNonNegInt(asset.downloadCount) : 0;

    if (!asset) {
      unmatchedCount++;
      const fallbackBase = prevState
        ? toNonNegInt(prevState.archivedOffset) + toNonNegInt(prevState.lastRawApi)
        : existingJsonBase;
      if (serverObj.baseDownloads !== fallbackBase || !Object.prototype.hasOwnProperty.call(serverObj, 'baseDownloads')) {
        serverObj.baseDownloads = fallbackBase;
        serversModified++;
      }
      continue;
    }

    matchedCount++;
    const currentAssetId = asset.id || null;

    let newArchivedOffset = 0;
    let wasReplaced = false;

    if (prevState) {
      const prevOffset = toNonNegInt(prevState.archivedOffset);
      const prevRaw = toNonNegInt(prevState.lastRawApi);
      const prevAssetId = prevState.lastAssetId || null;
      const replacedById = Boolean(prevAssetId && currentAssetId && prevAssetId !== currentAssetId);
      const replacedByDrop = currentRaw < prevRaw;

      if (replacedById || replacedByDrop) {
        newArchivedOffset = prevOffset + prevRaw;
        wasReplaced = true;
        replacementsDetected++;
        console.log(
          `[REPLACED] ${serverObj.server} (${assetKey}): prevRaw=${prevRaw} -> newRaw=${currentRaw}, archivedOffset: ${prevOffset} -> ${newArchivedOffset}`
        );
      } else {
        newArchivedOffset = prevOffset;
      }
    } else if (existingJsonBase > 0 && currentRaw < existingJsonBase) {
      // First sync where servers.json already had a higher manual baseDownloads than GitHub API
      newArchivedOffset = existingJsonBase;
    }

    const nextBaseDownloads = newArchivedOffset + currentRaw;

    state.assets[assetKey] = {
      archivedOffset: newArchivedOffset,
      lastRawApi: currentRaw,
      lastAssetId: currentAssetId || prevState?.lastAssetId || null,
      updatedAt: nowIso
    };

    if (serverObj.baseDownloads !== nextBaseDownloads || !Object.prototype.hasOwnProperty.call(serverObj, 'baseDownloads')) {
      serverObj.baseDownloads = nextBaseDownloads;
      serversModified++;
    }

    if (wasReplaced) {
      console.log(`           baseDownloads now = ${nextBaseDownloads}`);
    }
  }

  console.log('');
  console.log('--- Summary ---');
  console.log(`Mode:                 ${isDryRun ? 'DRY RUN (no files modified)' : 'WRITE'}`);
  console.log(`Servers in JSON:      ${serversJson.data.length}`);
  console.log(`Matched on GitHub:    ${matchedCount}`);
  console.log(`Unmatched assets:     ${unmatchedCount}`);
  console.log(`Replacements detected:${replacementsDetected}`);
  console.log(`Servers updated:      ${serversModified}`);

  if (!isDryRun) {
    writeJsonAtomic(STATE_PATH, state, { eol: '\n', trailingNewline: true });
    writeJsonAtomic(SERVERS_PATH, serversJson, { eol, trailingNewline });
    console.log(`Updated ${path.basename(SERVERS_PATH)} and ${path.basename(STATE_PATH)} safely.`);
  }
}

main().catch((err) => {
  console.error(`ERROR: ${err.message}`);
  process.exitCode = 1;
});
