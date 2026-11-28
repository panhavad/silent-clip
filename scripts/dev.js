// Local dev runner: restarts the server only when a file's mtime really changes.
// (node --watch on Windows also fires on reads, which restarts mid-request.)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const watchDirs = ['server', 'public/js/engine'].map((d) => path.join(root, d)).filter((d) => fs.existsSync(d));
const mtimes = new Map();
let child = null;
let timer = null;

function start() {
  const args = ['server/index.js'];
  if (fs.existsSync(path.join(root, '.env'))) args.unshift('--env-file=.env');
  // 'ipc': a restart asks the server to stop gracefully, so a post that is uploading can finish first.
  child = spawn(process.execPath, args, { cwd: root, stdio: ['inherit', 'inherit', 'inherit', 'ipc'] });
  child.on('exit', (code, signal) => {
    if (signal !== 'SIGTERM' && !timer && !stopping) console.log(`[dev] server exited (${code}); waiting for changes`);
    child = null;
  });
}

let stopping = false;
/** Ask the server to stop (it lets running uploads finish), and kill it if it doesn't within `ms`. */
function stopChild(ms = 5 * 60000) {
  if (!child) return;
  const c = child;
  stopping = true;
  c.once('exit', () => { stopping = false; });
  try { c.send('shutdown'); } catch { c.kill('SIGTERM'); }
  setTimeout(() => { if (c.exitCode === null) c.kill('SIGTERM'); }, ms).unref();
}

function restart(file) {
  clearTimeout(timer);
  timer = setTimeout(() => {
    console.log(`[dev] ${path.relative(root, file)} changed, restarting`);
    const go = () => { timer = null; start(); };
    if (child) { child.once('exit', go); stopChild(); } else go();
  }, 150);
}

for (const dir of watchDirs) {
  for (const f of fs.readdirSync(dir, { recursive: true })) {
    const file = path.join(dir, String(f));
    if (file.endsWith('.js')) mtimes.set(file, fs.statSync(file).mtimeMs);
  }
  fs.watch(dir, { recursive: true }, (_event, name) => {
    if (!name || !name.endsWith('.js')) return;
    const file = path.join(dir, name);
    let mtime = 0;
    try { mtime = fs.statSync(file).mtimeMs; } catch { /* deleted */ }
    if (mtimes.get(file) === mtime) return;
    mtimes.set(file, mtime);
    restart(file);
  });
}

// Version badge reads package.json and the git commit at startup, so restart on a bump or a new commit.
for (const rel of ['package.json', '.git/logs/HEAD']) {
  const file = path.join(root, rel);
  if (!fs.existsSync(file)) continue;
  fs.watchFile(file, { interval: 1000 }, (cur, prev) => { if (cur.mtimeMs !== prev.mtimeMs) restart(file); });
}

process.on('SIGINT', () => {
  if (!child) process.exit(0);
  console.log('[dev] stopping (running uploads finish first; press Ctrl+C again to stop now)');
  process.once('SIGINT', () => { child?.kill('SIGTERM'); process.exit(0); });
  child.once('exit', () => process.exit(0));
  stopChild();
});
start();
