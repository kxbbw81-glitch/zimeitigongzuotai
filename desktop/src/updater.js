/* ============================================================
   社媒工作台 · GitHub 热更新引擎（主进程）
   ------------------------------------------------------------
   机制：
   1) 启动 / 每 4 小时 / 手动菜单，请求 GitHub commits API（带 ETag 条件请求，
      304 不消耗配额），与本地 update.json 的 currentSha 比对；
   2) 不一致 = GitHub 上有新提交 → 通知渲染进程弹「发现新版本」横幅；
   3) 用户点「立即更新」→ 按 commit sha 从 codeload 下载 tar.gz，
      解包校验后落到 userData/versions/<sha>/，切换并重载——
      不重装、不动用户数据（localStorage 在 userData 的另一位置）。
   版本目录按 sha 隔离，Windows 下也不会有文件占用问题；旧版本只留 1 个可回退。
   ============================================================ */
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const REPO = {
  owner: process.env.MW_REPO_OWNER || 'kxbbw81-glitch',
  repo: process.env.MW_REPO_REPO || 'zimeitigongzuotai',
  branch: process.env.MW_REPO_BRANCH || 'main'
};
const API_BASE = 'https://api.github.com/repos/' + REPO.owner + '/' + REPO.repo;
const UA = 'shemei-workbench-desktop-updater';
const CHECK_INTERVAL = 4 * 60 * 60 * 1000;
const API_TIMEOUT = 20000;
const DOWNLOAD_TIMEOUT = 120000;
const KEEP_OLD = 1; // 除当前版本外额外保留几个旧版本（用于回退）

/* 只同步这些条目，更新包里多出来的文件一概不要——应用目录形状必须可控 */
const SYNC_ITEMS = ['index.html', 'plugin-install.html', 'css', 'js'];
const REQUIRED = ['index.html', 'js/app.js', 'js/store.js', 'css/app.css'];

function copyItems(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const item of SYNC_ITEMS) {
    const s = path.join(src, item);
    if (fs.existsSync(s)) fs.cpSync(s, path.join(dest, item), { recursive: true });
  }
}

/* ============================================================
   纯 Node 解包 tar.gz（不调用系统 tar）
   ------------------------------------------------------------
   为什么不用系统 tar：Windows 10/11 自带的 bsdtar 在没有控制台的子进程里
   拿不到代码页，无法把归档里的 UTF-8 文件名转成当前 locale，于是仓库里
   带中文的目录（分发版/）会逐条报 “Invalid empty pathname”，退出码 1，
   整包解压被判定失败——而实际上我们只需要根目录的 index.html/css/js。

   这里自己解 ustar / pax / GNU long name 三种格式：
   · 文件名按 UTF-8 原样还原，中文路径没有任何兼容问题；
   · 只落盘 SYNC_ITEMS 白名单内的条目，归档里其它内容（含 ../ 越界路径）
     一律丢弃，不写任何多余文件；
   · 不依赖外部命令，跨平台行为一致。
   ============================================================ */
const TAR_BLOCK = 512;

/* 归档里固定的字符串字段：NUL 截断后按 UTF-8 解码 */
function tarName(buf, off, len) {
  const slice = buf.subarray(off, off + len);
  const nul = slice.indexOf(0);
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8');
}

/* 数字字段：通常是八进制 ASCII，也可能是 base-256（首字节最高位为 1） */
function tarNumber(buf, off, len) {
  if (buf[off] & 0x80) {
    let v = buf[off] & 0x7f;
    for (let i = 1; i < len; i++) v = v * 256 + buf[off + i];
    return v;
  }
  const s = tarName(buf, off, len).trim();
  if (!s) return 0;
  const n = parseInt(s, 8);
  return isNaN(n) ? 0 : n;
}

/* pax 扩展头：一串 "<长度> <键>=<值>\n"，长度含自描述部分 */
function parsePax(buf) {
  const out = {};
  let i = 0;
  while (i < buf.length) {
    const sp = buf.indexOf(0x20, i);
    if (sp === -1) break;
    const len = parseInt(buf.subarray(i, sp).toString('ascii'), 10);
    if (!len || len <= 0 || i + len > buf.length) break;
    const rec = buf.subarray(sp + 1, i + len - 1).toString('utf8'); // 去掉结尾 \n
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/* 剥离顶层目录后是否属于要同步的条目 */
function isWanted(rel) {
  if (SYNC_ITEMS.indexOf(rel) !== -1) return true;
  return SYNC_ITEMS.some(function (item) { return rel.indexOf(item + '/') === 0; });
}

/**
 * 扫一遍 tar 数据，返回 { files: Map<相对路径,{dir,body}>, hasRoot: 是否存在零层条目 }
 * @param {Buffer} data  gunzip 之后的 tar 流
 * @param {number} strip 要剥掉的顶层目录层数
 */
function walkTar(data, strip) {
  const out = new Map();
  let off = 0;
  let pax = null;        // 挂在下一条目上的扩展属性
  let longName = null;   // GNU 'L' 长文件名
  let hasRoot = false;   // 归档里有没有「直接位于最外层」的条目

  while (off + TAR_BLOCK <= data.length) {
    const hdr = data.subarray(off, off + TAR_BLOCK);

    let blank = true;
    for (let i = 0; i < TAR_BLOCK; i++) { if (hdr[i] !== 0) { blank = false; break; } }
    if (blank) break; // 全零块 = 归档结束

    /* 校验和：chksum 字段本身按 8 个空格参与累加 */
    let sum = 0;
    for (let i = 0; i < TAR_BLOCK; i++) sum += (i >= 148 && i < 156) ? 0x20 : hdr[i];
    if (sum !== tarNumber(hdr, 148, 8)) throw new Error('更新包已损坏（校验和不符），请重新下载');

    const type = hdr[156] === 0 ? '0' : String.fromCharCode(hdr[156]);
    const size = tarNumber(hdr, 124, 12);
    const bodyStart = off + TAR_BLOCK;
    const bodyEnd = Math.min(bodyStart + size, data.length);
    const body = data.subarray(bodyStart, bodyEnd);
    off = bodyStart + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;

    if (type === 'x') { pax = parsePax(body); continue; }
    if (type === 'g') continue; // 全局扩展头：与白名单无关，跳过
    if (type === 'L') { longName = tarName(body, 0, body.length); continue; }
    if (type === 'K') continue;

    let name = tarName(hdr, 0, 100);
    const prefix = tarName(hdr, 345, 155); // ustar 的 prefix 字段
    if (prefix) name = prefix + '/' + name;
    if (pax && pax.path) name = pax.path;
    if (longName) name = longName;
    const paxSize = pax && pax.size ? parseInt(pax.size, 10) : 0;
    if (paxSize && paxSize !== size) off = bodyStart + Math.ceil(paxSize / TAR_BLOCK) * TAR_BLOCK;
    pax = null;
    longName = null;

    let rel = name.replace(/\\/g, '/');
    if (rel.indexOf('/') === 0) rel = rel.slice(1);
    if (rel && rel.indexOf('/') === -1) hasRoot = true;
    if (strip > 0) rel = rel.split('/').slice(strip).join('/');
    if (!rel) continue;
    if (rel.split('/').indexOf('..') !== -1) continue; // 越界路径直接丢弃

    if (type === '5') {
      /* 目录项：文件名常带结尾斜杠，归一到相对路径；不需要的目录直接略过
         （真正落盘时父目录由文件写入自动创建） */
      const dirRel = rel.replace(/\/+$/, '');
      if (dirRel && isWanted(dirRel)) out.set(dirRel, { dir: true, body: null });
      continue;
    }
    /* 只认普通文件；符号链接/硬链接/设备文件一律不落盘 */
    if (type !== '0' && type !== '7') continue;
    if (!isWanted(rel)) continue;

    out.set(rel, { dir: false, body: body });
  }
  return { files: out, hasRoot: hasRoot };
}

/**
 * 解包 tar.gz 到 dest（只写 SYNC_ITEMS 白名单）
 * @param {Buffer} gz  codeload 下载的原始字节
 * @param {string} dest 目标目录
 */
function extractTarGz(gz, dest) {
  let data;
  try {
    data = zlib.gunzipSync(gz);
  } catch (e) {
    throw new Error('更新包解压失败：下载内容损坏或不完整，请重试');
  }
  if (!data.length) throw new Error('更新包解压失败：内容为空，请重试');

  /* codeload 的归档固定是 <repo>-<sha>/ 单层，正常按 1 层剥；
     若归档里存在「直接在最外层」的条目，说明没有包装层，按 0 层重解。 */
  const probe = walkTar(data, 1);
  const entries = probe.hasRoot ? walkTar(data, 0).files : probe.files;

  const root = path.resolve(dest);
  fs.mkdirSync(root, { recursive: true });
  let files = 0;
  for (const [rel, ent] of entries) {
    const abs = path.resolve(root, rel);
    if (abs !== root && abs.indexOf(root + path.sep) !== 0) continue; // 双保险
    if (ent.dir) { fs.mkdirSync(abs, { recursive: true }); continue; }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, ent.body);
    files++;
  }
  if (!files) throw new Error('更新包里没有可用的程序文件，可能不是仓库快照');
  return { files: files };
}

class Updater {
  /**
   * @param {string} userData app.getPath('userData')
   * @param {(msg:string)=>void} log
   */
  constructor(userData, log) {
    this.versionsDir = path.join(userData, 'versions');
    this.stateFile = path.join(userData, 'update.json');
    this.log = log || function () {};
    this.state = this._load();
  }

  _load() {
    try {
      return Object.assign(
        { currentSha: null, etag: null, lastCheckAt: null, lastError: null, available: null },
        JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))
      );
    } catch (e) {
      return { currentSha: null, etag: null, lastCheckAt: null, lastError: null, available: null };
    }
  }

  _save() {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2) + '\n');
  }

  versionDir(sha) { return path.join(this.versionsDir, sha); }

  /* 首次启动：把安装包内置种子（resources/app-seed）铺到 versions/<seedSha>/ */
  seed(seedDir) {
    let sha = 'seed';
    try {
      sha = JSON.parse(fs.readFileSync(path.join(seedDir, 'seed.json'), 'utf8')).sha || 'seed';
    } catch (e) { /* 没有种子信息就用兜底 sha */ }
    const dest = this.versionDir(sha);
    if (!fs.existsSync(path.join(dest, 'index.html'))) {
      copyItems(seedDir, dest);
      this.log('seed copied to ' + dest);
    }
    if (!this.state.currentSha) { this.state.currentSha = sha; this._save(); }
    return sha;
  }

  /* ---------- 检查更新 ---------- */
  async check(force) {
    this.state.lastError = null;
    const headers = { 'User-Agent': UA, Accept: 'application/vnd.github+json' };
    if (this.state.etag && !force) headers['If-None-Match'] = this.state.etag;

    let res;
    try {
      res = await fetch(API_BASE + '/commits/' + REPO.branch, {
        headers,
        signal: AbortSignal.timeout(API_TIMEOUT)
      });
    } catch (e) {
      this.state.lastError = '网络不通：' + (e && e.message ? e.message : e);
      this._save();
      return { type: 'error', message: this.state.lastError };
    }

    if (res.status === 304) {
      this.state.lastCheckAt = Date.now();
      this._save();
      return { type: 'up-to-date' };
    }
    if (res.status === 403 || res.status === 429) {
      this.state.lastError = 'GitHub 接口限流，请稍后再试';
      this._save();
      return { type: 'error', message: this.state.lastError };
    }
    if (!res.ok) {
      this.state.lastError = '检查更新失败：HTTP ' + res.status;
      this._save();
      return { type: 'error', message: this.state.lastError };
    }

    const etag = res.headers.get('etag');
    if (etag) this.state.etag = etag;
    const data = await res.json();
    const latest = {
      sha: data.sha,
      message: String((data.commit && data.commit.message) || '').split('\n')[0],
      date: (data.commit && data.commit.author && data.commit.author.date) || '',
      author: (data.commit && data.commit.author && data.commit.author.name) || ''
    };
    this.state.lastCheckAt = Date.now();

    if (latest.sha && latest.sha !== this.state.currentSha) {
      this.state.available = latest;
      this._save();
      return Object.assign({ type: 'available' }, latest);
    }
    this.state.available = null;
    this._save();
    return { type: 'up-to-date' };
  }

  /* ---------- 下载并应用 ---------- */
  async apply(onProgress) {
    const target = this.state.available;
    if (!target || !target.sha) throw new Error('当前没有待安装的更新');
    const sha = target.sha;
    const dest = this.versionDir(sha);
    onProgress = onProgress || function () {};

    /* 已经下载过这个版本（比如上次装到一半）——直接切换 */
    if (fs.existsSync(path.join(dest, 'index.html'))) {
      return this._switch(sha);
    }

    onProgress({ phase: 'downloading', percent: 5 });
    const url = 'https://codeload.github.com/' + REPO.owner + '/' + REPO.repo + '/tar.gz/' + sha;
    let buf;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      buf = Buffer.from(await res.arrayBuffer());
    } catch (e) {
      throw new Error('下载更新包失败：' + (e && e.message ? e.message : e));
    }
    onProgress({ phase: 'extracting', percent: 55 });

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-update-'));
    try {
      const ex = path.join(tmp, 'x');
      extractTarGz(buf, ex); // 内部剥掉 repo-sha/ 顶层目录

      for (const f of REQUIRED) {
        if (!fs.existsSync(path.join(ex, f))) throw new Error('更新包缺少关键文件：' + f);
      }
      const html = fs.readFileSync(path.join(ex, 'index.html'), 'utf8');
      if (html.indexOf('社媒工作台') === -1) throw new Error('更新包内容校验未通过');

      fs.rmSync(dest, { recursive: true, force: true });
      copyItems(ex, dest);
      onProgress({ phase: 'installing', percent: 90 });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    return this._switch(sha);
  }

  _switch(sha) {
    const prev = this.state.currentSha;
    this.state.currentSha = sha;
    this.state.available = null;
    this._save();
    this._prune();
    return { type: 'applied', sha: sha, prev: prev };
  }

  /* 只保留当前版本 + 最多 KEEP_OLD 个旧版本，其余删掉 */
  _prune() {
    let names = [];
    try {
      names = fs.readdirSync(this.versionsDir).filter(function (n) {
        return fs.statSync(path.join(this.versionsDir, n)).isDirectory();
      }, this);
    } catch (e) { return; }
    const dirs = names.map(function (n) {
      return { name: n, mtime: fs.statSync(path.join(this.versionsDir, n)).mtimeMs };
    }, this).sort(function (a, b) { return b.mtime - a.mtime; });
    const keep = new Set([this.state.currentSha].filter(Boolean));
    let extra = 0;
    for (const d of dirs) {
      if (keep.has(d.name)) continue;
      if (extra < KEEP_OLD) { keep.add(d.name); extra++; continue; }
      fs.rmSync(path.join(this.versionsDir, d.name), { recursive: true, force: true });
      this.log('pruned old version ' + d.name.slice(0, 7));
    }
  }

  repoUrl() { return 'https://github.com/' + REPO.owner + '/' + REPO.repo; }
}

module.exports = {
  Updater: Updater,
  REPO: REPO,
  CHECK_INTERVAL: CHECK_INTERVAL,
  extractTarGz: extractTarGz // 供 scripts/test-extract.mjs 与自检复用
};
