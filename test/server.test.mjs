// End-to-end tests of server.mjs over HTTP. Each run starts the real server as a child process
// with throwaway home, state and transcript folders. Nothing here starts Claude, Warp, an
// editor or a dialog: endpoints that would are only checked for what they refuse. Sessions in
// tmux run a stand-in for Claude Code, on a tmux socket of the tests' own (skipped without tmux).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { findTmux } from '../terminals.mjs';

const SERVER = join(import.meta.dirname, '..', 'server.mjs');
const SESSION = '11111111-2222-3333-4444-555555555555';
const root = mkdtempSync(join(tmpdir(), 'claude-monitor-test-'));
const home = join(root, 'home');
const monitorHome = join(root, 'monitor');
const projects = join(root, 'projects');
const work = join(root, 'work');
const fakeClaude = join(root, 'claude');
const fakeLog = join(root, 'claude-log.txt');
const tmux = findTmux();
const tmuxSocket = `claude-monitor-test-server-${process.pid}`;
let port, base, server, token;

// --- helpers -------------------------------------------------------------------------------

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); });
});

// Raw request, so tests can set Host/Origin freely and keep paths like /../ as they are.
function request(method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data, json: () => JSON.parse(data) }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

const hook = (ev, path = '/hook') => request('POST', path, { headers: { 'content-type': 'application/json' }, body: { session_id: SESSION, ...ev } });
const act = (path, body = {}, { withToken = true, origin } = {}) => request('POST', path, {
  headers: { 'content-type': 'application/json', origin: origin ?? base, ...(withToken ? { 'x-monitor-token': token } : {}) }, body,
});
const sessionNow = async () => (await request('GET', '/api/sessions')).json().find((s) => s.id === SESSION);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check, label, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await sleep(50);
  }
}

async function startServer() {
  server = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env, HOME: home, CLAUDE_MONITOR_HOME: monitorHome, CLAUDE_PROJECTS_DIR: projects, PORT: String(port), PERMISSION_WAIT_MS: '1500',
      CLAUDE_MONITOR_TMUX: tmux ?? '', CLAUDE_MONITOR_TMUX_SOCKET: tmuxSocket, CLAUDE_MONITOR_CLAUDE: fakeClaude, SHELL: '/bin/sh', FAKE_LOG: fakeLog,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
  await waitFor(() => request('GET', '/api/token').then((r) => r.status === 200, () => false), 'the server to start');
  token = (await request('GET', '/api/token')).json().token;
}

async function stopServer() {
  const exited = new Promise((r) => server.once('exit', r));
  server.kill('SIGTERM');
  await exited;
}

// An open dashboard tab, which is what makes the server hold permission requests.
function openDashboard() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/events', headers: { host: `127.0.0.1:${port}` } }, (res) => {
      res.once('data', () => resolve(() => req.destroy()));
    });
  });
}

before(async () => {
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  const dir = join(projects, '-work');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(work, 'a.txt'), 'after\n');
  const lines = [
    { type: 'ai-title', aiTitle: 'Fixture session' },
    { type: 'user', timestamp: new Date().toISOString(), cwd: work, gitBranch: 'main', message: { role: 'user', content: 'Change a.txt' } },
    { type: 'assistant', timestamp: new Date().toISOString(), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: join(work, 'a.txt'), old_string: 'before', new_string: 'after' } }] } },
    { type: 'assistant', timestamp: new Date().toISOString(), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done: **a.txt** changed.' }] } },
  ];
  writeFileSync(join(dir, `${SESSION}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  // A stand-in for Claude Code: records its arguments and what's typed into it, and writes the
  // session file Claude Code would ($HOME is the throwaway home).
  writeFileSync(fakeClaude, `#!/bin/bash
id=""
while [ $# -gt 0 ]; do
  case "$1" in --session-id|--resume) id="$2"; shift 2 ;; --model) shift 2 ;; --) shift; break ;; *) break ;; esac
done
printf 'START %s %s\\n' "$id" "$*" >> "$FAKE_LOG"
mkdir -p "$HOME/.claude/sessions"
printf '{"sessionId":"%s","cwd":"%s"}' "$id" "$PWD" > "$HOME/.claude/sessions/$$.json"
stty -echo
exec cat >> "$FAKE_LOG"
`);
  chmodSync(fakeClaude, 0o755);
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  await startServer();
});

after(async () => {
  if (server.exitCode === null) await stopServer();
  if (tmux) { try { execFileSync(tmux, ['-L', tmuxSocket, 'kill-server'], { stdio: 'ignore' }); } catch { /* not started */ } }
  rmSync(root, { recursive: true, force: true });
});

// --- tests ---------------------------------------------------------------------------------

test('loads recent sessions from transcripts', async () => {
  const s = await sessionNow();
  assert.equal(s.status, 'idle');
  assert.equal(s.title, 'Fixture session');
  assert.equal(s.lastPrompt, 'Change a.txt');
  assert.equal(s.lastResponse, 'Done: **a.txt** changed.');
  assert.equal(s.branch, 'main');
  const d = (await request('GET', `/api/sessions/${SESSION}`)).json();
  assert.deepEqual(d.files.map((f) => f.path), [join(work, 'a.txt')]);
  assert.equal(d.turnEnded, true);
});

test('refuses other hosts, cross-site hook posts, bad JSON and unknown paths', async () => {
  assert.equal((await request('GET', '/api/sessions', { headers: { host: 'evil.example:80' } })).status, 403);
  assert.equal((await request('POST', '/hook', { headers: { origin: 'https://evil.example' }, body: {} })).status, 403);
  assert.equal((await request('POST', '/hook', { body: 'not json' })).status, 400);
  assert.equal((await request('GET', '/../server.mjs')).status, 404);
  assert.equal((await request('GET', '/nope')).status, 404);
  const icon = await request('GET', '/favicon-alert.svg');
  assert.equal(icon.status, 200);
  assert.equal(icon.headers['content-type'], 'image/svg+xml');
});

test('every page action needs the token and a same-origin Origin', async () => {
  for (const path of ['/api/hide', '/api/focus-warp', '/api/open-file', '/api/choose-folder', '/api/new-session',
    `/api/sessions/${SESSION}/rename`, `/api/sessions/${SESSION}/send`, `/api/sessions/${SESSION}/key`, '/api/permissions/x']) {
    assert.equal((await act(path, {}, { withToken: false })).status, 403, `${path} without token`);
    assert.equal((await act(path, {}, { origin: 'https://evil.example' })).status, 403, `${path} from another site`);
  }
});

test('hook events move a session through its statuses', async () => {
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'Do the thing', cwd: work });
  assert.equal((await sessionNow()).status, 'working');
  await hook({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission' });
  const s = await sessionNow();
  assert.equal(s.status, 'needs_you');
  assert.equal(s.need.kind, 'permission');
  await hook({ hook_event_name: 'Stop' });
  assert.equal((await sessionNow()).status, 'waiting');
});

test('running subagents are listed with the session, and the detail has their work', async () => {
  const dir = join(projects, '-work', SESSION, 'subagents');
  mkdirSync(dir, { recursive: true });
  const meta = { agentType: 'Explore', description: 'Find the config', toolUseId: 't9' };
  writeFileSync(join(dir, 'agent-a1.meta.json'), JSON.stringify(meta));
  const ts = new Date().toISOString();
  writeFileSync(join(dir, 'agent-a1.jsonl'), [
    { type: 'user', isSidechain: true, timestamp: ts, message: { role: 'user', content: 'Where is the config?' } },
    { type: 'assistant', isSidechain: true, timestamp: ts, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 's1', name: 'Grep', input: { pattern: 'config' } }] } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  await hook({ hook_event_name: 'Stop' }); // a finished turn recounts the running subagents
  assert.deepEqual((await sessionNow()).subagents, [{ agentId: 'a1', type: 'Explore', description: 'Find the config' }]);
  assert.equal((await sessionNow()).runningSubagents, 1);
  const a = (await request('GET', `/api/sessions/${SESSION}`)).json().subagents.find((x) => x.agentId === 'a1');
  assert.equal(a.prompt, 'Where is the config?');
  assert.deepEqual(a.tools.map((t) => t.tool), ['Grep']);
  writeFileSync(join(dir, 'agent-a1.meta.json'), JSON.stringify({ ...meta, finished: true }));
  await hook({ hook_event_name: 'Stop' });
  assert.deepEqual((await sessionNow()).subagents, [], 'a finished one leaves the list');
});

test('permission requests pass straight through when no dashboard is open', async () => {
  const res = await hook({ hook_event_name: 'PermissionRequest', tool_name: 'WebFetch', tool_input: { url: 'https://a.dev' } }, '/permission');
  assert.equal(res.status, 200);
  assert.equal(res.body, '', 'no decision: the terminal prompt carries on');
});

test('with a dashboard open, Allow and Deny answer the held hook once', async () => {
  const close = await openDashboard();
  try {
    for (const decision of ['allow', 'deny']) {
      const held = hook({ hook_event_name: 'PermissionRequest', tool_name: 'WebFetch', tool_input: { url: `https://${decision}.dev` } }, '/permission');
      const p = await waitFor(async () => (await sessionNow()).permissions[0], 'the held request');
      assert.equal((await act(`/api/permissions/${p.id}`, { decision: 'maybe' })).status, 400);
      assert.equal((await act(`/api/permissions/${p.id}`, { decision })).status, 200);
      assert.equal((await act(`/api/permissions/${p.id}`, { decision })).status, 409, 'answered once only');
      const out = JSON.parse((await held).body).hookSpecificOutput;
      assert.equal(out.hookEventName, 'PermissionRequest');
      assert.equal(out.decision.behavior, decision);
    }
  } finally {
    close();
  }
});

test('a held request is released by a terminal answer, or when the wait runs out', async () => {
  const close = await openDashboard();
  try {
    const input = { url: 'https://terminal.dev' };
    const held = hook({ hook_event_name: 'PermissionRequest', tool_name: 'WebFetch', tool_input: input }, '/permission');
    await waitFor(async () => (await sessionNow()).permissions.length, 'the held request');
    await hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }); // a different call
    assert.equal((await sessionNow()).permissions.length, 1, 'another tool finishing doesn’t release it');
    await hook({ hook_event_name: 'PostToolUse', tool_name: 'WebFetch', tool_input: input });
    assert.equal((await held).body, '', 'released with no decision');

    const started = Date.now();
    const timedOut = await hook({ hook_event_name: 'PermissionRequest', tool_name: 'WebFetch', tool_input: { url: 'https://slow.dev' } }, '/permission');
    assert.equal(timedOut.body, '');
    assert.ok(Date.now() - started >= 1400, 'held for the configured wait');
    assert.equal((await sessionNow()).permissions.length, 0);
  } finally {
    close();
  }
});

test('page actions validate their input', async () => {
  assert.equal((await act('/api/new-session', { cwd: join(root, 'missing'), prompt: 'hi' })).status, 400);
  assert.equal((await act('/api/new-session', { cwd: work, prompt: '  ' })).status, 400);
  assert.equal((await act(`/api/sessions/${SESSION}/rename`, { title: '   ' })).status, 400);
  assert.equal((await act('/api/sessions/no-such-session/rename', { title: 'x' })).status, 404);
  assert.equal((await act(`/api/sessions/${SESSION}/send`, { text: 'hi' })).status, 404, 'only sessions in the monitor’s tmux take messages');
  assert.equal((await act(`/api/sessions/${SESSION}/key`, { key: 'enter' })).status, 404);
  assert.equal((await request('GET', `/api/sessions/${SESSION}/screen`)).status, 404);
  assert.equal((await act('/api/open-file', { id: SESSION, path: '/etc/hosts' })).status, 404, 'only files the session changed');
  assert.equal((await act('/api/hide', { ids: ['../x'] })).status, 400);
  // Images are checked before anything starts.
  const png = { mediaType: 'image/png', data: 'iVBORw0KGgo=' };
  assert.equal((await act('/api/new-session', { cwd: work, prompt: 'hi', images: [{ mediaType: 'image/svg+xml', data: 'AAAA' }] })).status, 400);
  assert.equal((await act('/api/new-session', { cwd: work, prompt: 'hi', images: [{ mediaType: 'image/png', data: 'not base64!' }] })).status, 400);
  assert.equal((await act('/api/new-session', { cwd: work, prompt: 'hi', images: Array(6).fill(png) })).status, 400, 'at most 5 images');
});

test('dropped files: names and data are checked, and a file Spotlight can’t find is saved as a copy', async () => {
  assert.equal((await act('/api/locate-file', { name: '../etc', size: 1, modified: 0 })).status, 400);
  assert.equal((await act('/api/locate-file', { name: 'a.txt', size: 'big', modified: 0 })).status, 400);
  assert.equal((await act('/api/locate-file', { name: 'a.txt', size: 1, modified: 0 }, { withToken: false })).status, 403);
  const missing = await act('/api/locate-file', { name: `no-such-file-${process.pid}.txt`, size: 3, modified: 0 });
  assert.equal(missing.status, 200);
  assert.equal(missing.json().path, null);
  // Found where it is, without Spotlight: a file by name, size and time, a folder by name and time.
  const deck = join(home, 'Downloads', 'Project Green', 'final_deck');
  mkdirSync(deck, { recursive: true });
  writeFileSync(join(deck, 'notes.md'), 'hello');
  const at = (p) => Math.floor(statSync(p).mtimeMs);
  const locate = async (body) => (await act('/api/locate-file', body)).json().path;
  assert.equal(await locate({ name: 'final_deck', size: 128, modified: at(deck), folder: true }), deck);
  assert.equal(await locate({ name: 'notes.md', size: 5, modified: at(join(deck, 'notes.md')) }), join(deck, 'notes.md'));
  assert.equal(await locate({ name: 'notes.md', size: 6, modified: at(join(deck, 'notes.md')) }), null, 'a different size is a different file');
  assert.equal((await act('/api/save-file', { name: 'a/b.txt', data: 'aGk=' })).status, 400);
  assert.equal((await act('/api/save-file', { name: 'a.txt', data: 'aGk=', session: '../x' })).status, 400);
  assert.equal((await act('/api/save-file', { name: 'a.txt', data: 'not base64!' })).status, 400);
  const saved = await act('/api/save-file', { name: 'notes.txt', data: Buffer.from('hi').toString('base64'), session: SESSION });
  assert.equal(saved.status, 200);
  const { path } = saved.json();
  assert.ok(path.startsWith(join(monitorHome, 'uploads', SESSION) + '/') && path.endsWith('-notes.txt'));
  assert.equal(readFileSync(path, 'utf8'), 'hi');
});

test('a session started from the page runs in tmux and takes messages, images and keys', { skip: !tmux && 'tmux not installed' }, async () => {
  const log = () => { try { return readFileSync(fakeLog, 'utf8'); } catch { return ''; } };
  const png = { mediaType: 'image/png', data: 'iVBORw0KGgo=' };
  const res = await act('/api/new-session', { cwd: work, prompt: 'Hello there', images: [png] });
  assert.equal(res.status, 200, res.body);
  const { id } = JSON.parse(res.body);
  const s = await waitFor(async () => (await request('GET', '/api/sessions')).json().find((x) => x.id === id), 'the new session');
  assert.equal(s.status, 'working');
  assert.equal(s.lastPrompt, '[1 image] Hello there');
  assert.equal(s.terminal.live, true);
  assert.equal(s.terminal.here, true);
  assert.equal(s.terminal.attach, `tmux -L ${tmuxSocket} attach -t claude-${id.slice(0, 8)}`);
  // The image is saved as a file, and its path goes in the prompt after the text.
  const started = await waitFor(() => log().match(new RegExp(`START ${id} Hello there\n(\\S+\\.png)\n`)), 'Claude Code to start');
  const image = started[1];
  assert.ok(image.startsWith(join(monitorHome, 'uploads', id)), image);
  assert.equal(readFileSync(image).toString('base64'), png.data);

  await hook({ session_id: id, hook_event_name: 'Stop' });
  assert.equal((await act(`/api/sessions/${id}/send`, { text: 'Second message' })).status, 200);
  await waitFor(() => log().includes('Second message'), 'the message typed into the terminal');
  assert.equal((await act(`/api/sessions/${id}/key`, { key: 'rm -rf' })).status, 400);
  assert.equal((await act(`/api/sessions/${id}/key`, { key: 'escape' })).status, 200);
  assert.equal((await request('GET', `/api/sessions/${id}/screen`)).status, 200);
  // Waiting on a prompt: typing would pick options in it, so it's refused.
  await hook({ session_id: id, hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Allow?' });
  assert.equal((await act(`/api/sessions/${id}/send`, { text: 'no' })).status, 409);

  assert.equal((await act(`/api/sessions/${id}/end`)).status, 200);
  const ended = await waitFor(async () => { const x = (await request('GET', '/api/sessions')).json().find((y) => y.id === id); return x?.status === 'ended' && x; }, 'ended');
  assert.equal(ended.terminal.live, false);
  // A stopped session resumes on the next message, in a new tmux session.
  assert.equal((await act(`/api/sessions/${id}/send`, { text: 'Back again' })).status, 200);
  await waitFor(() => log().includes(`START ${id} Back again`), 'resumed with the message');
  await act(`/api/sessions/${id}/end`);
});

test('usage limits come from the freshest status line snapshot', async () => {
  const status = join(monitorHome, 'status');
  mkdirSync(status, { recursive: true });
  const snapshot = (pct) => JSON.stringify({ session_id: SESSION, rate_limits: { five_hour: { used_percentage: pct, resets_at: 1793790000 }, seven_day: { used_percentage: 4, resets_at: 1794294000 } } });
  writeFileSync(join(status, `${SESSION}.json`), snapshot(14));
  const limits = await waitFor(async () => (await request('GET', '/api/limits')).json(), 'limits', 5000);
  assert.deepEqual(limits.fiveHour, { pct: 14, resetsAt: 1793790000000 });
  assert.equal(limits.sevenDay.pct, 4);
});

test('spend adds up how much each session’s running total grew, and survives a restart', async () => {
  const status = join(monitorHome, 'status');
  const other = '99999999-2222-3333-4444-555555555555';
  const write = (id, usd) => writeFileSync(join(status, `${id}.json`), JSON.stringify({ session_id: id, cost: { total_cost_usd: usd } }));
  const today = async () => (await request('GET', '/api/spend')).json().today;
  write(SESSION, 1.5);
  await waitFor(async () => Math.abs(await today() - 1.5) < 1e-9, 'first total');
  write(SESSION, 2); // the same session, 50 cents later
  write(other, 0.25);
  await waitFor(async () => Math.abs(await today() - 2.25) < 1e-9, 'growth only');
  await sleep(1300); // saved about a second after a change
  await stopServer();
  await startServer();
  await sleep(300); // the first scan of snapshots it has already counted
  const s = (await request('GET', '/api/spend')).json();
  assert.ok(Math.abs(s.today - 2.25) < 1e-9, `not counted twice after a restart (got ${s.today})`);
  assert.ok(Math.abs(s.week - 2.25) < 1e-9);
  assert.equal(s.days.length, 30);
});

test('a removed session stays removed across a restart and comes back on new activity', async () => {
  assert.equal((await act('/api/hide', { ids: [SESSION] })).status, 200);
  assert.equal(await sessionNow(), undefined);
  await sleep(1300); // state is saved about a second after a change
  await stopServer();
  await startServer();
  assert.equal(await sessionNow(), undefined, 'still removed after restart');
  await hook({ hook_event_name: 'SessionEnd', cwd: work });
  assert.equal(await sessionNow(), undefined, 'ending doesn’t bring it back');
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'Back again', cwd: work });
  assert.equal((await sessionNow())?.status, 'working');
});

test('quiet sessions close after 48 hours and drop off after 5 days, unless pinned', async () => {
  const QUIET = 'aaaaaaaa-0000-0000-0000-000000000001'; // 3 days quiet: closed
  const OLD = 'aaaaaaaa-0000-0000-0000-000000000002';   // 6 days quiet: forgotten
  const KEPT = 'aaaaaaaa-0000-0000-0000-000000000003';  // 6 days quiet, but pinned
  const day = 24 * 3600_000;
  const saved = (id, daysAgo) => ({ id, status: 'waiting', cwd: work, lastEventAt: Date.now() - daysAgo * day });
  await sleep(1300); // let the last test's changes be saved first
  await stopServer();
  const file = join(monitorHome, 'state.json');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  state.sessions.push(saved(QUIET, 3), saved(OLD, 6), saved(KEPT, 6));
  state.pinned = [KEPT];
  writeFileSync(file, JSON.stringify(state));
  await startServer();
  const byId = async () => new Map((await request('GET', '/api/sessions')).json().map((s) => [s.id, s]));
  let list = await byId();
  assert.equal(list.get(QUIET)?.closed, true);
  assert.equal(list.has(OLD), false);
  assert.equal(list.get(KEPT)?.pinned, true);
  assert.equal(list.get(KEPT)?.closed, false);
  assert.equal(list.get(SESSION)?.closed, false);

  assert.equal((await act(`/api/sessions/${QUIET}/pin`, { pinned: 'yes' })).status, 400);
  assert.equal((await act(`/api/sessions/${OLD}/pin`, { pinned: true })).status, 404);
  assert.equal((await act(`/api/sessions/${QUIET}/pin`, { pinned: true })).status, 200);
  assert.equal((await act(`/api/sessions/${QUIET}/pin`, { pinned: true }, { withToken: false })).status, 403);
  list = await byId();
  assert.equal(list.get(QUIET).closed, false, 'pinning reopens it');
  assert.equal((await act(`/api/sessions/${KEPT}/pin`, { pinned: false })).status, 200);
  await sleep(1300);
  await stopServer();
  await startServer();
  list = await byId();
  assert.equal(list.get(QUIET)?.pinned, true, 'pin survives a restart');
  assert.equal(list.has(KEPT), false, 'unpinned and over 5 days old: forgotten');
});
