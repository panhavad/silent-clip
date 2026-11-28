import { startTask, claimTrigger, markBusy, buttonText } from './tasks.js';

export const CANCELED = 'Canceled';
const PLAT = { youtube: 'YouTube', tiktok: 'TikTok', instagram: 'Instagram' };
const p = (m) => PLAT[m] || m;
// What a request is doing, as the "Tasks in progress" list shows it.
const LABELS = [
  [/^POST \/api\/accounts\/(\w+)\/check$/, (m) => `Checking the ${p(m[1])} login`],
  [/^POST \/api\/accounts\/(\w+)\/login$/, (m) => `Opening the ${p(m[1])} login window`],
  [/^POST \/api\/accounts\/(\w+)\/login\/finish$/, (m) => `Saving the ${p(m[1])} login`],
  [/^POST \/api\/accounts\/(\w+)\/cookies$/, (m) => `Importing the ${p(m[1])} login`],
  [/^DELETE \/api\/accounts\/(\w+)$/, (m) => `Logging out of ${p(m[1])}`],
  [/^POST \/api\/posts$/, () => 'Starting the post'],
  [/^POST \/api\/posts\/[^/]+\/retry$/, () => 'Retrying the post'],
  [/^POST \/api\/posts\/[^/]+\/stop$/, () => 'Stopping the post'],
  [/^PATCH \/api\/posts\//, () => 'Rescheduling the post'],
  [/^DELETE \/api\/posts\//, () => 'Unscheduling the post'],
  [/^PUT \/api\/clips\/[^/]+\/video$/, () => 'Saving the re-rendered clip'],
  [/^PATCH \/api\/clips\//, () => 'Saving the clip'],
  [/^DELETE \/api\/clips\//, () => 'Deleting the clip'],
  [/^POST \/api\/clips\/bulk$/, () => 'Updating the selected clips'],
  [/^POST \/api\/clips\/[^/]+\/mark$/, () => 'Updating the clip'],
  [/^PUT \/api\/settings$/, () => 'Saving settings'],
  [/^PUT \/api\/autopublish$/, () => 'Saving auto-publish'],
  [/^(POST|PUT|PATCH|DELETE) \/api\/streamers/, () => 'Updating your streamers'],
  [/^PUT \/api\/server-watch$/, () => 'Updating watching on the server'],
  [/^POST \/api\/server-watch\/([^/]+)\/clip$/, (m) => `Clipping ${m[1]} now`],
  [/^\w+ \/api\/admin\//, () => 'Admin: working'],
];
function describe(method, path, el) {
  const key = `${method} ${path.split('?')[0]}`;
  for (const [re, fn] of LABELS) { const m = re.exec(key); if (m) return fn(m); }
  const text = buttonText(el);
  return text ? `${text}…` : 'Working…';
}

/**
 * One request to SlientClip. The button that started it shows a spinner (and can't be pressed twice) until it
 * answers, and a request that takes a while shows up under "Tasks in progress", where it can be canceled.
 * `background: true` is for polling (no button, no task); `label` names the task; `signal` cancels it.
 */
export async function api(path, { method = 'GET', body, form, background = false, label, signal } = {}) {
  const ctrl = new AbortController();
  if (signal) { if (signal.aborted) ctrl.abort(); else signal.addEventListener('abort', () => ctrl.abort(), { once: true }); }
  const opts = { method, credentials: 'same-origin', headers: {}, signal: ctrl.signal };
  if (form) opts.body = form;
  else if (body !== undefined) { opts.body = JSON.stringify(body); opts.headers['Content-Type'] = 'application/json'; }
  const el = background ? null : claimTrigger();
  const release = markBusy(el);
  // Reads nobody clicked for (refreshing lists) aren't tasks; everything else is.
  const task = background || (method === 'GET' && !el) ? null : startTask({ label: label || describe(method, path, el), cancel: () => ctrl.abort() });
  const canceled = () => Object.assign(new Error(CANCELED), { canceled: true, api: true });
  const fail = (message) => Object.assign(new Error(message), { api: true });
  try {
    let res;
    try {
      res = await fetch(path, opts);
    } catch {
      if (ctrl.signal.aborted) throw canceled();
      throw fail('Can\'t reach SlientClip right now (no connection, or it is restarting). Try again in a moment.');
    }
    if (res.status === 401 && !path.startsWith('/api/auth')) {
      // Signed out (or the session ended): back to the product page, where Sign in / Start free live.
      location.href = '/';
      throw new Error('Not signed in');
    }
    const data = await res.json().catch(() => ({}));
    if (ctrl.signal.aborted) throw canceled();
    // Access ran out while the app was open: lock it (handled in app.js).
    if (res.status === 403 && data.code === 'expired') window.dispatchEvent(new CustomEvent('sc-expired', { detail: data }));
    if (!res.ok) {
      if (!data.error && [502, 503, 504].includes(res.status)) throw fail('SlientClip is restarting. Try again in a moment.');
      throw fail(data.error || `Request failed (${res.status})`);
    }
    return data;
  } finally {
    task?.done();
    release();
  }
}

// A button whose handler doesn't catch a failed request still tells the user what happened.
addEventListener('unhandledrejection', (e) => {
  if (!e.reason?.api) return;
  e.preventDefault();
  toast(e.reason.message, e.reason.canceled ? '' : 'error');
});

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function toast(message, type = '') {
  // Something the user canceled isn't an error.
  if (message === CANCELED) type = '';
  let wrap = document.querySelector('.toast-wrap');
  if (!wrap) { wrap = document.createElement('div'); wrap.className = 'toast-wrap'; document.body.append(wrap); }
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  wrap.append(el);
  setTimeout(() => el.remove(), 5000);
}

export function timeAgo(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(ts).toLocaleDateString();
}
