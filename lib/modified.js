'use strict';
/**
 * When a project's files last changed (newest file time), ignoring dependency, build and cache folders.
 * Walking every project is slow on Windows, so it never blocks: the last known times are saved to disk and answered
 * at once, and a background walk (async, so the window never freezes) updates them and tells the page.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const store = require('./store');
const jobs = require('./jobs');

const SKIP = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target', 'obj', 'bin', 'out', 'coverage', '.next', '.nuxt', '.expo', '.gradle', '.idea', '.vs', '.cache', '.turbo', '.svelte-kit', '.parcel-cache', '.wrangler', 'Pods', 'DerivedData']);
const SKIP_FILES = new Set(['Streamline-Play.bat']);
const MAX_ENTRIES = 4000;
const FILE = 'modified.json';
const FRESH_MS = 60 * 1000;

let known = store.read(FILE, {}); // dir -> newest mtime
let lastWalk = 0;
let walking = null;

async function walkNewest(dir) {
  let newest = 0, seen = 0;
  async function walk(d, depth) {
    let ents = [];
    try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    const files = [];
    for (const e of ents) {
      if (++seen > MAX_ENTRIES) break;
      const full = path.join(d, e.name);
      if (e.isDirectory()) { if (!SKIP.has(e.name) && depth < 6) await walk(full, depth + 1); }
      else if (e.isFile() && !SKIP_FILES.has(e.name)) files.push(full);
      if (seen > MAX_ENTRIES) break;
    }
    const times = await Promise.all(files.map(f => fsp.stat(f).then(s => s.mtimeMs, () => 0)));
    for (const m of times) if (m > newest) newest = m;
  }
  await walk(dir, 0);
  return newest;
}

/** Re-walks every saved project in the background. Resolves with the new map. */
function refresh() {
  if (walking) return walking;
  walking = (async () => {
    const next = {};
    for (const p of store.getProjects()) {
      try { next[p.localPath] = await walkNewest(p.localPath); } catch { next[p.localPath] = known[p.localPath] || 0; }
    }
    const changed = JSON.stringify(next) !== JSON.stringify(known);
    known = next;
    lastWalk = Date.now();
    if (changed) {
      try { store.write(FILE, known); } catch { /* best effort */ }
      jobs.bus.emit('modified', {});
    }
    return known;
  })().finally(() => { walking = null; });
  return walking;
}

/** Last known time for a folder (0 when not walked yet). Starts a background walk when the numbers are old. */
function newestChange(dir) {
  if (Date.now() - lastWalk > FRESH_MS && !walking) setImmediate(() => refresh().catch(() => {}));
  return known[dir] || 0;
}

module.exports = { newestChange, refresh };
