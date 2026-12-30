import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import fileApi from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { checkRepo, snapshot, changes } from '../lib/changes.mjs';

async function repo(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'traedesk-diff-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 2 }));
  const cwd = path.join(dir, '测试 repo');
  const store = path.join(dir, 'data');
  await fs.mkdir(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true, stdio: 'pipe' });
  git('init', '-q');
  return {
    cwd, store, git,
    write: (file, data) => fs.writeFile(path.join(cwd, file), data),
    file: name => path.join(cwd, name)
  };
}

test('empty worktree, dirty and staged state, new files, missing files and Unicode', async t => {
  const { cwd, store, git, write, file } = await repo(t);
  assert.equal(await checkRepo(cwd), await fs.realpath(cwd));
  await snapshot(cwd, store);
  assert.equal(await changes(cwd, store), '');
  await write('origin.md', 'staged\n');
  git('add', 'origin.md');
  await write('origin.md', 'working\n');
  await write('before', 'gone\n');
  await snapshot(cwd, store);
  const index = await fs.readFile(file('.git/index'));
  const objects = git('count-objects', '-v');
  await write('origin.md', 'new\n');
  await fs.unlink(file('before'));
  await write('中文 空格.js', 'now\n');
  await write('empty', '');
  const out = await changes(cwd, store);
  assert.match(out, /diff --git a\/中文 空格\.js b\/中文 空格\.js/);
  assert.match(out, /--- \/dev\/null\n\+\+\+ b\/中文 空格\.js/);
  assert.match(out, /-working\n\+new/);
  assert.doesNotMatch(out, /staged/);
  assert.match(out, /--- a\/before\n\+\+\+ \/dev\/null/);
  assert.match(out, /diff --git a\/empty b\/empty/);
  assert.equal(out, await changes(cwd, store));
  assert.deepEqual(await fs.readFile(file('.git/index')), index);
  assert.deepEqual(git('count-objects', '-v'), objects);
});

test('ignore sensitive, ignored, oversize and binary content', async t => {
  const { cwd, store, file, write } = await repo(t);
  await write('.gitignore', 'skip\n');
  await write('.env.development', 'private');
  await write('x.key', 'private');
  await write('skip', 'private');
  await write('large', 'x'.repeat(1024 * 1024 + 1));
  await write('data.bin', Buffer.from('\0private'));
  await fs.mkdir(file('node_modules'));
  await write('node_modules/config', 'private');
  await snapshot(cwd, store);
  const baseline = await fs.readFile(path.join(store, 'baseline.json'), 'utf8');
  assert.doesNotMatch(baseline, /private/);
  await write('data.bin', Buffer.from('\0private2'));
  const out = await changes(cwd, store);
  assert.doesNotMatch(out, /private/);
  assert.match(out, /data\.bin/);
  assert.match(out, /未比较/);
});

test('skip tracked descendants of symlinks and Windows directory junctions', async t => {
  const { cwd, store, file, write, git } = await repo(t);
  await fs.mkdir(file('external'));
  await write('external/readme', 'original\n');
  git('add', 'external/readme');
  await snapshot(cwd, store);
  await fs.rename(file('external'), file('moved'));
  await fs.writeFile(path.join(store, 'readme'), 'private');
  try {
    await fs.symlink(store, file('external'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    if (e.code !== 'EPERM') throw e;
    // Sandboxed Windows environments can refuse junction creation. Simulate the
    // Node lstat contract on a real directory and ensure no child data leaks.
    t.diagnostic('Junction creation denied, exercising the lstat guard with a simulated junction.');
    await fs.mkdir(file('external'));
    await write('external/readme', 'private');
    const original = fileApi.lstat;
    const replacement = t.mock.method(fileApi, 'lstat', async (name, ...args) =>
      path.relative(name, file('external')) === '' ? { isSymbolicLink: () => true } : original(name, ...args));
    syncBuiltinESMExports();
    t.after(() => { replacement.mock.restore(); syncBuiltinESMExports(); });
  }
  const out = await changes(cwd, store);
  assert.doesNotMatch(out, /private|a\/external\/readme/);
  assert.match(out, /未比较/);
});

test('Git workspace settings must not trigger arbitrary hooks, filters or external diff', async t => {
  const { cwd, store, write, file, git } = await repo(t);
  await write('.gitattributes', '*.js filter=x diff=x\n');
  await write('script.js', 'first\n');
  git('add', 'script.js');
  for (const option of ['filter.x.clean', 'filter.x.smudge', 'diff.x.command', 'diff.x.textconv', 'diff.external', 'core.fsmonitor']) {
    git('config', option, 'echo unexpected > invoked');
  }
  await snapshot(cwd, store);
  await write('script.js', 'second\n');
  assert.match(await changes(cwd, store), /-first\n\+second/);
  await assert.rejects(fs.stat(file('invoked')), { code: 'ENOENT' });
});

test('preserve source lines resembling unified diff headers and enforce output limits', async t => {
  const { cwd, store, write } = await repo(t);
  await write('auth.ts', '-- a/123\n');
  await snapshot(cwd, store);
  await write('auth.ts', '++ b/123\n');
  await write('huge.txt', 'x'.repeat(500000));
  const out = await changes(cwd, store);
  assert.match(out, /--- a\/123\n\+\+\+ b\/123/);
  assert.match(out, /已截断/);
  assert.ok(out.length < 321000);
});

test('reject invalid project roots, nested storage and baselines from another repo', async t => {
  const { cwd, store, file } = await repo(t);
  const other = await repo(t);
  await fs.mkdir(file('nested'));
  await assert.rejects(checkRepo(file('nested')), /Git/);
  await assert.rejects(checkRepo('relative'), /绝对路径/);
  await assert.rejects(snapshot(cwd, file('nested')), /项目外/);
  await snapshot(cwd, store);
  await assert.rejects(changes(other.cwd, store), /不一致/);
});
