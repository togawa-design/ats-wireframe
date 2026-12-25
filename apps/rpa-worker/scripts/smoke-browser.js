// コンテナの中で Chromium が起動できるかを確かめる（ベースイメージと npm の playwright の版がそろっているかの確認）。
// 媒体のサイトには一切つながない。ローカルのページ（data: URL）を開くだけ。
// 使い方: node scripts/smoke-browser.js（Cloud Build などで、作ったイメージの中で実行する）
const { chromium } = require('playwright');
const pkg = require('playwright/package.json');

(async () => {
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.goto('data:text/html,<title>smoke-ok</title>');
    const title = await page.title();
    if (title !== 'smoke-ok') throw new Error(`想定外のタイトル: ${title}`);
    console.log(`Chromium の起動を確認: playwright ${pkg.version} / chromium ${browser.version()} / node ${process.version}`);
  } catch (err) {
    console.error(`Chromium を起動できません: ${err.message}`);
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
  }
})();
