import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../server.mjs';

const run = promisify(execFile);
const taskPath = id => '/api/tasks/' + encodeURIComponent(id);

// 每个用例独占临时数据目录和随机端口。禁用 CLI，避免探测或调用本机的真实账号。
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'traedesk-test-'));
  const options = { port: 0, dataDir: join(root, 'data'), cliPath: null, demoDelay: 80 };
  let server;
  t.after(async () => {
    try {
      await server?.close();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  async function restart() {
    await server?.close();
    server = undefined;
    server = await startServer(options);
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  }
  await restart();

  async function request(path, body, headers = {}) {
    const init = { signal: AbortSignal.timeout(6000) };
    if (body !== undefined) {
      init.method = 'POST';
      init.body = JSON.stringify(body);
      init.headers = {
        'Content-Type': 'application/json',
        'X-TraeDesk': '1',
        Origin: server.url,
        ...headers,
      };
    }
    return fetch(server.url + path, init);
  }

  async function api(path, body) {
    const res = await request(path, body);
    const raw = await res.text();
    assert.ok(res.ok, path + ' HTTP ' + res.status + ' ' + raw.slice(0, 500));
    const result = JSON.parse(raw);
    if (body !== undefined) assert.equal(result.ok, true, path);
    return result;
  }

  async function reject(path, body, headers) {
    const res = await request(path, body, headers);
    assert.ok(res.status >= 400 && res.status < 500, path + ' 意外返回 ' + res.status);
    const result = await res.json();
    assert.ok(typeof result.error === 'string' && result.error.trim(), path + ' 需要错误说明');
  }

  async function demo() {
    const { id } = await api('/api/tasks', { demo: true });
    assert.ok(id, '创建演练应返回任务编号');
    return taskPath(id);
  }

  async function waitFor(path, expected) {
    const deadline = performance.now() + 7000;
    let task;
    do {
      task = await api(path);
      if (task.status === expected) return task;
      if (['failed', 'blocked', 'done'].includes(task.status)) break;
      await delay(30);
    } while (performance.now() < deadline);
    assert.fail(path + ' 预期 ' + expected + '，实际 ' + task.status + ' ' + (task.error || ''));
  }

  return { root, restart, request, api, reject, demo, waitFor };
}

test('拒绝跨源写入、错误请求头和缺少 CLI 的真实任务', async t => {
  const { root, api, reject } = await fixture(t);
  const initial = await api('/api/state');
  assert.equal(initial.cli.ready, false);
  assert.deepEqual(initial.tasks, []);
  const change = { paused: !initial.paused };
  await reject('/api/pause', change, { Origin: 'https://example.invalid' });
  await reject('/api/pause', change, { 'X-TraeDesk': '0' });
  await reject('/api/pause', change, { 'Content-Type': 'text/plain' });

  // 使用独立、有效的空仓库，避免因路径不存在而误判 CLI 检查通过。
  const project = join(root, '临时 Git 项目');
  await mkdir(project);
  const git = (...args) => run('git', args, { cwd: project, windowsHide: true });
  await git('init', '--quiet', '--template=');
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'core.hooksPath=' + join(root, 'disabled-hooks'),
    'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'fixture');
  await reject('/api/tasks', { title: '禁用 CLI 测试', project, prompt: '只读检查', confirm: true });
  const state = await api('/api/state');
  assert.equal(state.paused, initial.paused);
  assert.deepEqual(state.tasks, []);
});

test('暂停时排队，允许停止和重试，执行中停止后不会自行变为待审', async t => {
  const { api, reject, demo, waitFor } = await fixture(t);
  await api('/api/pause', { paused: true });
  const path = await demo();
  assert.equal((await api(path)).status, 'queued');
  await reject(path + '/review', { verdict: 'pass', text: '过早验收' });
  await api(path + '/stop', {});
  assert.equal((await api(path)).status, 'stopped');
  await api(path + '/retry', {});
  assert.equal((await api(path)).status, 'queued');
  await api('/api/pause', { paused: false });
  await waitFor(path, 'running');
  await api(path + '/stop', {});
  await waitFor(path, 'stopped');
  // 超过一轮模拟事件的总延时，覆盖停止后仍有异步回调返回的情况。
  await delay(850);
  assert.equal((await api(path)).status, 'stopped');
});

test('演练产生改动和日志，最多返工三次，验收和备注可跨重启保留', async t => {
  const { api, reject, demo, waitFor, request, restart } = await fixture(t);
  await api('/api/pause', { paused: false });
  const path = await demo();
  const first = await waitFor(path, 'review');
  assert.equal(first.demo, true);
  assert.equal(first.round, 1);
  assert.ok(first.events.some(e => e.time && e.actor && e.kind && e.text));
  assert.ok(first.report.trim());
  assert.match((await api(path + '/diff')).diff, /^diff --git /m);
  const log = await request(path + '/log');
  assert.equal(log.status, 200);
  assert.ok((await log.text()).trim());

  await reject(path + '/review', { verdict: 'rework', text: '  ' });
  const note = '下一轮请补充边界用例';
  await api(path + '/note', { text: note });
  for (let round = 2; round <= 4; round++) {
    const text = '请完成第 ' + round + ' 轮修订';
    await api(path + '/review', { verdict: 'rework', text });
    const current = await waitFor(path, 'review');
    assert.equal(current.round, round);
    assert.equal(current.reviews.length, round - 1);
    assert.equal(current.reviews.at(-1).verdict, 'rework');
    assert.equal(current.reviews.at(-1).text, text);
  }
  await reject(path + '/review', { verdict: 'rework', text: '超出上限' });
  await api(path + '/review', { verdict: 'pass', text: '验收通过' });
  await reject(path + '/note', { text: '不应写入已完成的任务' });
  await api('/api/pause', { paused: true });
  await restart();
  const state = await api('/api/state');
  assert.equal(state.paused, true);
  assert.equal(state.tasks.length, 1);
  assert.equal(state.tasks[0].id, first.id);
  assert.equal(state.tasks[0].status, 'done');
  const final = await api(path);
  assert.equal(final.status, 'done');
  assert.equal(final.round, 4);
  assert.equal(final.reviews.length, 4);
  assert.equal(final.reviews.at(-1).verdict, 'pass');
  assert.deepEqual(final.notes.map(n => n.text), [note]);
  assert.ok(final.report.trim());
});
