// SlientClip Publisher — background service worker.
// Every 30 s it asks the paired SlientClip server for YouTube posts that are due. For each one it opens YouTube
// Studio in a background tab of this Chrome (where YouTube is already signed in), hands the video to the upload
// script (youtube-upload.js) and reports the steps and the result back to the server.

const POLL_MINUTES = 0.5;
const HELLO_EVERY_MS = 30 * 60000;
const BUSY_TIMEOUT_MS = 30 * 60000;
const CHUNK = 4 * 1024 * 1024;
const VERSION = chrome.runtime.getManifest().version;
const UPLOAD_URL = 'https://www.youtube.com/upload?hl=en';

const get = (keys) => chrome.storage.local.get(keys);
const set = (o) => chrome.storage.local.set(o);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One request to SlientClip. Network errors and a restarting server (502/503/504) are retried with backoff. */
async function api(path, { method = 'GET', body, tries = 4 } = {}) {
  const { server, token } = await get(['server', 'token']);
  if (!server || !token) throw Object.assign(new Error('Not connected to SlientClip'), { unpaired: true });
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(server + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(path.endsWith('/video') ? 10 * 60000 : 30000),
      });
    } catch (e) {
      if (attempt >= tries) throw new Error(`Could not reach SlientClip (${e.name === 'TimeoutError' ? 'timed out' : e.message})`);
      await sleep(2000 * 2 ** (attempt - 1));
      continue;
    }
    if (res.status === 401) {
      const msg = (await res.json().catch(() => ({}))).error || 'This browser was disconnected from SlientClip';
      throw Object.assign(new Error(msg), { unpaired: true });
    }
    if ([502, 503, 504].includes(res.status) && attempt < tries) { await sleep(2000 * 2 ** (attempt - 1)); continue; }
    if (!res.ok) throw Object.assign(new Error((await res.json().catch(() => ({}))).error || `SlientClip answered HTTP ${res.status}`), { status: res.status });
    return res;
  }
}
const apiJson = async (p, o) => (await api(p, o)).json();

async function log(text, ok = null) {
  const { log: list = [] } = await get('log');
  await set({ log: [{ at: Date.now(), text: String(text).slice(0, 300), ok }, ...list].slice(0, 30) });
}

/** Is YouTube signed in in this Chrome? Read from YouTube's own page data (the same flag the site uses). */
async function youtubeStatus() {
  try {
    const t = await (await fetch('https://www.youtube.com/?hl=en', { credentials: 'include', signal: AbortSignal.timeout(15000) })).text();
    const m = /"LOGGED_IN":(true|false)/.exec(t);
    const raw = /"USER_ACCOUNT_NAME":"((?:[^"\\]|\\.)*)"/.exec(t)?.[1];
    let name = null;
    try { name = raw ? JSON.parse(`"${raw}"`) : null; } catch { name = raw; }
    return { loggedIn: m ? m[1] === 'true' : null, name };
  } catch {
    return { loggedIn: null, name: null };
  }
}

/** This Chrome's YouTube + Google login cookies, in Cookie-Editor's JSON format (what SlientClip imports). */
async function exportCookies() {
  const seen = new Set();
  const cookies = [];
  for (const domain of ['youtube.com', 'google.com']) {
    for (const c of await chrome.cookies.getAll({ domain })) {
      const key = `${c.domain}|${c.path}|${c.name}|${c.storeId}`;
      if (seen.has(key) || c.partitionKey) continue;
      seen.add(key);
      cookies.push({
        domain: c.domain, expirationDate: c.expirationDate, hostOnly: c.hostOnly, httpOnly: c.httpOnly, name: c.name,
        path: c.path, sameSite: c.sameSite, secure: c.secure, session: c.session, storeId: c.storeId, value: c.value,
      });
    }
  }
  const youtube = await youtubeStatus();
  if (!cookies.some((c) => /(^|\.)(youtube|google)\.com$/.test(c.domain) && (c.name === 'SID' || c.name === '__Secure-3PSID'))) {
    return { error: `This Chrome isn't signed in to YouTube${youtube.loggedIn === false ? '' : ' (no Google login cookies found)'}. Sign in on youtube.com, then try again.` };
  }
  await log(`Copied the YouTube login${youtube.name ? ` (${youtube.name})` : ''} for the server browser.`, true);
  return { cookies, name: youtube.name, loggedIn: youtube.loggedIn };
}

/** Let the paired SlientClip site talk to this extension (only that site, and only with its host permission). */
async function registerBridge(server) {
  await chrome.scripting.unregisterContentScripts({ ids: ['bridge'] }).catch(() => {});
  if (!server || !(await chrome.permissions.contains({ origins: [`${server}/*`] }))) return false;
  await chrome.scripting.registerContentScripts([{ id: 'bridge', js: ['bridge.js'], matches: [`${server}/*`], runAt: 'document_idle' }]);
  return true;
}

async function hello(force = false) {
  const { lastHello = 0 } = await get('lastHello');
  if (!force && Date.now() - lastHello < HELLO_EVERY_MS) return null;
  const youtube = await youtubeStatus();
  const r = await apiJson('/api/ext/hello', { method: 'POST', body: { youtube, version: VERSION, browser: 'Chrome' } });
  await set({ lastHello: Date.now(), youtube, account: r.youtube });
  return { youtube, account: r.youtube };
}

let polling = false;
async function poll() {
  if (polling) return;
  polling = true;
  try {
    const { token, busy } = await get(['token', 'busy']);
    if (!token) return;
    if (busy && Date.now() - busy.at < BUSY_TIMEOUT_MS) return;
    if (busy) {
      await log('The previous upload stopped responding; giving up on it.', false);
      if (busy.tabId) await keepAwake(busy.tabId, false);
      await set({ busy: null });
    }
    await hello(false);
    await flushResults();
    const { jobs } = await apiJson('/api/ext/jobs');
    await set({ lastPoll: Date.now(), status: 'ok', lastError: null });
    if (jobs.length) await startJob(jobs[0]);
  } catch (e) {
    await set({ lastPoll: Date.now(), status: e.unpaired ? 'unpaired' : 'error', lastError: e.message });
  } finally {
    polling = false;
  }
}

// ---------- video hand-off (the upload tab asks for it in chunks) ----------
let video = null; // { jobId, buf }

async function videoFor(jobId) {
  if (video?.jobId === jobId) return video.buf;
  const buf = await (await api(`/api/ext/jobs/${jobId}/video`)).arrayBuffer();
  video = { jobId, buf };
  return buf;
}

function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// ---------- keeping the upload tab running ----------
// Chrome stops drawing a tab that isn't on screen (a background tab, a minimized or covered window, a locked
// screen): YouTube Studio then never shows the video details and its progress freezes. Attaching the debugger
// to our own upload tab with focus emulation makes Studio run as if it were the tab in front. Chrome shows a
// "started debugging this browser" bar while a post uploads.
const awake = new Set();

async function emulateFront(tabId) {
  const target = { tabId };
  for (let i = 0; ; i++) {
    try {
      await chrome.debugger.sendCommand(target, 'Emulation.setFocusEmulationEnabled', { enabled: true });
      break;
    } catch (e) {
      if (i >= 4) throw e;
      await sleep(500);
    }
  }
  await chrome.debugger.sendCommand(target, 'Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
}

/** Turn "run as if in front" on (or off) for an upload tab. Returns true when it is on. */
async function keepAwake(tabId, on = true) {
  if (!on) {
    awake.delete(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => {});
    return false;
  }
  chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
  if (!awake.has(tabId)) {
    try {
      await chrome.debugger.attach({ tabId }, '1.3').catch((e) => { if (!/already attached/i.test(e.message)) throw e; });
      awake.add(tabId);
    } catch {
      return false;
    }
  }
  return emulateFront(tabId).then(() => true, () => false);
}

chrome.debugger.onDetach.addListener(async ({ tabId }, reason) => {
  if (!awake.delete(tabId)) return;
  const { busy } = await get('busy');
  if (busy?.tabId !== tabId) return;
  // Pressing "Cancel" on Chrome's debugging bar is the user's choice: carry on with the tab shown instead.
  if (reason === 'canceled_by_user') { await showTab(tabId); return; }
  await sleep(1000);
  if (!(await keepAwake(tabId))) await showTab(tabId);
});

/** Fallback when the debugger can't be used: bring the upload tab to the front of its window. */
async function showTab(tabId) {
  await chrome.tabs.update(tabId, { active: true }).catch(() => {});
  await log('Showing the YouTube upload tab so Chrome keeps it running.');
}

// Cross-site redirects (youtube.com → studio.youtube.com) load a new page: switch it on again there.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'complete' && awake.has(tabId)) emulateFront(tabId).catch(() => {});
});

// ---------- running a job ----------
async function waitForLoad(tabId, timeout = 60000) {
  const end = Date.now() + timeout;
  await sleep(300);
  for (;;) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete' && tab.url && !tab.url.startsWith('about:')) return tab;
    if (Date.now() > end) throw new Error('YouTube Studio did not load in time');
    await sleep(500);
  }
}

/** Send a job's result. If SlientClip can't be reached, keep it and send it again on the next check. */
async function report(jobId, result) {
  try {
    await api(`/api/ext/jobs/${jobId}/result`, { method: 'POST', body: result, tries: 5 });
  } catch (e) {
    if (e.status && e.status !== 502 && e.status !== 503 && e.status !== 504) { await log(`Could not report the result: ${e.message}`, false); return; }
    const { pendingResults = [] } = await get('pendingResults');
    await set({ pendingResults: [...pendingResults.filter((r) => r.jobId !== jobId), { jobId, result, at: Date.now() }] });
    await log(`SlientClip is unreachable (${e.message}); the result will be sent when it's back.`, false);
  }
}

async function flushResults() {
  const { pendingResults = [] } = await get('pendingResults');
  if (!pendingResults.length) return;
  const left = [];
  for (const r of pendingResults) {
    try {
      await api(`/api/ext/jobs/${r.jobId}/result`, { method: 'POST', body: r.result, tries: 2 });
    } catch (e) {
      // Network trouble: keep it (for up to a day). The server answered something else: it's settled.
      if (!e.status && Date.now() - r.at < 86400000) left.push(r);
    }
  }
  await set({ pendingResults: left });
}

async function startJob(job) {
  const { lastFailedTab, uploadUrl } = await get(['lastFailedTab', 'uploadUrl']);
  if (lastFailedTab) { chrome.tabs.remove(lastFailedTab).catch(() => {}); await set({ lastFailedTab: null }); }
  try {
    await api(`/api/ext/jobs/${job.id}/claim`, { method: 'POST' });
  } catch (e) {
    await log(`Skipped a post: ${e.message}`, false);
    return;
  }
  await set({ busy: { jobId: job.id, at: Date.now() } });
  await log(`Posting "${job.clip.title}" to YouTube${job.dryRun ? ' (test mode)' : ''}…`);
  let tabId = null;
  try {
    if (!(await reportStep(job.id, 'Downloading the clip to your Chrome'))) return stopped(job.id, null);
    await videoFor(job.id);
    if (!(await reportStep(job.id, 'Opening YouTube Studio in your Chrome'))) return stopped(job.id, null);
    const tab = await chrome.tabs.create({ url: uploadUrl || UPLOAD_URL, active: false });
    tabId = tab.id;
    await set({ busy: { jobId: job.id, tabId, at: Date.now() } });
    await keepAwake(tabId);
    if (!awake.has(tabId)) await showTab(tabId);
    let t = await waitForLoad(tabId);
    // /upload redirects to Studio (or to Google's sign-in when signed out); let it settle.
    await sleep(1500);
    t = await chrome.tabs.get(tabId);
    if (t.status !== 'complete') t = await waitForLoad(tabId);
    if (/accounts\.google\.com/.test(t.url || '')) {
      throw Object.assign(new Error('YouTube is signed out in this Chrome'), { loggedOut: true, final: true });
    }
    await chrome.scripting.executeScript({ target: { tabId }, files: ['youtube-upload.js'] });
    const ack = await chrome.tabs.sendMessage(tabId, { type: 'run', job });
    if (!ack?.started) throw new Error('The upload script did not start in YouTube Studio');
  } catch (e) {
    await finish(job.id, { ok: false, error: e.message, final: Boolean(e.final), loggedOut: Boolean(e.loggedOut) }, tabId);
  }
}

async function finish(jobId, result, tabId) {
  // Stopped from SlientClip while the tab was finishing: already handled.
  if (stoppedJobs.has(jobId)) return;
  if (tabId) await keepAwake(tabId, false);
  await report(jobId, result);
  const { busy } = await get('busy');
  if (busy?.jobId === jobId) await set({ busy: null });
  if (video?.jobId === jobId) video = null;
  if (result.ok) {
    await log(result.dryRun ? 'Test upload finished (not published).' : `Posted: ${result.url || 'YouTube Studio'}`, true);
    if (tabId) setTimeout(() => chrome.tabs.remove(tabId).catch(() => {}), 4000);
  } else {
    await log(`Failed: ${result.error}`, false);
    // Leave a failed upload tab open so you can see what YouTube showed; it's closed when the next post starts.
    if (tabId) await set({ lastFailedTab: tabId });
  }
  if (result.loggedOut) await set({ youtube: { loggedIn: false }, lastHello: 0 });
  setTimeout(poll, 3000);
}

// ---------- stopping a post from SlientClip ("Tasks in progress" → Stop) ----------
const stoppedJobs = new Set();

/** Report a step. Returns false when SlientClip says the post was stopped (or is no longer running). */
async function reportStep(jobId, step, final = false) {
  try {
    const r = await apiJson(`/api/ext/jobs/${jobId}/step`, { method: 'POST', body: { step, final }, tries: 2 });
    return !r?.stop;
  } catch {
    return true; // can't reach SlientClip: carry on, the result is delivered later
  }
}

/** The post was stopped in SlientClip: close its upload tab and free this Chrome for the next post. */
async function stopped(jobId, tabId) {
  if (stoppedJobs.has(jobId)) return;
  stoppedJobs.add(jobId);
  const { busy } = await get('busy');
  tabId ||= busy?.jobId === jobId ? busy.tabId : null;
  if (tabId) {
    await keepAwake(tabId, false);
    await chrome.tabs.remove(tabId).catch(() => {});
  }
  if (busy?.jobId === jobId) await set({ busy: null });
  if (video?.jobId === jobId) video = null;
  await log('Stopped a post from SlientClip.', null);
  setTimeout(poll, 3000);
}

// ---------- messages from the upload tab and the popup ----------
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    switch (msg?.type) {
      case 'chunk': {
        const buf = await videoFor(msg.jobId);
        const start = msg.index * CHUNK;
        reply({ data: toBase64(new Uint8Array(buf, start, Math.min(CHUNK, buf.byteLength - start))), total: Math.ceil(buf.byteLength / CHUNK), size: buf.byteLength });
        return;
      }
      case 'step': {
        const { busy } = await get('busy');
        if (busy?.jobId === msg.jobId) {
          await set({ busy: { ...busy, at: Date.now() } });
          // The upload tab says Chrome stopped running it: switch "as if in front" on again.
          if (msg.hidden && sender.tab?.id) { if (!(await keepAwake(sender.tab.id))) await showTab(sender.tab.id); }
        }
        const goOn = await reportStep(msg.jobId, msg.step, Boolean(msg.final));
        reply({ ok: true, stop: !goOn });
        if (!goOn) await stopped(msg.jobId, sender.tab?.id);
        return;
      }
      case 'wake': {
        reply({ ok: sender.tab?.id ? await keepAwake(sender.tab.id) : false });
        return;
      }
      case 'result':
        await finish(msg.jobId, msg.result, sender.tab?.id);
        reply({ ok: true });
        return;
      case 'paired':
        await set({ status: 'ok', lastError: null, lastHello: 0 });
        reply(await hello(true).catch((e) => ({ error: e.message })));
        poll();
        return;
      case 'pollNow':
        await poll();
        reply({ ok: true });
        return;
      case 'checkNow':
        await set({ lastHello: 0 });
        await poll();
        reply(await get(['status', 'lastError', 'youtube', 'account']));
        return;
      case 'exportCookies':
        reply(await exportCookies());
        return;
      case 'registerBridge':
        reply({ ok: await registerBridge((await get('server')).server) });
        return;
      case 'disconnect':
        await api('/api/ext/link', { method: 'DELETE' }).catch(() => {});
        await chrome.scripting.unregisterContentScripts({ ids: ['bridge'] }).catch(() => {});
        await chrome.storage.local.clear();
        reply({ ok: true });
        return;
      default:
        reply({ error: 'unknown message' });
    }
  })().catch((e) => reply({ error: e.message }));
  return true;
});

function ensureAlarm() {
  chrome.alarms.get('poll').then((a) => { if (!a) chrome.alarms.create('poll', { periodInMinutes: POLL_MINUTES, delayInMinutes: 0.1 }); });
}
chrome.runtime.onInstalled.addListener(ensureAlarm);
// After an update, re-enable the page bridge for an already paired site (if this Chrome allowed that site).
chrome.runtime.onInstalled.addListener(async () => registerBridge((await get('server')).server).catch(() => {}));
chrome.runtime.onStartup.addListener(ensureAlarm);
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'poll') poll(); });
ensureAlarm();
