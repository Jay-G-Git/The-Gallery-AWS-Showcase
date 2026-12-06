// Web server: scan page, Cognito sign-in, and the page's API calls.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cookieSession = require('cookie-session');
const { Piscina } = require('piscina');
const auth = require('./auth');

const PORT = Number(process.env.PORT || 8080);
const ROOT = path.join(__dirname, '..');
const GAS_DIR = process.env.GAS_DIR || path.join(ROOT, 'gas');

// The functions the scan page calls. Nothing else in the script can be reached from the web.
const PAGE_FUNCTIONS = new Set((process.env.PAGE_FUNCTIONS || 'inventorySearch,saveBuy').split(','));

const pool = new Piscina({
  filename: path.join(__dirname, 'runtime', 'run-worker.js'),
  maxThreads: Number(process.env.WORKERS || 4),
  idleTimeout: 10 * 60 * 1000,
  workerData: { lockBuffer: new SharedArrayBuffer(4) },
});

const log = (o) => process.stdout.write(JSON.stringify({ time: new Date().toISOString(), ...o }) + '\n');

const page = (() => {
  const html = fs.readFileSync(path.join(GAS_DIR, 'ScanPage.html'), 'utf8');
  return html.replace('<head>', '<head>\n<title>The Gallery - Scan</title>\n<script src="/gas-bridge.js"></script>');
})();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

app.get('/healthz', (req, res) => res.json({ ok: true }));

// Only CloudFront may talk to the app: it adds a secret header the load balancer can't be reached without.
// It also marks the request as HTTPS (the viewer's connection to CloudFront is HTTPS-only).
app.use((req, res, next) => {
  const want = process.env.ORIGIN_VERIFY;
  if (!want) return next();
  const got = req.get('x-origin-verify') || '';
  if (got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) return res.status(403).send('Forbidden');
  req.headers['x-forwarded-proto'] = 'https';
  return next();
});

app.use(cookieSession({
  name: 'gallery',
  keys: [process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex')],
  maxAge: 12 * 60 * 60 * 1000,
  httpOnly: true, sameSite: 'lax', secure: !!process.env.ORIGIN_VERIFY,
}));

auth.routes(app, log);
app.use(express.static(path.join(ROOT, 'public'), { index: false, maxAge: '1h' }));

app.get('/', auth.requireUser, (req, res) => {
  res.set('Cache-Control', 'no-store').type('html').send(page);
});

app.post('/api/:fn', auth.requireUser, express.json({ limit: '40mb' }), async (req, res) => {
  const fn = req.params.fn;
  if (!PAGE_FUNCTIONS.has(fn)) return res.status(404).json({ error: 'Unknown function ' + fn });
  if (req.get('x-gallery-call') !== '1') return res.status(400).json({ error: 'Bad request' });   // CSRF: needs the page's header
  const args = Array.isArray(req.body && req.body.args) ? req.body.args : [];
  const user = req.session.user;
  const out = await pool.run({ fn, args, user });
  log({ type: 'call', fn, ok: out.ok, ms: out.ms, user: user && user.email, error: out.ok ? undefined : out.error,
        logs: out.logs && out.logs.length ? out.logs.slice(-20) : undefined });
  if (!out.ok) return res.status(500).json({ error: out.error });
  return res.json({ result: out.result });
});

app.use((err, req, res, next) => {   // eslint-disable-line no-unused-vars
  log({ type: 'error', path: req.path, error: String(err && err.message || err) });
  res.status(err.status || 500).json({ error: err.expose ? err.message : 'Server error' });
});

auth.init().then(() => {
  const server = app.listen(PORT, () => log({ type: 'start', port: PORT, ai: process.env.AI_PROVIDER || 'anthropic' }));
  server.keepAliveTimeout = 65000;   // longer than the load balancer's, so it never reuses a closed connection
  server.headersTimeout = 66000;
  server.requestTimeout = 0;         // AI grading can take a couple of minutes
  const stop = () => server.close(() => pool.destroy().then(() => process.exit(0)));
  process.on('SIGTERM', stop);
}).catch((err) => { log({ type: 'fatal', error: String(err.stack || err) }); process.exit(1); });
