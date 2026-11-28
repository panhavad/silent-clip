import express from 'express';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, DATA_DIR, CLIPS_DIR, userSettings, applySettings, newAccountState, serverWatchAllowed, accessExpired, adminContact, EXPIRED_MESSAGE } from './db.js';
import {
  loadUser, requireUser, destroySession, hashPassword, verifyPassword, signIn,
  googleConfigured, googleStart, googleCallback,
} from './auth.js';
import { masterPlaylist, mediaPlaylist } from './twitch.js';
import { router as publisher, startScheduler, planUser, stopStartingPosts, serverPostsRunning } from './publisher.js';
import { router as socialRouter, startSessionKeepAlive } from './social/index.js';
import { startSessionKeepers } from './social/keeper.js';
import { closeAllSessions } from './social/browser.js';
import { router as extensionRouter, startExtensionSweeper, extPostsRunning } from './extension.js';
import { router as admin } from './admin.js';
import { router as backup } from './backup.js';
import { router as serverWatchRouter, startServerWatchers, syncUser, shutdownServerWatchers } from './watch/manager.js';
import { sanitizeMeta, insertClip, enforceStorageLimit, removeClip, storageUsage, PUBLISHED_TTL_MS, startClipJanitor } from './store.js';
import { buildInfo } from './version.js';
import { startRunState, markEnded, runDiagnostics } from './runstate.js';
import { getCam, updateCam } from './cams.js';
import { assetsVersion, sendPage, versionedAssets, htmlPages } from './assets.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8080);
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 300);

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');

// `assets` is the fingerprint of the app code; open tabs compare it with the code they run to update themselves.
app.get('/healthz', (req, res) => res.set('Cache-Control', 'no-store').json({
  ok: true, ...buildInfo, assets: assetsVersion(), ...(req.query.diag !== undefined ? { diag: runDiagnostics() } : {}),
}));

app.use(express.json({ limit: '1mb' }));
app.use(loadUser);
// API answers are always live data; routes that may be cached (thumbnails) set their own header.
app.use('/api', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// Static assets (no build step) + client-side ffmpeg.wasm served from node_modules.
const nm = (p) => path.join(ROOT, 'node_modules', p);
const vendorOpts = { maxAge: '7d', immutable: true };
app.use('/vendor/ffmpeg', express.static(nm('@ffmpeg/ffmpeg/dist/esm'), vendorOpts));
app.use('/vendor/ffmpeg-util', express.static(nm('@ffmpeg/util/dist/esm'), vendorOpts));
app.use('/vendor/ffmpeg-core', express.static(nm('@ffmpeg/core/dist/esm'), vendorOpts));
app.use('/vendor/transformers', express.static(nm('@huggingface/transformers/dist'), vendorOpts));
app.use('/vendor/ort', express.static(nm('onnxruntime-web/dist'), vendorOpts));
// "/" is the product page and "/app" is the app; each address always returns the same page, so a cached
// landing page can never stand in for the app (or the other way round).
// Pages are never cached and load their code from /v/<fingerprint>/, so a release reaches every browser at once.
app.get('/', (req, res) => (req.user ? res.redirect(302, '/app') : sendPage(res, 'landing.html')));
app.get(['/app', '/app/', '/index.html'], (req, res) => {
  if (!req.user) return res.redirect(302, '/');
  if (req.path !== '/app') return res.redirect(302, '/app');
  sendPage(res, 'index.html');
});
app.use('/v/:v', versionedAssets);
app.get(/^\/[\w-]+(\.html)?$/, htmlPages);
// Unversioned paths still work (bookmarks, old tabs) but always revalidate.
app.use(express.static(path.join(ROOT, 'public'), { index: false, setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));

// ---------- config / auth ----------
app.get('/api/config', (_req, res) => {
  res.json({
    googleLogin: googleConfigured(),
    allowRegistration: process.env.ALLOW_REGISTRATION !== 'false',
    build: buildInfo,
  });
});

app.get('/auth/google', googleStart);
app.get('/auth/google/callback', googleCallback);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
app.post('/api/auth/register', (req, res) => {
  if (process.env.ALLOW_REGISTRATION === 'false') return res.status(403).json({ error: 'Registration is disabled' });
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const name = String(req.body.name || '').trim() || email.split('@')[0];
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) return res.status(409).json({ error: 'Email already registered' });
  const { role, status } = newAccountState(email);
  const r = db.prepare('INSERT INTO users (email, name, password_hash, role, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(email, name, hashPassword(password), role, status, Date.now());
  const err = signIn(res, db.prepare('SELECT * FROM users WHERE id = ?').get(Number(r.lastInsertRowid)));
  if (err) return res.status(202).json({ pending: true, message: 'Account created. ' + err });
  res.json({ ok: true });
});

app.post('/api/auth/login', (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !verifyPassword(String(req.body.password || ''), user.password_hash)) {
    return res.status(401).json({ error: 'Wrong email or password' });
  }
  const err = signIn(res, user);
  if (err) return res.status(403).json({ error: err });
  res.json({ ok: true });
});

app.post('/api/auth/logout', (req, res) => { destroySession(req, res); res.json({ ok: true }); });

// The Chrome extension authenticates with its own token, so its API sits before the session check.
app.use(extensionRouter);
app.use('/api', requireUser);
// Expired access: the user can still sign in and look around, but nothing can be changed, downloaded or run.
const EXPIRED_GET_BLOCKED = [/^\/clips\/[^/]+\/(download|source)$/, /^\/backup$/];
const EXPIRED_ALLOWED = [['POST', /^\/watch\/heartbeat$/], ['DELETE', /^\/browser\/[^/]+$/]];
app.use('/api', (req, res, next) => {
  if (!accessExpired(req.user)) return next();
  const allowed = req.method === 'GET' ? !EXPIRED_GET_BLOCKED.some((re) => re.test(req.path))
    : EXPIRED_ALLOWED.some(([m, re]) => m === req.method && re.test(req.path));
  if (allowed) return next();
  res.status(403).json({ error: EXPIRED_MESSAGE, code: 'expired', contact: adminContact() });
});
// Social accounts (logged-in browser sessions + live viewer), publishing queue and auto-publish schedule.
app.use(socialRouter);
app.use(publisher);
app.use('/api/admin', admin);
app.use(backup);
app.use(serverWatchRouter);

app.get('/api/me', (req, res) => {
  const u = req.user;
  res.json({
    id: u.id, email: u.email, name: u.name, avatar: u.avatar, google: Boolean(u.google_id), role: u.role, serverWatch: serverWatchAllowed(u), settings: userSettings(u),
    expiresAt: u.role === 'admin' ? null : u.expires_at || null, expired: accessExpired(u), contact: accessExpired(u) ? adminContact() : null,
    tourSeen: Boolean(u.tour_seen_at),
  });
});

// The welcome tour was finished or skipped: don't open it on its own again (the ? button still replays it).
app.post('/api/me/tour', (req, res) => {
  db.prepare('UPDATE users SET tour_seen_at = ? WHERE id = ?').run(Date.now(), req.user.id);
  res.json({ ok: true });
});

app.put('/api/settings', (req, res) => {
  const next = applySettings(req.user, req.body);
  res.json(next);
});

// ---------- streamers ----------
export function parseTwitchLogin(input) {
  let s = String(input || '').trim();
  const m = s.match(/twitch\.tv\/(?:popout\/)?([A-Za-z0-9_]{2,25})/i);
  if (m) s = m[1];
  s = s.replace(/^@/, '').toLowerCase();
  return /^[a-z0-9_]{2,25}$/.test(s) && !['videos', 'directory', 'settings', 'p', 'search'].includes(s) ? s : null;
}

const streamerRow = (r) => ({ id: r.id, login: r.login, displayName: r.display_name || r.login, avatar: r.avatar, enabled: Boolean(r.enabled), url: `https://www.twitch.tv/${r.login}` });

app.get('/api/streamers', (req, res) => {
  res.json(db.prepare('SELECT * FROM streamers WHERE user_id = ? ORDER BY created_at').all(req.user.id).map(streamerRow));
});

app.post('/api/streamers', (req, res) => {
  const login = parseTwitchLogin(req.body.url || req.body.login);
  if (!login) return res.status(400).json({ error: 'Enter a Twitch channel link like https://www.twitch.tv/name' });
  db.prepare(`INSERT INTO streamers (user_id, login, display_name, avatar, created_at) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(user_id, login) DO UPDATE SET display_name = COALESCE(excluded.display_name, display_name), avatar = COALESCE(excluded.avatar, avatar)`)
    .run(req.user.id, login, req.body.displayName || null, req.body.avatar || null, Date.now());
  syncUser(req.user.id);
  res.json(streamerRow(db.prepare('SELECT * FROM streamers WHERE user_id = ? AND login = ?').get(req.user.id, login)));
});

app.patch('/api/streamers/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM streamers WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE streamers SET enabled = ?, display_name = COALESCE(?, display_name), avatar = COALESCE(?, avatar) WHERE id = ?')
    .run(req.body.enabled === undefined ? row.enabled : (req.body.enabled ? 1 : 0), req.body.displayName || null, req.body.avatar || null, row.id);
  syncUser(req.user.id);
  res.json(streamerRow(db.prepare('SELECT * FROM streamers WHERE id = ?').get(row.id)));
});

app.delete('/api/streamers/:id', (req, res) => {
  db.prepare('DELETE FROM streamers WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
  syncUser(req.user.id);
  res.json({ ok: true });
});

app.get('/api/twitch/master/:login', masterPlaylist);
app.get('/api/twitch/playlist', mediaPlaylist);

// ---------- streamer cam position (for the "streamer cam + gameplay" layout) ----------
app.get('/api/cams/:login', (req, res) => {
  const login = parseTwitchLogin(req.params.login);
  if (!login) return res.status(400).json({ error: 'Invalid channel name' });
  res.json(getCam(req.user.id, login));
});
// { mode: 'manual', box } sets a rectangle, { mode: 'auto' | 'off' } switches; { detected: plan } records a detection.
app.put('/api/cams/:login', (req, res) => {
  const login = parseTwitchLogin(req.params.login);
  if (!login) return res.status(400).json({ error: 'Invalid channel name' });
  const out = updateCam(req.user.id, login, req.body || {});
  if (out.error) return res.status(400).json(out);
  res.json(out);
});

// ---------- clips ----------
const TMP_DIR = path.join(DATA_DIR, 'tmp');
fs.mkdirSync(TMP_DIR, { recursive: true });
const upload = multer({ dest: TMP_DIR, limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 3 } });
const clipFiles = upload.fields([{ name: 'video', maxCount: 1 }, { name: 'thumb', maxCount: 1 }, { name: 'source', maxCount: 1 }]);

const userDir = (userId) => { const d = path.join(CLIPS_DIR, String(userId)); fs.mkdirSync(d, { recursive: true }); return d; };
const json = (s, fb) => { try { return JSON.parse(s); } catch { return fb; } };
const cleanupTmp = (req) => Object.values(req.files || {}).flat().forEach((f) => fs.rm(f.path, { force: true }, () => {}));

export function clipRow(r) {
  const posted = json(r.posted, {});
  return {
    id: r.id, streamer: r.streamer_login, title: r.title, description: r.description,
    hashtags: json(r.hashtags, []), caption: r.caption, viral: json(r.viral, {}),
    duration: r.duration, width: r.width, height: r.height, size: r.size,
    hasSource: Boolean(r.source_file), createdAt: r.created_at, downloadedAt: r.downloaded_at, posted,
    publishedAt: r.published_at || null, deletesAt: r.published_at ? r.published_at + PUBLISHED_TTL_MS : null,
    isNew: !r.downloaded_at && !r.published_at && Object.keys(posted).length === 0,
    videoUrl: `/api/clips/${r.id}/video`, thumbUrl: r.thumb_file ? `/api/clips/${r.id}/thumb` : null,
  };
}

function storeFile(req, field, dest) {
  const f = req.files?.[field]?.[0];
  if (!f) return null;
  fs.renameSync(f.path, dest);
  return path.basename(dest);
}

app.post('/api/clips', clipFiles, (req, res) => {
  try {
    if (!req.files?.video?.[0]) return res.status(400).json({ error: 'Missing video' });
    const meta = sanitizeMeta(json(req.body.meta, {}) || {});
    if (!meta.streamer) return res.status(400).json({ error: 'Missing streamer' });
    const row = insertClip(req.user.id, meta, {
      video: req.files.video[0].path, thumb: req.files.thumb?.[0]?.path, source: req.files.source?.[0]?.path,
    });
    res.json({ ...clipRow(row), overwritten: row.overwritten.length });
  } finally { cleanupTmp(req); }
});

const getClip = (req) => db.prepare('SELECT * FROM clips WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);

app.get('/api/clips', (req, res) => {
  const rows = db.prepare('SELECT * FROM clips WHERE user_id = ? ORDER BY created_at DESC').all(req.user.id).map(clipRow);
  const scheduled = {};
  for (const p of db.prepare("SELECT clip_id, platform, scheduled_at, status FROM posts WHERE user_id = ? AND status IN ('scheduled', 'publishing')").all(req.user.id)) {
    (scheduled[p.clip_id] ||= []).push({ platform: p.platform, at: p.scheduled_at, status: p.status });
  }
  const counts = { all: rows.length, new: 0, downloaded: 0, posted: 0 };
  for (const c of rows) {
    c.scheduled = scheduled[c.id] || [];
    if (c.isNew) counts.new++;
    if (c.downloadedAt) counts.downloaded++;
    if (Object.keys(c.posted).length || c.publishedAt) counts.posted++;
  }
  const f = req.query.filter;
  const filtered = rows.filter((c) => (f === 'new' ? c.isNew : f === 'downloaded' ? c.downloadedAt : f === 'posted' ? Object.keys(c.posted).length || c.publishedAt : true));
  res.json({ clips: filtered, counts, storage: storageUsage(req.user.id) });
});

// Act on many clips at once (the library's selection bar): delete them, or mark them published / not published.
app.post('/api/clips/bulk', (req, res) => {
  const { action } = req.body || {};
  const ids = [...new Set(Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [])].slice(0, 5000);
  if (!['delete', 'published', 'unpublished'].includes(action)) return res.status(400).json({ error: 'Unknown action' });
  if (!ids.length) return res.status(400).json({ error: 'No clips selected' });
  const own = db.prepare('SELECT * FROM clips WHERE id = ? AND user_id = ?');
  const posting = db.prepare("SELECT 1 FROM posts WHERE clip_id = ? AND status = 'publishing'");
  let done = 0;
  let skipped = 0;
  const now = Date.now();
  for (const id of ids) {
    const r = own.get(id, req.user.id);
    if (!r) continue;
    if (action === 'delete') {
      // A clip that is being uploaded right now is left alone.
      if (posting.get(id)) { skipped++; continue; }
      removeClip(r);
    } else if (action === 'published') {
      db.prepare('UPDATE clips SET published_at = COALESCE(published_at, ?) WHERE id = ?').run(now, id);
      // It's out there already, so drop its queued auto/manual posts.
      db.prepare("UPDATE posts SET status = 'canceled' WHERE clip_id = ? AND status = 'scheduled'").run(id);
    } else {
      db.prepare('UPDATE clips SET published_at = NULL WHERE id = ?').run(id);
    }
    done++;
  }
  // Freed schedule slots go to the next best clips.
  if (action !== 'unpublished') { try { planUser(req.user.id); } catch (e) { console.error('planner', e.message); } }
  res.json({ ok: true, done, skipped });
});

app.get('/api/clips/:id', (req, res) => {
  const r = getClip(req);
  return r ? res.json(clipRow(r)) : res.status(404).json({ error: 'Not found' });
});

app.patch('/api/clips/:id', (req, res) => {
  const r = getClip(req);
  if (!r) return res.status(404).json({ error: 'Not found' });
  const m = sanitizeMeta({ ...clipRow(r), ...req.body, streamer: r.streamer_login });
  db.prepare('UPDATE clips SET title = ?, description = ?, hashtags = ?, caption = ? WHERE id = ?')
    .run(m.title, m.description, JSON.stringify(m.hashtags), m.caption, r.id);
  res.json(clipRow(getClip(req)));
});

// Replace the rendered video after the user re-renders captions in the browser.
app.put('/api/clips/:id/video', clipFiles, (req, res) => {
  try {
    const r = getClip(req);
    if (!r) return res.status(404).json({ error: 'Not found' });
    if (!req.files?.video?.[0]) return res.status(400).json({ error: 'Missing video' });
    if (db.prepare("SELECT 1 FROM posts WHERE clip_id = ? AND status = 'publishing'").get(r.id)) {
      return res.status(409).json({ error: 'This clip is being uploaded right now. Re-render it once the post has finished.' });
    }
    const dir = userDir(req.user.id);
    const size = req.files.video[0].size;
    storeFile(req, 'video', path.join(dir, r.video_file));
    const thumb = storeFile(req, 'thumb', path.join(dir, `${r.id}.jpg`)) || r.thumb_file;
    const caption = req.body.caption !== undefined ? String(req.body.caption).slice(0, 500) : r.caption;
    const viral = json(r.viral, {});
    if (req.body.subtitles !== undefined) {
      const subs = json(req.body.subtitles, []);
      viral.subtitles = Array.isArray(subs)
        ? subs.slice(0, 200).map((s) => ({ text: String(s.text || '').slice(0, 120), start: Number(s.start) || 0, end: Number(s.end) || 0 }))
        : [];
    }
    if (req.body.transcript !== undefined) viral.transcript = String(req.body.transcript).slice(0, 5000);
    // Layout (and streamer-cam plan) the re-render used, so later re-renders and the editor know it.
    if (req.body.source !== undefined) {
      const src = json(req.body.source, {});
      viral.source = { ...(viral.source || {}) };
      if (['facecam', 'blur', 'crop'].includes(src.layout)) viral.source.layout = src.layout;
      if (['facecam', 'blur', 'crop'].includes(src.rendered)) viral.source.rendered = src.rendered;
      if ('cam' in src) viral.source.cam = src.cam && typeof src.cam === 'object' ? src.cam : null;
      if (['top', 'bottom'].includes(src.camPosition)) viral.source.camPosition = src.camPosition;
    }
    db.prepare('UPDATE clips SET size = ?, thumb_file = ?, caption = ?, viral = ? WHERE id = ?').run(size, thumb, caption, JSON.stringify(viral), r.id);
    // A re-render can grow the clip, so the storage limit applies here too.
    enforceStorageLimit(req.user.id, r.id);
    res.json(clipRow(getClip(req)));
  } finally { cleanupTmp(req); }
});

app.delete('/api/clips/:id', (req, res) => {
  const r = getClip(req);
  if (!r) return res.status(404).json({ error: 'Not found' });
  if (db.prepare("SELECT 1 FROM posts WHERE clip_id = ? AND status = 'publishing'").get(r.id)) {
    return res.status(409).json({ error: 'This clip is being uploaded right now. Delete it once the post has finished.' });
  }
  removeClip(r);
  res.json({ ok: true });
});

function sendClipFile(field, opts = {}) {
  return (req, res) => {
    const r = getClip(req);
    if (!r || !r[field]) return res.status(404).json({ error: 'Not found' });
    if (opts.markDownloaded) db.prepare('UPDATE clips SET downloaded_at = COALESCE(downloaded_at, ?) WHERE id = ?').run(Date.now(), r.id);
    const file = path.join(userDir(req.user.id), r[field]);
    if (opts.attachment) {
      const base = (r.title || r.id).replace(/[^\w\- ]+/g, '').trim().slice(0, 80) || r.id;
      return res.download(file, `${base}${path.extname(file)}`);
    }
    res.sendFile(file, { headers: { 'Cache-Control': 'private, max-age=60' } });
  };
}

app.get('/api/clips/:id/video', sendClipFile('video_file'));
app.get('/api/clips/:id/thumb', sendClipFile('thumb_file'));
app.get('/api/clips/:id/source', sendClipFile('source_file'));
app.get('/api/clips/:id/download', sendClipFile('video_file', { attachment: true, markDownloaded: true }));

const PLATFORMS = ['youtube', 'tiktok', 'instagram'];
app.post('/api/clips/:id/mark', (req, res) => {
  const r = getClip(req);
  if (!r) return res.status(404).json({ error: 'Not found' });
  const { action, platform, url } = req.body;
  const posted = json(r.posted, {});
  if (action === 'downloaded') {
    db.prepare('UPDATE clips SET downloaded_at = COALESCE(downloaded_at, ?) WHERE id = ?').run(Date.now(), r.id);
  } else if (action === 'posted' && PLATFORMS.includes(platform)) {
    posted[platform] = { at: Date.now(), url: typeof url === 'string' && /^https?:\/\//.test(url) ? url : null };
    db.prepare('UPDATE clips SET posted = ? WHERE id = ?').run(JSON.stringify(posted), r.id);
  } else if (action === 'unposted' && PLATFORMS.includes(platform)) {
    delete posted[platform];
    db.prepare('UPDATE clips SET posted = ? WHERE id = ?').run(JSON.stringify(posted), r.id);
  } else if (action === 'new') {
    db.prepare("UPDATE clips SET downloaded_at = NULL, posted = '{}', published_at = NULL WHERE id = ?").run(r.id);
  } else {
    return res.status(400).json({ error: 'Unknown action' });
  }
  res.json(clipRow(getClip(req)));
});

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500)).json({ error: err.message || 'Server error' });
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startRunState();
  const server = app.listen(PORT, () => console.log(`slientclip ${buildInfo.label} listening on :${PORT}`));
  startScheduler();
  startServerWatchers();
  startSessionKeepAlive();
  startSessionKeepers();
  startClipJanitor();
  startExtensionSweeper();
  // Docker stops/redeploys with SIGTERM. Close the social browsers cleanly first: a killed Chrome loses the
  // login cookies Google rotated in the last minute, and reusing the old ones makes Google sign it out.
  // Uploads that are running are let finish first (still serving, so users' Chrome can report back), up to
  // SHUTDOWN_POST_WAIT_SEC; nothing new starts meanwhile.
  const POST_WAIT_MS = Number(process.env.SHUTDOWN_POST_WAIT_SEC ?? 270) * 1000;
  let stopping = false;
  const shutdown = async (sig) => {
    if (stopping) return;
    stopping = true;
    stopStartingPosts();
    const flushed = shutdownServerWatchers();
    console.log(`[shutdown] ${sig}: saved watch state${flushed ? `, queued ${flushed} clip(s) being captured` : ''}`);
    const end = Date.now() + POST_WAIT_MS;
    let said = 0;
    while ((serverPostsRunning() || extPostsRunning()) && Date.now() < end) {
      if (Date.now() - said > 15000) {
        said = Date.now();
        console.log(`[shutdown] waiting for ${serverPostsRunning()} server and ${extPostsRunning()} Chrome upload(s) to finish (up to ${Math.round((end - Date.now()) / 1000)} s)…`);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    markEnded(`stopped by ${sig}`);
    console.log('[shutdown] closing browsers…');
    server.close();
    const timer = setTimeout(() => process.exit(0), 20000);
    timer.unref();
    await closeAllSessions().catch((e) => console.error('[shutdown] closing browsers failed:', e.message));
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  // The local dev runner asks over IPC (on Windows a signal would kill the process outright).
  process.on('message', (m) => { if (m === 'shutdown') shutdown('dev restart'); });
  if (process.send) process.on('disconnect', () => shutdown('dev runner closed'));
}

export default app;
