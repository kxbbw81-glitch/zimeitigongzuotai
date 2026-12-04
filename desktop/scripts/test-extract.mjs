/* 更新包解包自检：不启动 Electron，直接跑真实链路
   ------------------------------------------------------------
   1) 用 GitHub API 取 main 的最新 commit sha；
   2) 从 codeload 下载该 sha 的 tar.gz（和桌面版热更新完全一致的来源）；
   3) 用 updater.js 里的 extractTarGz 解包到临时目录；
   4) 断言根目录 index.html / js/app.js / css/app.css 都在，
      且归档里带中文的「分发版/」不会被写进来。

   这一步专门守住历史问题：Windows 自带 bsdtar 解 UTF-8 中文目录会整批
   报 “Invalid empty pathname” 并以非 0 退出，导致热更新失败。
   运行：node scripts/test-extract.mjs
*/
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { extractTarGz, REPO } = require('../src/updater.js');

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fail(msg) {
  console.error('[FAIL] ' + msg);
  process.exit(1);
}

async function main() {
  const api = `https://api.github.com/repos/${REPO.owner}/${REPO.repo}/commits/${REPO.branch}`;
  const res = await fetch(api, {
    headers: { 'User-Agent': 'shemei-workbench-extract-test', Accept: 'application/vnd.github+json' }
  });
  if (!res.ok) fail('取提交信息失败：HTTP ' + res.status);
  const sha = (await res.json()).sha;
  console.log('[1/4] main = ' + String(sha).slice(0, 7));

  const dl = await fetch(`https://codeload.github.com/${REPO.owner}/${REPO.repo}/tar.gz/${sha}`);
  if (!dl.ok) fail('下载更新包失败：HTTP ' + dl.status);
  const buf = Buffer.from(await dl.arrayBuffer());
  console.log('[2/4] 更新包 ' + (buf.length / 1024 / 1024).toFixed(2) + ' MB');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-extract-test-'));
  try {
    const dest = path.join(tmp, 'x');
    const r = extractTarGz(buf, dest);
    console.log('[3/4] 解出 ' + r.files + ' 个文件 → ' + dest);

    const must = ['index.html', 'js/app.js', 'js/store.js', 'css/app.css'];
    for (const f of must) {
      if (!fs.existsSync(path.join(dest, f))) fail('缺少关键文件：' + f);
    }
    if (fs.existsSync(path.join(dest, '分发版'))) fail('不该同步的目录被写进来了：分发版/');
    if (fs.existsSync(path.join(dest, 'desktop'))) fail('不该同步的目录被写进来了：desktop/');

    const html = fs.readFileSync(path.join(dest, 'index.html'), 'utf8');
    if (html.indexOf('社媒工作台') === -1) fail('index.html 内容校验未通过');

    /* 与安装时的白名单保持一致：只允许这四类条目出现 */
    const extra = fs.readdirSync(dest).filter((n) => ['index.html', 'plugin-install.html', 'css', 'js'].indexOf(n) === -1);
    if (extra.length) fail('出现白名单外的条目：' + extra.join(', '));

    console.log('[4/4] 校验通过：关键文件齐全，无多余条目');
    console.log('EXTRACT-TEST OK');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => fail(e && e.message ? e.message : String(e)));
