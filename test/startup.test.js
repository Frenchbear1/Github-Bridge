'use strict';
// Fast start: the page gets everything in one quick request from saved data, and slow checks update it afterwards.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-start-'));
const dataDir = path.join(tmp, 'data');
fs.mkdirSync(dataDir);
const proj = path.join(tmp, 'proj'); fs.mkdirSync(proj); fs.writeFileSync(path.join(proj, 'index.html'), '<p>hi</p>');
fs.writeFileSync(path.join(dataDir, 'projects.json'), JSON.stringify([{ id: 'abc123', name: 'proj', url: 'https://github.com/tester/proj.git', localPath: proj, branch: 'main' }]));
fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ projectsRoot: tmp }));
// A slow, signed-out GitHub CLI, while the saved result still says "signed in".
const slowGh = path.join(tmp, 'slowgh.js');
fs.writeFileSync(slowGh, "setTimeout(() => { console.error('You are not logged into any GitHub hosts.'); process.exit(1); }, 1500);");
const ghCmd = path.join(tmp, process.platform === 'win32' ? 'gh.cmd' : 'gh');
fs.writeFileSync(ghCmd, process.platform === 'win32' ? `@node "${slowGh}" %*` : `#!/bin/sh\nexec node "${slowGh}" "$@"\n`, { mode: 0o755 });
fs.writeFileSync(path.join(dataDir, 'auth.json'), JSON.stringify({ at: new Date().toISOString(), value: { ghFound: true, signedIn: true, user: 'tester' } }));

const PORT = 4900 + Math.floor(Math.random() * 90);
const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
  env: { ...process.env, PORT: String(PORT), STREAMLINE_DATA: dataDir, STREAMLINE_GH: ghCmd, STREAMLINE_EDITORS_JSON: '[]' }, stdio: ['ignore', 'pipe', 'inherit']
});
after(() => server.kill());
const ready = new Promise(r => server.stdout.once('data', r));
const get = p => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: PORT, path: p, headers: { Host: `127.0.0.1:${PORT}` } }, res => {
    let b = ''; res.on('data', d => { b += d; }); res.on('end', () => resolve(JSON.parse(b)));
  }).on('error', reject);
});

test('boot answers at once from the saved sign-in, then corrects it in the background', async () => {
  await ready;
  const events = [];
  const es = http.get({ host: '127.0.0.1', port: PORT, path: '/api/events', headers: { Host: `127.0.0.1:${PORT}` } }, res => res.on('data', d => events.push(String(d))));
  const t = Date.now();
  const b = await get('/api/boot');
  assert.ok(Date.now() - t < 1000, 'boot must not wait for GitHub');
  assert.equal(b.state.auth.user, 'tester');
  assert.equal(b.state.projects[0].name, 'proj');
  assert.equal(b.plans.abc123.kind, 'html');
  assert.ok(Array.isArray(b.jobs) && b.health && b.links && Array.isArray(b.editors));
  for (let i = 0; i < 40 && !events.join('').includes('event: auth'); i++) await new Promise(r => setTimeout(r, 100));
  es.destroy();
  assert.match(events.join(''), /event: auth\ndata: \{"ghFound":true,"signedIn":false/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'auth.json'), 'utf8')).value.signedIn, false, 'the new result is saved');
});

test('file times are walked in the background and saved', async () => {
  for (let i = 0; i < 30 && !fs.existsSync(path.join(dataDir, 'modified.json')); i++) await new Promise(r => setTimeout(r, 100));
  const m = await get('/api/modified');
  assert.ok(m.modified.abc123 > 0);
});
