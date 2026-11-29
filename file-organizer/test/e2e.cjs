// OPFS(ブラウザ内の仮想ディスク)を「選んだフォルダ」に見立てて、実際の操作を通しで確認する
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const dir = path.join(__dirname, '..');
const srv = http.createServer((q, r) => { const f = path.join(dir, q.url === '/' ? 'index.html' : q.url.split('?')[0]);
  fs.readFile(f, (e, d) => { if (e) { r.statusCode = 404; r.end(); } else { r.setHeader('content-type', f.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8'); r.end(d); } }); });

async function run(forceCopy) {
  const b = await chromium.launch(); const page = await b.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message)); page.on('dialog', (d) => d.accept());
  await page.goto('http://localhost:' + srv.address().port + '/');
  await page.evaluate(async (forceCopy) => {
    const opfs = await navigator.storage.getDirectory();
    try { await opfs.removeEntry('t', { recursive: true }); } catch (e) {}
    const root = await opfs.getDirectoryHandle('t', { create: true });
    const put = async (p, text) => { const parts = p.split('/'); let d = root; for (const x of parts.slice(0, -1)) d = await d.getDirectoryHandle(x, { create: true });
      const w = await (await d.getFileHandle(parts.at(-1), { create: true })).createWritable(); await w.write(text); await w.close(); };
    await put('写真/a.jpg', 'SAME-PHOTO'); await put('未整理/a.jpg', 'SAME-PHOTO'); await put('未整理/メモ.txt', 'memo');
    await put('未整理/sub/Thumbs.db', 'x'); await put('未整理/sub/b.mp4', 'video'); await put('未整理/sub/メモ.txt', 'memo2');
    await root.getDirectoryHandle('空/中', { create: false }).catch(() => {});
    await (await root.getDirectoryHandle('空', { create: true })).getDirectoryHandle('中', { create: true });
    await (await root.getDirectoryHandle('#recycle', { create: true }));
    window.showDirectoryPicker = async () => root;
    __organizerState.forceCopy = forceCopy;
  }, forceCopy);
  await page.click('#pick'); await page.click('#scan');
  await page.waitForSelector('#report:not([hidden])');
  assert.match(await page.textContent('#report'), /重複ファイル: 1 件/);
  await page.check('#folders input[data-top="未整理"]');
  await page.click('#plan');
  const summary = await page.textContent('#planSummary');
  assert.match(summary, /移動 5 件/); // 重複1 + ごみ1 + 振り分け3
  await page.check('#confirm'); await page.click('#run');
  await page.waitForFunction(() => /完了:/.test(document.getElementById('runStatus').textContent));
  const tree = () => page.evaluate(async () => {
    const out = [];
    const walk = async (d, p) => { for await (const [n, h] of d.entries()) { const q = p + n; if (h.kind === 'directory') { out.push(q + '/'); await walk(h, q + '/'); } else out.push(q); } };
    await walk(await (await navigator.storage.getDirectory()).getDirectoryHandle('t'), ''); return out.filter((x) => !x.startsWith('_整理ログ/')).sort();
  });
  const after = await tree();
  console.log(forceCopy ? 'copy-mode' : 'move-mode', after.join(' | '));
  for (const f of ['写真/a.jpg', '_重複(確認用)/未整理/a.jpg', '_ごみ候補/未整理/sub/Thumbs.db', '整理済み/動画/', '#recycle/']) assert.ok(after.some((x) => x.startsWith(f)), f);
  assert.ok(after.includes('整理済み/書類/' + new Date().getFullYear() + '/メモ (2).txt') || after.some((x) => /メモ \(2\)\.txt$/.test(x)), '同名は連番');
  assert.ok(!after.some((x) => x.startsWith('未整理')) && !after.some((x) => x.startsWith('空')), '空フォルダは削除');
  // 元に戻す
  await page.click('#undo'); await page.waitForFunction(() => /完了:/.test(document.getElementById('undoStatus').textContent));
  const back = await tree();
  assert.deepEqual(back, ['#recycle/', '写真/', '写真/a.jpg', '未整理/', '未整理/a.jpg', '未整理/sub/', '未整理/sub/Thumbs.db', '未整理/sub/b.mp4', '未整理/sub/メモ.txt', '未整理/メモ.txt', '空/', '空/中/'].sort());
  assert.deepEqual(errs, []);
  await b.close();
}
srv.listen(0, async () => { try { await run(false); await run(true); console.log('e2e OK'); } catch (e) { console.error(e); process.exitCode = 1; } srv.close(); });
