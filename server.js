'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const store = require('./lib/store');
const jobs = require('./lib/jobs');
const repo = require('./lib/repo');
const clone = require('./lib/clone');
const upload = require('./lib/upload');
const sync = require('./lib/sync');
const syncfix = require('./lib/syncfix');
const links = require('./lib/links');
const share = require('./lib/share');
const auth = require('./lib/auth');
const picker = require('./lib/picker');
const launch = require('./lib/launch');
const custom = require('./lib/custom');
const health = require('./lib/health');
const editors = require('./lib/editors');
const modified = require('./lib/modified');
const { buildPrompt } = require('./lib/prompt');
const { openUrl, openFolderWindow } = require('./lib/open');
const { DEFAULTS } = require('./lib/exclusions');
const { webUrlFromRemote } = require('./lib/util');
const { gitExe, ghExe, run, git: gitRun } = require('./lib/proc');
const { IS_WIN } = require('./lib/util');
const pkg = require('./package.json');

let PORT = Number(process.env.PORT) || 4545;
const HOST = '127.0.0.1'; // loopback only: never reachable from the network
const PUBLIC = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png' };

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > 1024 * 1024) { reject(new HttpError(413, 'Request too large.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new HttpError(400, 'Invalid JSON.')); }
    });
    req.on('error', reject);
  });
}

// Blocks DNS-rebinding and cross-site requests from other web pages against this local server.
function guard(req) {
  const host = String(req.headers.host || '').toLowerCase();
  const okHosts = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
  if (!okHosts.includes(host)) throw new HttpError(403, 'Forbidden host.');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    if (req.headers['x-streamline'] !== '1') throw new HttpError(403, 'Missing request header.');
    const origin = req.headers.origin;
    if (origin && !okHosts.map(h => 'http://' + h).includes(origin.toLowerCase())) throw new HttpError(403, 'Forbidden origin.');
  }
}

function findProject(id) {
  const p = store.getProjects().find(x => x.id === id);
  if (!p) throw new HttpError(404, 'Saved project not found.');
  return p;
}

function openFolder(dir) {
  if (!fs.existsSync(dir)) throw new HttpError(404, 'Folder not found.');
  openFolderWindow(dir);
}

function validSettings(b) {
  const out = {};
  if (b.projectsRoot !== undefined) out.projectsRoot = String(b.projectsRoot).trim();
  if (b.syncScript !== undefined) out.syncScript = String(b.syncScript).trim();
  if (b.syncOwner !== undefined) {
    const o = String(b.syncOwner).trim();
    if (o && !/^[A-Za-z0-9-]+$/.test(o)) throw new HttpError(400, 'GitHub account names use letters, numbers and dashes only.');
    out.syncOwner = o;
  }
  if (b.syncExcluded !== undefined) {
    if (!Array.isArray(b.syncExcluded)) throw new HttpError(400, 'syncExcluded must be a list.');
    out.syncExcluded = b.syncExcluded.map(x => String(x).trim()).filter(Boolean).slice(0, 500);
  }
  if (b.syncParallel !== undefined) {
    const n = Number(b.syncParallel);
    if (!Number.isInteger(n) || n < 1 || n > 16) throw new HttpError(400, 'Projects at a time must be between 1 and 16.');
    out.syncParallel = n;
  }
  if (b.maxFileMB !== undefined) {
    const n = Number(b.maxFileMB);
    if (!Number.isFinite(n) || n < 1 || n > 100) throw new HttpError(400, 'Max file size must be between 1 and 100 MB.');
    out.maxFileMB = n;
  }
  if (b.customExclusions !== undefined) {
    if (!Array.isArray(b.customExclusions)) throw new HttpError(400, 'customExclusions must be a list.');
    out.customExclusions = b.customExclusions.map(s => String(s).trim()).filter(Boolean).slice(0, 200);
  }
  if (b.disabledDefaults !== undefined) {
    if (!Array.isArray(b.disabledDefaults)) throw new HttpError(400, 'disabledDefaults must be a list.');
    const valid = new Set(DEFAULTS.filter(d => !d.locked).map(d => d.id));
    out.disabledDefaults = b.disabledDefaults.filter(id => valid.has(id));
  }
  return out;
}

// git's version never changes while Streamline runs, so it is asked once.
let gitInfo = null;
async function gitStatus() {
  if (gitInfo) return gitInfo;
  const g = await run(gitExe(), ['--version']);
  const info = { found: g.code === 0, version: g.out };
  if (info.found) gitInfo = info;
  return info;
}

// Answers from what is already known (saved sign-in, saved file times), so it is instant; slow checks run behind it.
async function buildState() {
  const settings = store.getSettings();
  const [a, g] = await Promise.all([auth.status(false), gitStatus()]);
  return {
    version: pkg.version,
    platform: process.platform,
    settings,
    defaults: DEFAULTS.map(({ id, glob, why, locked }) => ({ id, glob, why, locked: !!locked })),
    projects: store.getProjects().map(p => { const exists = fs.existsSync(p.localPath); return { ...p, exists, modified: exists ? modified.newestChange(p.localPath) : 0 }; }),
    auth: a,
    git: g,
    syncConfig: (() => { const c = sync.loadConfig(); return { owner: c.owner, excluded: c.excludedList, parallel: c.parallel }; })(),
    lastSync: store.read('sync-last.json', null),
    syncRunning: !!jobs.runningOfType('sync')
  };
}

function playPlans() {
  const plans = {}, running = {}, raw = {};
  for (const p of store.getProjects()) {
    raw[p.id] = launch.detect(p);
    plans[p.id] = launch.summary(raw[p.id]);
    const j = launch.runningJob(p.id);
    if (j) running[p.id] = j.id;
  }
  return { plans, running, raw };
}

const routes = {
  'GET /api/links': async ({ url }) => links.status(url && url.searchParams && url.searchParams.get('refresh') === '1'),
  'POST /api/share/show': async ({ body }) => {
    const f = share.checkShareFile(body.file);
    if (body.open) openUrl(f); else openFolder(path.dirname(f));
    return { ok: true };
  },
  'GET /api/ping': async () => ({ app: 'streamline', version: pkg.version }),
  'GET /api/state': async () => buildState(),
  // Everything the page needs to draw, in one request (instead of state, play, health, links and editors one after another).
  'GET /api/boot': async () => {
    const [st, eds] = await Promise.all([buildState(), editors.listAsync()]);
    const plans = playPlans();
    return {
      state: st,
      plans: plans.plans, running: plans.running,
      health: health.status(plans.raw),
      links: links.status(false),
      editors: eds.map(({ id, label }) => ({ id, label })),
      jobs: jobs.list()
    };
  },
  'GET /api/modified': async () => {
    const out = {};
    for (const p of store.getProjects()) out[p.id] = modified.newestChange(p.localPath);
    return { modified: out };
  },
  'GET /api/auth': async () => auth.status(true),
  'POST /api/auth/login': async () => ({ jobId: auth.startLogin() }),

  'PUT /api/settings': async ({ body }) => ({ settings: store.saveSettings(validSettings(body)) }),

  'GET /api/jobs': async () => ({ jobs: jobs.list() }),
  'POST /api/jobs/clear': async () => { jobs.clearFinished(); return { ok: true }; },

  'POST /api/clone': async ({ body }) => ({ jobId: clone.startClone({ url: body.url, parent: body.parent }) }),

  'POST /api/projects': async ({ body }) => {
    const dir = path.resolve(String(body.localPath || ''));
    if (!body.localPath || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new HttpError(400, 'Folder not found.');
    const info = await repo.repoInfo(dir);
    if (!info) throw new HttpError(400, 'That folder is not the root of a Git repository.');
    return { project: repo.upsertProject({ name: path.basename(dir), url: info.url, localPath: dir, branch: info.branch }) };
  },
  'POST /api/projects/scan': async ({ body }) => {
    const root = path.resolve(String(body.root || store.getSettings().projectsRoot || ''));
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new HttpError(400, 'Projects folder not found. Set it in Settings.');
    return repo.scanFolder(root);
  },

  'POST /api/pick': async ({ body }) => {
    const kind = body.kind === 'files' ? 'files' : 'folder';
    return { paths: await picker.pick(kind, { start: body.start, title: body.title }) };
  },

  'POST /api/upload/preview': async ({ body }) => upload.preview({ project: findProject(body.projectId), items: body.items, subfolder: body.subfolder }),
  'POST /api/upload': async ({ body }) => {
    const project = findProject(body.projectId);
    if (!Array.isArray(body.items) || !body.items.length) throw new HttpError(400, 'Add at least one file or folder.');
    return { jobId: upload.startUpload({ project, items: body.items, subfolder: body.subfolder, message: body.message }) };
  },

  'GET /api/play': async () => { const { plans, running } = playPlans(); return { plans, running }; },

  'GET /api/editors': async () => ({ editors: (await editors.listAsync()).map(({ id, label }) => ({ id, label })) }),
  'GET /api/health': async () => health.status(),
  'POST /api/health/ignore': async ({ body }) => { findProject(String(body.id)); return health.setIgnored(String(body.id), !!body.ignored); },
  'POST /api/health/run': async ({ body }) => ({ jobId: health.startCheck(Array.isArray(body.projectIds) ? body.projectIds.map(String) : null) }),
  'GET /api/health/prompt': async () => health.fixPrompt(),
  'POST /api/health/fix/check': async ({ body }) => health.applyReply(String(body.reply || ''), false),
  'POST /api/health/fix/save': async ({ body }) => {
    const r = health.applyReply(String(body.reply || ''), true);
    // The app finishes the job: re-test whatever was just fixed.
    if (r.saved && r.saved.length) r.jobId = health.startCheck(r.saved);
    return r;
  },

  'POST /api/quit': async () => {
    // Lets you stop the app from the browser (or Stop-Streamline.vbs) without any console window.
    setTimeout(() => process.exit(0), 150);
    return { ok: true };
  },

  'POST /api/sync': async () => ({ jobId: sync.startSync() }),
  'POST /api/sync/retry': async ({ body }) => {
    if (jobs.runningOfType('sync')) throw new HttpError(409, 'Wait for the update to finish.');
    return { result: await sync.retryOne(String(body.name || '')) };
  },
  'POST /api/sync/fix': async ({ body }) => {
    if (jobs.runningOfType('sync')) throw new HttpError(409, 'Wait for the update to finish.');
    return syncfix.fix({ name: String(body.name || ''), action: String(body.action || ''), paths: body.paths, branch: body.branch });
  },
  'POST /api/sync/reveal': async ({ body }) => {
    const root = sync.loadConfig().root;
    const name = String(body.name || '');
    if (!/^[A-Za-z0-9_.-]+$/.test(name) || name === '.' || name === '..') throw new HttpError(400, 'Unknown project.');
    const dir = body.setAside ? path.join(root, syncfix.SET_ASIDE, name) : path.join(root, name);
    openFolder(dir);
    return { ok: true };
  }
};

async function handleApi(req, res, url) {
  const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req);
  const key = `${req.method} ${url.pathname}`;
  if (routes[key]) return send(res, 200, await routes[key]({ body, url }));

  let m;
  if ((m = url.pathname.match(/^\/api\/projects\/([a-f0-9]+)$/)) && req.method === 'DELETE') {
    return send(res, 200, { removed: repo.removeProject(m[1]) });
  }
  if ((m = url.pathname.match(/^\/api\/projects\/([a-f0-9]+)\/pull$/)) && req.method === 'POST') {
    return send(res, 200, { jobId: clone.startPull(findProject(m[1])) });
  }
  if ((m = url.pathname.match(/^\/api\/projects\/([a-f0-9]+)\/prompt$/)) && req.method === 'POST') {
    const f = body.failure || {};
    const failure = { problem: String(f.problem || '').slice(0, 600), output: (Array.isArray(f.output) ? f.output : []).slice(-40).map(l => String(l).slice(0, 400)) };
    return send(res, 200, await buildPrompt(findProject(m[1]), failure));
  }
  if ((m = url.pathname.match(/^\/api\/projects\/([a-f0-9]+)\/prompt$/)) && req.method === 'GET') {
    return send(res, 200, await buildPrompt(findProject(m[1])));
  }
  if ((m = url.pathname.match(/^\/api\/projects\/([a-f0-9]+)\/custom\/(check|save)$/)) && req.method === 'POST') {
    const project = findProject(m[1]);
    const v = custom.validate(project, String(body.reply || ''));
    if (!v.ok) return send(res, 200, { ok: false, errors: v.errors, warnings: v.warnings, cannotRun: v.cannotRun || null, questions: v.questions || [] });
    const preview = launch.previewCustom(project, v.config);
    if (m[2] === 'save') { custom.save(project.id, v.config); health.forget(project.id); }
    return send(res, 200, { ok: true, saved: m[2] === 'save', warnings: v.warnings, config: v.config, ...preview });
  }
  if ((m = url.pathname.match(/^\/api\/projects\/([a-f0-9]+)\/custom$/)) && req.method === 'DELETE') {
    findProject(m[1]);
    health.forget(m[1]);
    return send(res, 200, { removed: custom.remove(m[1]) });
  }
  if ((m = url.pathname.match(/^\/api\/projects\/([a-f0-9]+)\/play$/)) && req.method === 'POST') {
    const project = findProject(m[1]);
    const via = String(body.via || links.targetOf(project.id));
    if (via === 'local') return send(res, 200, { jobId: launch.start(project) });
    if (!['homepage', 'pages', 'release', 'release-page'].includes(via)) throw new HttpError(400, 'Unknown Play choice.');
    return send(res, 200, { jobId: links.play(project, via, launch) });
  }
  if ((m = url.pathname.match(/^\/api\/projects\/([a-f0-9]+)\/share$/)) && req.method === 'GET') {
    return send(res, 200, share.options(findProject(m[1])));
  }
  if ((m = url.pathname.match(/^\/api\/projects\/([a-f0-9]+)\/share\/prompt$/)) && req.method === 'POST') {
    const project = findProject(m[1]);
    const items = Array.isArray(body.items) ? body.items.map(String) : [];
    const out = await share.buildPrompt(project, { items, device: String(body.device || 'windows'), note: String(body.note || '') });
    if (out.zip && body.makeZip !== false) out.zipJobId = share.startZip(project).jobId;
    return send(res, 200, out);
  }
  if ((m = url.pathname.match(/^\/api\/projects\/([a-f0-9]+)\/share\/page$/)) && req.method === 'POST') {
    try { return send(res, 200, share.savePage(findProject(m[1]), body.reply)); }
    catch (e) { throw new HttpError(400, e.message); }
  }
  if ((m = url.pathname.match(/^\/api\/projects\/([a-f0-9]+)\/share\/zip$/)) && req.method === 'POST') {
    return send(res, 200, share.startZip(findProject(m[1])));
  }
  if ((m = url.pathname.match(/^\/api\/projects\/([a-f0-9]+)\/play-target$/)) && req.method === 'POST') {
    findProject(m[1]);
    return send(res, 200, { targets: links.setTarget(m[1], String(body.target || 'local')) });
  }
  if ((m = url.pathname.match(/^\/api\/projects\/([a-f0-9]+)\/stop$/)) && req.method === 'POST') {
    return send(res, 200, { stopped: launch.stop(findProject(m[1])) });
  }
  if ((m = url.pathname.match(/^\/api\/projects\/([a-f0-9]+)\/open$/)) && req.method === 'POST') {
    const project = findProject(m[1]);
    if (body.github) {
      const r = await gitRun(project.localPath, ['remote', 'get-url', 'origin']);
      const web = webUrlFromRemote(r.out);
      if (!web) throw new HttpError(400, 'This project has no GitHub remote called "origin".');
      openUrl(web);
      return send(res, 200, { ok: true, url: web });
    }
    if (body.editor) return send(res, 200, { ok: true, ...editors.openIn(String(body.editor), project.localPath) });
    openFolder(project.localPath);
    return send(res, 200, { ok: true });
  }
  if ((m = url.pathname.match(/^\/api\/jobs\/([a-f0-9]+)\/lines$/)) && req.method === 'GET') {
    const lines = jobs.lines(m[1]);
    if (!lines) throw new HttpError(404, 'Job not found.');
    return send(res, 200, { lines });
  }
  if ((m = url.pathname.match(/^\/api\/jobs\/([a-f0-9]+)\/cancel$/)) && req.method === 'POST') {
    return send(res, 200, { cancelled: jobs.cancel(m[1]) });
  }
  throw new HttpError(404, 'Not found.');
}

// Closing the browser tab quits Streamline (when started with --autoquit, which the launchers do).
// Every open tab holds one event stream; when the last one has been gone for a grace period (so a reload or a
// quick reopen keeps it alive) and nothing is running, the server exits.
const streams = new Set();
function watchForClose() {
  const grace = Number(process.env.STREAMLINE_AUTOQUIT_GRACE_MS) || 12000;
  const firstGrace = Number(process.env.STREAMLINE_AUTOQUIT_FIRST_MS) || 120000;
  let everConnected = false, emptySince = Date.now(), last = Date.now();
  setInterval(() => {
    const now = Date.now();
    const resumed = now - last > 6000; // the computer slept; give the tab time to reconnect
    last = now;
    if (streams.size) { everConnected = true; emptySince = now; return; }
    if (resumed) emptySince = now;
    if (jobs.list().some(j => j.status === 'running' || j.live)) { emptySince = now; return; } // something is still running
    if (now - emptySince >= (everConnected ? grace : firstGrace)) { console.log('Browser tab closed. Streamline is stopping.'); process.exit(0); }
  }, 1000).unref();
}

function handleEvents(req, res) {
  streams.add(res);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  res.write('retry: 2000\n\n');
  const onJob = j => res.write(`event: job\ndata: ${JSON.stringify(j)}\n\n`);
  const onLine = l => res.write(`event: line\ndata: ${JSON.stringify(l)}\n\n`);
  const onCleared = () => res.write('event: cleared\ndata: {}\n\n');
  const onLinks = d => res.write(`event: links\ndata: ${JSON.stringify(d)}\n\n`);
  // Background checks that finished after the page was drawn: sign-in, file times, installed editors.
  const onAuth = d => res.write(`event: auth\ndata: ${JSON.stringify(d)}\n\n`);
  const onModified = () => res.write('event: modified\ndata: {}\n\n');
  const onEditors = () => res.write('event: editors\ndata: {}\n\n');
  jobs.bus.on('job', onJob); jobs.bus.on('line', onLine); jobs.bus.on('cleared', onCleared); jobs.bus.on('links', onLinks);
  jobs.bus.on('auth', onAuth); jobs.bus.on('modified', onModified); jobs.bus.on('editors', onEditors);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { streams.delete(res); clearInterval(ping); jobs.bus.off('job', onJob); jobs.bus.off('line', onLine); jobs.bus.off('cleared', onCleared); jobs.bus.off('links', onLinks); jobs.bus.off('auth', onAuth); jobs.bus.off('modified', onModified); jobs.bus.off('editors', onEditors); });
}

function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found');
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'"
  });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    guard(req);
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === '/api/events') return handleEvents(req, res);
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return serveStatic(req, res, url);
  } catch (e) {
    // Validation problems (bad URL, missing folder, ...) are reported as 400; HttpError carries its own status.
    const status = e.status || 400;
    if (!e.status) console.error('[streamline]', e.message);
    if (!res.headersSent) send(res, status, { error: e.message || 'Something went wrong.' });
    else res.end();
  }
});

function openBrowser(port) { openUrl(`http://127.0.0.1:${port}/`); }

// Is the program on this port really Streamline? (A project's dev server could be sitting on it.)
function isStreamline(port) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/ping', headers: { Host: `127.0.0.1:${port}` }, timeout: 1500 }, res => {
      let b = ''; res.on('data', d => { b += d; }); res.on('end', () => { try { resolve(JSON.parse(b).app === 'streamline'); } catch { resolve(false); } });
    });
    req.on('error', () => resolve(false)); req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}
let portTries = 0;

server.on('error', async e => {
  if (e.code === 'EADDRINUSE') {
    if (await isStreamline(PORT)) {
      console.log(`Streamline is already running on port ${PORT}.`);
      if (process.argv.includes('--open')) openBrowser(PORT);
      return process.exit(0);
    }
    if (++portTries <= 30) {
      console.log(`Port ${PORT} is used by another program; trying ${PORT + 1}.`);
      PORT += 1;
      process.env.PORT = String(PORT);
      return server.listen(PORT, HOST);
    }
  }
  console.error(e);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  if (process.argv.includes('--autoquit')) watchForClose();
  // Warm up the slow checks right away (in the background) so they are done or nearly done when the page asks.
  setImmediate(() => { auth.status(false).catch(() => {}); modified.refresh().catch(() => {}); editors.listAsync().catch(() => {}); });
  console.log(`Streamline ${pkg.version} running at http://127.0.0.1:${PORT}/  (git: ${gitExe()}, gh: ${ghExe()})`);
  if (process.argv.includes('--open')) openBrowser(PORT);
});
