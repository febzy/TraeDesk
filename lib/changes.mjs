import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const windows = process.platform === 'win32';
const MiB = 1024 * 1024;
const MAX_FILES = 6000, MAX_FILE = MiB, MAX_BYTES = 24 * MiB;
const MAX_OUTPUT = 320000;
const utf8 = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });
const gitName = windows ? 'git.exe' : 'git';
// Resolve Git independently of the selected worktree, including on Windows.
const gitBin = (process.env.PATH || '').split(path.delimiter)
  .filter(part => path.isAbsolute(part))
  .map(part => path.join(part, gitName)).find(file => existsSync(file));

async function git(cwd, args, diff = false) {
  if (!gitBin) throw new Error('未找到 Git，请先安装 Git 并将其加入 PATH。');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  Object.assign(env, {
    GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: windows ? 'NUL' : '/dev/null', GIT_NO_LAZY_FETCH: '1',
    GIT_CEILING_DIRECTORIES: path.dirname(cwd), LC_ALL: 'C'
  });
  try {
    const { stdout } = await run(gitBin, [
      '--no-pager', '--no-optional-locks', '-c', 'core.fsmonitor=false',
      '-c', 'core.untrackedCache=false', '-c', 'core.autocrlf=false', ...args
    ], { cwd, env, timeout: 25000, maxBuffer: 12 * MiB, windowsHide: true });
    return stdout;
  } catch (e) {
    if (diff && e.code === 1 && !e.signal) return e.stdout;
    if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('仓库文件列表或差异过大，无法完整显示。');
    if (e.killed) throw new Error('Git 读取超时，请检查仓库。');
    throw new Error(diff ? '生成差异失败。' : '请指定受信任的本地 Git 仓库根目录，并确认当前用户有权读取。');
  }
}

const local = p => typeof p === 'string' && path.isAbsolute(p) &&
  (!windows || /^[A-Za-z]:[\\/]/.test(p)) && !/[\x00-\x1f]/.test(p);
const same = (a, b) => path.relative(a, b) === '';
const inside = (root, p) => {
  const r = path.relative(root, p);
  return r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r);
};

export async function checkRepo(cwd) {
  if (!local(cwd)) throw new Error('请输入本机 Git 项目根目录的绝对路径。');
  const root = await fs.realpath(cwd).catch(() => null);
  const marker = root && path.join(root, '.git');
  const meta = marker && await fs.lstat(marker).catch(() => null);
  if (!local(root) || !meta || !(meta.isFile() || meta.isDirectory()) || meta.isSymbolicLink())
    throw new Error('未识别为本机 Git 仓库根目录，请检查路径和 .git。');
  const actual = (await git(root, ['rev-parse', '--show-toplevel'])).trimEnd();
  if (!local(actual) || !same(root, actual)) throw new Error('请选择 Git 仓库的实际根目录。');
  return root;
}

// Limit collection to conventional source files. These filters are not a secret scanner.
const privatePart = /^(?:\.git|node_modules|\.ssh|\.aws|\.gnupg|\.env.*|\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.docker|\.kube|\.azure|\.venv|__pycache__|id_(?:rsa|dsa|ed25519|ecdsa).*|(?:[._-]?secrets?|credentials?|service[-_]?account)(?:[._-].*)?|\.?(?:auth|tokens?)(?:\.(?:json|txt|ya?ml|toml))?|.*\.(?:pem|key|pfx|p12|keystore|jks|kdbx|ppk|der|env))$/i;
function permitted(name) {
  return name.length <= 2048 && !/[\\:\x00-\x1f\x7f\uFFFD]/u.test(name) &&
    name.split('/').every(part => part && part !== '.' && part !== '..' && !privatePart.test(part));
}

async function inspect(root, name, remaining) {
  let file = root, stat;
  for (const part of name.split('/')) {
    file = path.join(file, part);
    stat = await fs.lstat(file);
    if (stat.isSymbolicLink()) return null; // Includes Windows directory junctions.
  }
  if (!stat.isFile() || stat.nlink > 1 || stat.size > Math.min(MAX_FILE, remaining)) return null;
  const real = await fs.realpath(file);
  if (!same(file, real) || !inside(root, real)) return null;
  const fd = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const opened = await fd.stat();
    if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev ||
        !same(real, await fs.realpath(file))) return null;
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) return null;
    const data = bytes.subarray(0, bytesRead);
    const row = { name, size: bytesRead, mode: !!(opened.mode & 0o111) };
    if (!data.includes(0)) {
      try { row.text = utf8.decode(data); } catch { /* not UTF-8 */ }
    }
    if (row.text === undefined) row.binary = createHash('sha256').update(data).digest('hex');
    return row;
  } finally { await fd.close(); }
}

async function scan(root) {
  const listing = await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  const names = [...new Set(listing.split('\0').filter(Boolean))].sort();
  const rows = [], omitted = [];
  let budget = MAX_BYTES, filtered = 0;
  for (const name of names) {
    if (!permitted(name)) { filtered++; continue; }
    if (rows.length + omitted.length >= MAX_FILES) throw new Error('项目超过 6000 个候选文件，请缩小仓库范围后重试。');
    try {
      const row = await inspect(root, name, budget);
      if (!row) { omitted.push(name); continue; }
      budget -= row.size;
      rows.push(row);
    } catch (e) {
      if (!['ENOENT', 'ENOTDIR'].includes(e.code)) omitted.push(name);
    }
  }
  return { root, rows, omitted, filtered };
}

async function location(root, storageDir, create) {
  const dir = path.resolve(storageDir);
  if (!local(dir) || inside(root, dir)) throw new Error('快照目录须位于项目外。');
  if (create) {
    // Validate the existing parent first, before mkdir can follow an alias into cwd.
    let parent = dir;
    while (!existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent);
    if (!same(await fs.realpath(parent), parent)) throw new Error('请在项目外使用独立的快照目录。');
    await fs.mkdir(dir, { recursive: true });
  }
  const real = await fs.realpath(dir);
  if (!same(dir, real) || inside(root, real)) throw new Error('请在项目外使用独立的快照目录。');
  return path.join(real, 'baseline.json');
}

export async function snapshot(cwd, storageDir) {
  const root = await checkRepo(cwd);
  const filename = await location(root, storageDir, true);
  const data = await scan(root);
  const tmp = filename + '.' + randomUUID();
  await fs.writeFile(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
  try { await fs.rename(tmp, filename); }
  finally { await fs.rm(tmp, { force: true }); }
  return '已记录 ' + data.rows.length + ' 个文件。已过滤 ' + data.filtered +
    ' 项，跳过链接、超限或不可读文件 ' + data.omitted.length + ' 项。';
}

// Diff only changed text, with synthetic numeric filenames. Never feed source
// paths or user .gitattributes to a checkout, filter, external diff or hook.
async function render(directory, pairs) {
  if (!pairs.length) return '';
  const tmp = await fs.mkdtemp(path.join(directory, 'diff-'));
  try {
    for (const side of ['a', 'b']) {
      await fs.mkdir(path.join(tmp, side));
      for (const [i, pair] of pairs.entries()) {
        const row = pair[side];
        if (row) await fs.writeFile(path.join(tmp, side, String(i)), row.text,
          { flag: 'wx', mode: row.mode ? 0o700 : 0o600 });
      }
    }
    const out = await git(tmp, ['diff', '--no-index', '--no-renames', '--no-prefix',
      '--no-ext-diff', '--no-textconv', '--no-color', '--text', '--', 'a', 'b'], true);
    // Only rewrite headers. A source line may itself look like "--- a/123".
    let header = false;
    return out.replace(/^diff --git [ab]\/(\d+) [ab]\/\d+$|^@@ |^(--- a\/|\+\+\+ b\/)(\d+)$/gm,
      (line, pairId, prefix, n) => {
        if (pairId !== undefined) {
          header = true;
          return 'diff --git a/' + pairs[pairId].name + ' b/' + pairs[pairId].name;
        }
        if (line === '@@ ') header = false;
        return header && prefix ? prefix + pairs[n].name : line;
      });
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
}

export async function changes(cwd, storageDir) {
  const root = await checkRepo(cwd);
  const filename = await location(root, storageDir, false);
  const info = await fs.lstat(filename);
  if (!info.isFile() || info.size > 180 * MiB) throw new Error('基线文件异常，无法对比。');
  const before = JSON.parse(await fs.readFile(filename, 'utf8'));
  if (!same(root, before.root)) throw new Error('基线与当前 Git 项目不一致。');
  const after = await scan(root);
  const prior = new Map(before.rows.map(row => [row.name, row]));
  const current = new Map(after.rows.map(row => [row.name, row]));
  const omitted = new Set([...before.omitted, ...after.omitted]);
  const pairs = [], notes = [];
  let budget = 2 * MiB;
  for (const name of new Set([...prior.keys(), ...current.keys()])) {
    if (omitted.has(name)) continue;
    const a = prior.get(name), b = current.get(name);
    if (a && b && a.mode === b.mode && a.text === b.text && a.binary === b.binary) continue;
    if (a?.binary || b?.binary) {
      notes.push('二进制或非 UTF-8 文件' + (!a ? '新增' : !b ? '删除' : '变化') + '：' + name);
      continue;
    }
    const size = (a?.size || 0) + (b?.size || 0);
    if (size > budget || pairs.length >= 500) { omitted.add(name); continue; }
    budget -= size;
    pairs.push({ name, a, b });
  }
  if (omitted.size) notes.unshift('注意：' + omitted.size + ' 项因链接、体积限制或读取失败未比较。');
  if (before.filtered || after.filtered) notes.unshift('已排除敏感路径、依赖等文件，差异仅覆盖可比较的文件。');
  const value = [...notes, await render(path.dirname(filename), pairs)].join('\n');
  return value.length > MAX_OUTPUT ? value.slice(0, MAX_OUTPUT) + '\n[差异已截断，请在本地核对其余改动。]' : value;
}
