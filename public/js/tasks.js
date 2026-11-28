// Instant feedback for every action, and "Tasks in progress": everything still running for you, in this page
// (requests, re-renders) and on the server or in your Chrome (posts being uploaded, posts waiting, an open login
// window), with live progress, how long it has taken and a way to stop it.
import { icon } from './icons.js';

const SHOW_AFTER_MS = 700; // quick actions never show up in the list
const AUTO_OPEN_MS = 8000; // something you started that takes this long opens the list by itself
const local = new Map(); // id -> { id, label, detail, startedAt, cancel, cancelLabel, canceling }
let remote = []; // from /api/tasks
let seq = 0;
let ui = null;

export function startTask({ label, detail = '', cancel = null, cancelLabel = 'Cancel' } = {}) {
  const t = { id: `local:${++seq}`, label: label || 'Working…', detail, startedAt: Date.now(), cancel, cancelLabel, canceling: false };
  local.set(t.id, t);
  setTimeout(refresh, SHOW_AFTER_MS + 20);
  return {
    update(detail) { t.detail = detail; refresh(); },
    done() { local.delete(t.id); refresh(); },
  };
}

export function setServerTasks(list) {
  remote = Array.isArray(list) ? list : [];
  refresh();
}

// ---------- the clicked button shows the work at once ----------
let trigger = null;
const actionOf = (t) => t?.closest?.('button, .btn, [role="button"]') || null;
addEventListener('click', (e) => { const b = actionOf(e.target); if (b) trigger = { el: b, at: performance.now() }; }, true);
addEventListener('submit', (e) => {
  const b = e.submitter || e.target.querySelector('button:not([type="button"])');
  if (b) trigger = { el: b, at: performance.now() };
}, true);
// Answering a confirm() in between is still the same action.
for (const name of ['confirm', 'prompt']) {
  const orig = window[name];
  if (typeof orig !== 'function') continue;
  window[name] = (...args) => {
    const r = orig.apply(window, args);
    if (trigger) trigger.at = performance.now();
    return r;
  };
}

/** The button the user just pressed, if a request starts because of it. */
export function claimTrigger(withinMs = 1500) {
  if (!trigger || performance.now() - trigger.at > withinMs || !trigger.el.isConnected) return null;
  return trigger.el;
}

const busyCount = new WeakMap();
/** Show a button as working (spinner, can't be pressed twice) until the returned function is called. */
export function markBusy(el) {
  if (!el) return () => {};
  const n = (busyCount.get(el) || 0) + 1;
  busyCount.set(el, n);
  const lockable = 'disabled' in el && !el.matches('.tab');
  if (n === 1) {
    el.__scWasDisabled = el.disabled;
    el.classList.add('is-busy');
    el.setAttribute('aria-busy', 'true');
    if (lockable) el.disabled = true;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const m = Math.max(0, (busyCount.get(el) || 1) - 1);
    busyCount.set(el, m);
    if (m) return;
    el.classList.remove('is-busy');
    el.removeAttribute('aria-busy');
    if (lockable && !el.__scWasDisabled) el.disabled = false;
  };
}

export const buttonText = (el) => (el?.getAttribute?.('aria-label') || el?.textContent || el?.title || '').replace(/\s+/g, ' ').trim().slice(0, 48);

// ---------- "Tasks in progress" ----------
function elapsed(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
// Only touch the DOM when something changed, so a click isn't lost to a node replaced under the pointer.
const setHTML = (el, html) => { if (el.__html !== html) { el.innerHTML = html; el.__html = html; } };
const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function visibleTasks() {
  const now = Date.now();
  const mine = [...local.values()].filter((t) => now - t.startedAt >= SHOW_AFTER_MS).map((t) => ({ ...t, where: 'page' }));
  return [...mine, ...remote.map((t) => ({ ...t, where: 'server' }))];
}

/**
 * Put the "Tasks" button into the top bar (before `before`). `onWatch(task)` opens the live browser view for a
 * post running in the server browser.
 */
export function mountTasks({ before, onWatch } = {}) {
  if (ui || !before) return;
  const btn = document.createElement('button');
  btn.className = 'btn sm ghost tasks-btn';
  btn.title = 'Tasks in progress';
  btn.setAttribute('aria-haspopup', 'dialog');
  before.before(btn);
  const panel = document.createElement('div');
  panel.className = 'tasks-panel hidden';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Tasks in progress');
  panel.innerHTML = `<div class="tasks-head"><b>Tasks in progress</b><span class="spacer"></span>
      <button class="btn sm ghost tasks-close" title="Close">${icon('x')}</button></div>
    <div class="tasks-list"></div>
    <div class="tasks-empty small muted">Nothing is running right now.</div>
    <div class="tasks-foot small muted">Everything still running for you, here and on the server. Stop anything that looks stuck.</div>`;
  document.body.append(panel);
  ui = { btn, panel, list: panel.querySelector('.tasks-list'), rows: new Map(), open: false, closedAt: 0, autoOpened: new Set(), onWatch, count: -1 };

  const setOpen = (open, byUser = true) => {
    ui.open = open;
    panel.classList.toggle('hidden', !open);
    btn.setAttribute('aria-expanded', String(open));
    if (!open && byUser) ui.closedAt = Date.now();
    refresh();
    window.dispatchEvent(new CustomEvent('sc-tasks-open', { detail: { open } }));
  };
  btn.onclick = () => setOpen(!ui.open);
  panel.querySelector('.tasks-close').onclick = () => setOpen(false);
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && ui.open) setOpen(false); });
  document.addEventListener('pointerdown', (e) => { if (ui.open && !panel.contains(e.target) && !btn.contains(e.target)) setOpen(false); });
  ui.setOpen = setOpen;
  setInterval(refresh, 1000);
  refresh();
}

export const tasksPanelOpen = () => Boolean(ui?.open);

function rowFor(t) {
  let row = ui.rows.get(t.id);
  if (row) return row;
  row = document.createElement('div');
  row.className = 'task-row';
  row.innerHTML = `<div class="task-ic">${icon('loader', 'spin')}</div>
    <div class="task-main"><div class="task-label"></div><div class="task-detail small"></div><div class="task-warn small hidden"></div></div>
    <div class="task-actions"><button class="btn sm ghost task-watch hidden">${icon('eye')}Watch</button><button class="btn sm task-cancel"></button></div>`;
  row.querySelector('.task-cancel').onclick = () => cancelTask(row.__task, row);
  row.querySelector('.task-watch').onclick = () => ui.onWatch?.(row.__task);
  ui.rows.set(t.id, row);
  ui.list.append(row);
  return row;
}

async function cancelTask(t, row) {
  if (!t) return;
  const btn = row.querySelector('.task-cancel');
  if (t.where === 'page') {
    const lt = local.get(t.id);
    if (!lt?.cancel) return;
    lt.canceling = true;
    lt.cancel();
    refresh();
    return;
  }
  const what = t.kind === 'post' ? `Stop this upload?\n\n${t.label}\n\n${t.warn || 'Nothing has been published yet; you can post it again later with Retry.'}`
    : t.kind === 'waiting' ? `Unschedule this post?\n\n${t.label}` : `${t.cancel.label}: ${t.label}?`;
  if (!confirm(what)) return;
  btn.disabled = true;
  setHTML(btn, `${icon('loader', 'spin')}Stopping`);
  try {
    const res = await fetch(t.cancel.url, { method: t.cancel.method, credentials: 'same-origin' });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    remote = remote.filter((x) => x.id !== t.id);
    window.dispatchEvent(new CustomEvent('sc-task-stopped', { detail: t }));
  } catch (e) {
    btn.disabled = false;
    window.dispatchEvent(new CustomEvent('sc-task-error', { detail: { task: t, message: e.message } }));
  }
  refresh();
}

function refresh() {
  if (!ui) return;
  const tasks = visibleTasks();
  const now = Date.now();
  const n = tasks.length;
  ui.btn.classList.toggle('has-tasks', n > 0);
  if (ui.count !== n) {
    ui.count = n;
    ui.btn.innerHTML = n ? `${icon('loader', 'spin')}<span class="lbl">Tasks</span><span class="count">${n}</span>` : `${icon('check-circle')}<span class="lbl">Tasks</span>`;
    ui.btn.title = n ? `${n} task${n > 1 ? 's' : ''} in progress: click to see or stop them` : 'Tasks in progress: nothing is running';
  }
  // Something you started is taking long: show what's going on, once, unless you just closed the list.
  const slow = [...local.values()].find((t) => now - t.startedAt > AUTO_OPEN_MS && !ui.autoOpened.has(t.id));
  if (slow) {
    ui.autoOpened.add(slow.id);
    if (!ui.open && now - ui.closedAt > 60000) ui.setOpen(true, false);
  }
  if (!ui.open) return;
  const seen = new Set();
  for (const t of tasks) {
    seen.add(t.id);
    const row = rowFor(t);
    row.__task = t;
    setText(row.querySelector('.task-label'), t.label);
    const age = elapsed(now - (t.startedAt || now));
    setText(row.querySelector('.task-detail'), t.kind === 'waiting' ? `${t.detail} · due ${age} ago` : `${t.detail ? `${t.detail} · ` : ''}${age}`);
    const warn = row.querySelector('.task-warn');
    warn.classList.toggle('hidden', !t.warn);
    setHTML(warn, t.warn ? `${icon('alert')}${esc(t.warn)}` : '');
    const cancel = row.querySelector('.task-cancel');
    cancel.classList.toggle('hidden', !t.cancel);
    if (t.where === 'page') {
      cancel.disabled = t.canceling;
      setHTML(cancel, t.canceling ? `${icon('loader', 'spin')}Canceling` : `${icon('x')}${esc(t.cancelLabel || 'Cancel')}`);
    } else if (!cancel.disabled) {
      setHTML(cancel, `${icon(t.kind === 'browser' ? 'x' : 'stop')}${esc(t.cancel?.label || 'Stop')}`);
    }
    row.querySelector('.task-watch').classList.toggle('hidden', !(t.sessionId && t.kind === 'post' && ui.onWatch));
    row.classList.toggle('slow', now - (t.startedAt || now) > 5 * 60000 && t.kind !== 'waiting' && t.kind !== 'browser');
  }
  for (const [id, row] of ui.rows) if (!seen.has(id)) { row.remove(); ui.rows.delete(id); }
  ui.panel.querySelector('.tasks-empty').classList.toggle('hidden', n > 0);
}
