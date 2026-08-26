/**
 * e2e_real.js — 真实浏览器端到端测试（系统 Chrome + 本地扩展）
 *
 * 用法：
 *   node tests/e2e_real.js <url> [--scroll] [--timeout=N]
 *   示例：node tests/e2e_real.js http://127.0.0.1:8000/step2_test/test_comments.html
 *        node tests/e2e_real.js "https://www.bilibili.com/video/BV1xx411c7mD/" --scroll
 *        node tests/e2e_real.js "https://www.zhihu.com/question/20090894"
 *
 * 输出：扩展是否生效（🛡️ 悬浮按钮）、被标记评论数量与文本、Console 报错。
 */
'use strict';

const puppeteer = require('puppeteer-core');
const path = require('path');
const { spawn } = require('child_process');

const EXT = path.join(__dirname, '..', 'extension');
// Chrome for Testing：保留 --load-extension 等自动化 flag（普通 Chrome 151+ 已禁用）
const CHROME = '/tmp/cft/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';

const url = process.argv[2];
const scroll = process.argv.includes('--scroll');
const timeout = (process.argv.find((a) => a.startsWith('--timeout=')) || '--timeout=45000').split('=')[1];

if (!url) { console.error('用法: node tests/e2e_real.js <url> [--scroll] [--timeout=N]'); process.exit(1); }

(async () => {
  const PORT = 9444;
  const chrome = spawn(CHROME, [
    '--remote-debugging-port=' + PORT,
    '--no-sandbox',
    '--user-data-dir=' + path.join('/tmp', 'sb_e2e_' + Date.now()),
    `--load-extension=${EXT}`,
    'about:blank',
  ], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 3500));
  const browser = await puppeteer.connect({ browserURL: 'http://127.0.0.1:' + PORT, defaultViewport: null });

  const page = await browser.newPage();
  const logs = [];
  page.on('console', (m) => logs.push(m.type() + ': ' + m.text()));
  page.on('pageerror', (e) => logs.push('PAGEERROR: ' + e.message));

  const t0 = Date.now();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });

  // 等待扩展注入（🛡️ 悬浮按钮出现即脚本启动）
  let fab = false;
  try { await page.waitForSelector('.sb-fab', { timeout: 10000 }); fab = true; } catch (e) {}
  // 给评论监听留出处理时间（MutationObserver 节流 300ms + 空闲批处理）
  await new Promise((r) => setTimeout(r, 3000));

  // 可选：滚动以触发评论区懒加载
  if (scroll) {
    for (let i = 0; i < 6; i++) {
      await page.evaluate(() => window.scrollBy(0, document.body.scrollHeight / 6));
      await new Promise((r) => setTimeout(r, 1200));
    }
    // B 站评论区需要点击展开
    try {
      await page.evaluate(() => {
        const btns = [...document.querySelectorAll('div')].filter((d) => /查看全部.*评论/.test(d.textContent || ''));
        (btns[0] || {}).click && btns[0].click();
      });
      await new Promise((r) => setTimeout(r, 2000));
      for (let i = 0; i < 3; i++) {
        await page.evaluate(() => window.scrollBy(0, 1500));
        await new Promise((r) => setTimeout(r, 1200));
      }
    } catch (e) {}
  }

  // 采集结果
  const result = await page.evaluate(() => {
    const flagged = [...document.querySelectorAll('.sb-flagged-comment')].map((el) => (el.textContent || '').replace(/\s+/g, ' ').slice(0, 60));
    const badges = [...document.querySelectorAll('.sb-flag-badge')].map((b) => b.textContent);
    const cards = document.querySelectorAll('.sb-hide-card').length;
    const hidden = document.querySelectorAll('[data-sb-hidden]').length;
    const fab = !!document.querySelector('.sb-fab');
    const status = (document.querySelector('#sb-status') || {}).textContent || '';
    return { flagged, badges, cards, hidden, fab, status };
  });

  console.log('URL:', url);
  console.log('耗时:', Date.now() - t0 + 'ms | 悬浮按钮:', result.fab ? '✅ 已注入' : '❌ 未注入');
  console.log('标记徽标:', result.badges.length, JSON.stringify(result.badges.slice(0, 8)));
  console.log('被标记评论数:', result.flagged.length);
  for (const f of result.flagged.slice(0, 10)) console.log('  -', f);
  console.log('隐藏卡片:', result.cards, '| data-sb-hidden:', result.hidden);

  const errs = logs.filter((l) => /error|failed|不可用|加载失败/i.test(l)).slice(0, 6);
  console.log('关键日志:');
  for (const l of errs) console.log('  ', l.slice(0, 140));

  await browser.disconnect();
  chrome.kill();
  process.exit(fab && (result.badges.length > 0 || result.cards > 0 || result.flagged.length > 0) ? 0 : 1);
})().catch((e) => { console.error('E2E 失败:', e.message); process.exit(2); });
