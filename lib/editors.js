'use strict';
/** Finds code editors installed on this computer and opens a project in one. The browser only ever sends an editor id. */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { IS_WIN } = require('./util');
const { run } = require('./proc');
const store = require('./store');
const jobs = require('./jobs');

const env = k => process.env[k] || '';
const roots = () => [env('LOCALAPPDATA') && path.join(env('LOCALAPPDATA'), 'Programs'), env('ProgramFiles'), env('ProgramFiles(x86)'), env('LOCALAPPDATA')].filter(Boolean);

// id, label, executable locations (relative to the roots above), command name on PATH, how it opens a project
const KNOWN = [
  { id: 'vscode', label: 'Visual Studio Code', rel: ['Microsoft VS Code/Code.exe'], cmd: 'code' },
  { id: 'vscode-insiders', label: 'VS Code Insiders', rel: ['Microsoft VS Code Insiders/Code - Insiders.exe'], cmd: 'code-insiders' },
  { id: 'cursor', label: 'Cursor', rel: ['cursor/Cursor.exe', 'Cursor/Cursor.exe'], cmd: 'cursor' },
  { id: 'windsurf', label: 'Windsurf', rel: ['Windsurf/Windsurf.exe'], cmd: 'windsurf' },
  { id: 'vscodium', label: 'VSCodium', rel: ['VSCodium/VSCodium.exe'], cmd: 'codium' },
  { id: 'zed', label: 'Zed', rel: ['Zed/Zed.exe', 'Zed Editor/zed.exe'], cmd: 'zed' },
  { id: 'notepadpp', label: 'Notepad++', rel: ['Notepad++/notepad++.exe'], file: true },
  { id: 'sublime', label: 'Sublime Text', rel: ['Sublime Text/sublime_text.exe', 'Sublime Text 3/sublime_text.exe'], cmd: 'subl' },
  { id: 'atom', label: 'Atom', rel: ['atom/atom.exe'] },
  { id: 'vs', label: 'Visual Studio', vswhere: true },
  { id: 'rider', label: 'JetBrains Rider', jetbrains: 'rider64.exe' },
  { id: 'idea', label: 'IntelliJ IDEA', jetbrains: 'idea64.exe' },
  { id: 'pycharm', label: 'PyCharm', jetbrains: 'pycharm64.exe' },
  { id: 'webstorm', label: 'WebStorm', jetbrains: 'webstorm64.exe' },
  { id: 'clion', label: 'CLion', jetbrains: 'clion64.exe' },
  { id: 'androidstudio', label: 'Android Studio', rel: ['Android/Android Studio/bin/studio64.exe'] },
  { id: 'notepad', label: 'Notepad', exe: () => path.join(env('SystemRoot') || 'C:\\Windows', 'notepad.exe'), file: true },
  { id: 'terminal', label: 'Windows Terminal', rel: [], cmd: 'wt', terminal: true }
];

// Each lookup has a sync form (only used if you open an editor before the first scan ever finished) and an async
// form (normal: runs in the background so the window never freezes while programs are being looked for).
function firstExe(stdout) { const l = String(stdout || '').split(/\r?\n/).find(x => /\.exe$/i.test(x.trim())); return l ? l.trim() : null; }
function onPath(cmd) {
  const r = spawnSync(IS_WIN ? 'where' : 'which', [cmd], { encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? firstExe(r.stdout) : null;
}
async function onPathAsync(cmd) {
  const r = await run(IS_WIN ? 'where' : 'which', [cmd], { timeoutMs: 10000 });
  return r.code === 0 ? firstExe(r.out) : null;
}

function findJetBrains(exeName) {
  for (const base of [env('ProgramFiles'), env('LOCALAPPDATA') && path.join(env('LOCALAPPDATA'), 'Programs')].filter(Boolean)) {
    const jb = path.join(base, 'JetBrains');
    let dirs = []; try { dirs = fs.readdirSync(jb); } catch { continue; }
    for (const d of dirs.sort().reverse()) { const f = path.join(jb, d, 'bin', exeName); if (fs.existsSync(f)) return f; }
  }
  return null;
}

const vswherePath = () => path.join(env('ProgramFiles(x86)'), 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
const vsFrom = out => { const p = String(out || '').trim().split(/\r?\n/)[0]; return p && fs.existsSync(p) ? p : null; };
function findVs() {
  if (!fs.existsSync(vswherePath())) return null;
  return vsFrom(spawnSync(vswherePath(), ['-latest', '-property', 'productPath'], { encoding: 'utf8', windowsHide: true }).stdout);
}
async function findVsAsync() {
  if (!fs.existsSync(vswherePath())) return null;
  return vsFrom((await run(vswherePath(), ['-latest', '-property', 'productPath'], { timeoutMs: 15000 })).out);
}

function direct(k) {
  if (k.exe) return k.exe();
  if (k.jetbrains) return findJetBrains(k.jetbrains);
  return (k.rel || []).flatMap(r => roots().map(b => path.join(b, ...r.split('/')))).find(f => fs.existsSync(f)) || null;
}
const entry = (k, exe) => (exe && fs.existsSync(exe) ? { id: k.id, label: k.label, exe, file: !!k.file, terminal: !!k.terminal } : null);

function scanSync() {
  if (!IS_WIN) return [];
  return KNOWN.map(k => entry(k, (k.vswhere ? findVs() : direct(k)) || (k.cmd ? onPath(k.cmd) : null))).filter(Boolean);
}
async function scanAsync() {
  if (!IS_WIN) return [];
  const found = await Promise.all(KNOWN.map(async k => entry(k, (k.vswhere ? await findVsAsync() : direct(k)) || (k.cmd ? await onPathAsync(k.cmd) : null))));
  return found.filter(Boolean);
}

// Found editors are saved, so the Play menu has them the moment Streamline opens.
const FILE = 'editors.json';
const RESCAN_MS = 10 * 60 * 1000;
let cache = (() => { const c = store.read(FILE, null); return c && Array.isArray(c.list) ? c.list : null; })();
let scannedAt = 0;
let scanning = null;

function rescan() {
  if (scanning) return scanning;
  scanning = scanAsync().then(out => {
    const changed = JSON.stringify(out) !== JSON.stringify(cache);
    cache = out; scannedAt = Date.now();
    if (changed) {
      try { store.write(FILE, { at: new Date().toISOString(), list: out }); } catch { /* best effort */ }
      jobs.bus.emit('editors', {});
    }
    return out;
  }).finally(() => { scanning = null; });
  return scanning;
}

/** The editors on this computer (saved list, refreshed in the background). */
function list() {
  if (process.env.STREAMLINE_EDITORS_JSON) return JSON.parse(process.env.STREAMLINE_EDITORS_JSON); // test hook
  if (Date.now() - scannedAt > RESCAN_MS && !scanning) rescan().catch(() => {});
  if (cache) return cache;
  cache = scanSync(); // nothing saved yet and the first scan has not finished
  return cache;
}

/** Same as list(), but on the very first run waits for the background scan instead of scanning synchronously. */
async function listAsync() {
  if (process.env.STREAMLINE_EDITORS_JSON) return list();
  if (cache) return list();
  return rescan();
}

const NOTE_FILES = ['README.md', 'README.txt', 'README', 'package.json', 'index.html', 'main.py', 'app.py'];

/** Opens a project folder in the editor with this id. Returns what was opened. */
function openIn(editorId, dir) {
  const ed = list().find(e => e.id === editorId);
  if (!ed) throw new Error('That program was not found on this computer.');
  let args = [dir], cwd = dir, label = 'folder';
  if (ed.file) { // opens files, not folders
    const f = NOTE_FILES.find(n => fs.existsSync(path.join(dir, n)));
    args = f ? [path.join(dir, f)] : []; label = f || 'editor';
  }
  if (ed.terminal) args = ['-d', dir];
  if (process.env.STREAMLINE_OPEN_LOG) { fs.appendFileSync(process.env.STREAMLINE_OPEN_LOG, `editor:${ed.id}:${args.join(' ')}\n`); return { label }; }
  const child = spawn(ed.exe, args, { cwd, detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', () => {});
  child.unref();
  return { label };
}

module.exports = { list, listAsync, openIn };
