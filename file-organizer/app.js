/* ドライブ整理ツールの画面と実際のファイル操作(File System Access API)。
 * 計算ロジックは organizer.js。ここでは「調べる → 計画 → 移動 → 記録 → 元に戻す」を行う。 */
(function () {
  'use strict';
  const O = globalThis.Organizer;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const state = { root: null, files: [], dirs: [], protectedDirs: [], hashes: new Map(), plan: null, cancel: false, forceCopy: false };
  globalThis.__organizerState = state; // 自動テスト用

  if (typeof globalThis.showDirectoryPicker !== 'function') $('unsupported').hidden = false;

  // ---------- ファイル操作の下請け ----------
  async function getDir(root, parts, create) {
    let d = root;
    for (const p of parts) d = await d.getDirectoryHandle(p, { create: !!create });
    return d;
  }
  async function nameTaken(dir, name) {
    for (const fn of [() => dir.getFileHandle(name), () => dir.getDirectoryHandle(name)]) {
      try { await fn(); return true; } catch (e) { if (e.name !== 'NotFoundError' && e.name !== 'TypeMismatchError') throw e; }
    }
    return false;
  }
  async function uniqueName(dir, name) {
    if (!(await nameTaken(dir, name))) return name;
    for (let n = 2; ; n++) { const c = O.baseName(O.withSuffix(name, n)); if (!(await nameTaken(dir, c))) return c; }
  }
  /** ファイルを 1 つ移動し、実際の移動先パスを返す。同名があれば連番を付ける(上書きしない)。 */
  async function moveFile(root, from, to) {
    const fp = from.split('/'), tp = to.split('/');
    const srcDir = await getDir(root, fp.slice(0, -1));
    const dstDir = await getDir(root, tp.slice(0, -1), true);
    const name = await uniqueName(dstDir, tp[tp.length - 1]);
    const srcName = fp[fp.length - 1];
    const handle = await srcDir.getFileHandle(srcName);
    let moved = false;
    if (!state.forceCopy && typeof handle.move === 'function') {
      try { await handle.move(dstDir, name); moved = true; } catch (e) { moved = false; }
    }
    if (!moved) { // move が使えない環境: コピー → サイズ確認 → 元を削除(確認できなければ元は残す)
      const file = await handle.getFile();
      const dst = await dstDir.getFileHandle(name, { create: true });
      try {
        const w = await dst.createWritable();
        await file.stream().pipeTo(w);
        if ((await dst.getFile()).size !== file.size) throw new Error('コピー後のサイズが一致しません');
      } catch (e) { try { await dstDir.removeEntry(name); } catch (_) {} throw e; }
      await srcDir.removeEntry(srcName);
    }
    return tp.slice(0, -1).concat(name).join('/');
  }
  async function removeEmptyDir(root, path) {
    const parts = path.split('/');
    const parent = await getDir(root, parts.slice(0, -1));
    await parent.removeEntry(parts[parts.length - 1]); // 空でなければ失敗する(安全)
  }
  /** dir の中の空フォルダを再帰的に削除し、dir 自体が空なら true */
  async function pruneEmpty(dir) {
    let empty = true;
    for await (const [name, h] of dir.entries()) {
      if (h.kind === 'directory' && (await pruneEmpty(h))) { try { await dir.removeEntry(name); continue; } catch (_) {} }
      empty = false;
    }
    return empty;
  }

  // ---------- 1. フォルダ選択 ----------
  $('pick').onclick = async () => {
    try {
      const h = await globalThis.showDirectoryPicker({ mode: 'readwrite' });
      if (h.requestPermission && (await h.requestPermission({ mode: 'readwrite' })) !== 'granted') return alert('書き込み許可が必要です');
      state.root = h;
      $('rootName').textContent = '選択中: ' + h.name;
      for (const id of ['s2', 's5']) $(id).hidden = false;
      for (const id of ['s3', 's4']) $(id).hidden = true;
      $('report').hidden = true;
      loadJournals();
    } catch (e) { if (e.name !== 'AbortError') alert('フォルダを開けませんでした: ' + e.message); }
  };

  // ---------- 2. 調べる ----------
  async function walk(dirHandle, path, out, onTick) {
    const entries = [];
    for await (const [name, h] of dirHandle.entries()) entries.push([name, h]);
    if (entries.some(([n]) => n === '.git')) { out.protectedDirs.push(path); return; } // プロジェクトは触らない
    if (path) out.dirs.push(path);
    const fileEntries = entries.filter(([, h]) => h.kind === 'file');
    for (let i = 0; i < fileEntries.length; i += 32) {
      if (state.cancel) return;
      await Promise.all(fileEntries.slice(i, i + 32).map(async ([name, h]) => {
        try { const f = await h.getFile(); out.files.push({ path: (path ? path + '/' : '') + name, size: f.size, mtime: f.lastModified }); }
        catch (e) { out.errors.push(path + '/' + name); }
      }));
      onTick(out.files.length);
    }
    for (const [name, h] of entries) {
      if (state.cancel) return;
      if (h.kind !== 'directory') continue;
      const p = (path ? path + '/' : '') + name;
      if (O.isSkippedDir(name)) { out.protectedDirs.push(p); continue; }
      await walk(h, p, out, onTick);
    }
  }
  const CHUNK = 8 * 1024 * 1024;
  async function hexOf(buf) { return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join(''); }
  async function hashFile(handle, quick) {
    const f = await handle.getFile();
    const parts = [];
    const end = quick ? Math.min(f.size, 1024 * 1024) : f.size;
    for (let off = 0; off < end; off += CHUNK) {
      parts.push(new Uint8Array(await crypto.subtle.digest('SHA-256', await f.slice(off, Math.min(off + CHUNK, end)).arrayBuffer())));
    }
    if (quick && f.size > end) { // 末尾 1MB も見る
      parts.push(new Uint8Array(await crypto.subtle.digest('SHA-256', await f.slice(f.size - 1024 * 1024).arrayBuffer())));
    }
    const all = new Uint8Array(parts.length * 32);
    parts.forEach((p, i) => all.set(p, i * 32));
    return hexOf(await crypto.subtle.digest('SHA-256', all));
  }
  async function handleOf(path) {
    const p = path.split('/');
    return (await getDir(state.root, p.slice(0, -1))).getFileHandle(p[p.length - 1]);
  }
  async function findDuplicates(setStatus) {
    state.hashes = new Map();
    let groups = O.sizeGroups(state.files), done = 0;
    const total = groups.reduce((n, g) => n + g.length, 0);
    const tick = () => { setStatus(`重複を確認中… ${done} / ${total}`); $('prog').max = total; $('prog').value = done; };
    $('prog').hidden = false;
    for (const quick of [true, false]) { // 先頭+末尾だけ → 一致したものだけ全体
      const next = [];
      for (const g of groups) {
        const by = new Map();
        for (const f of g) {
          if (state.cancel) return;
          try {
            const h = await hashFile(await handleOf(f.path), quick);
            if (!by.has(h)) by.set(h, []);
            by.get(h).push(f);
            if (!quick) state.hashes.set(f.path, h);
          } catch (e) { /* 読めないファイルは重複判定から外す */ }
          if (quick) { done++; if (done % 20 === 0) tick(); }
        }
        for (const s of by.values()) if (s.length > 1) next.push(s);
      }
      groups = next;
      if (quick) { done = 0; setStatus(`候補 ${groups.reduce((n, g) => n + g.length, 0)} 件を全体で照合中…`); }
    }
    $('prog').hidden = true;
  }

  $('scan').onclick = async () => {
    state.cancel = false; state.files = []; state.dirs = []; state.protectedDirs = [];
    const out = { files: state.files, dirs: state.dirs, protectedDirs: state.protectedDirs, errors: [] };
    $('scan').disabled = true; $('cancel').hidden = false; $('prog').hidden = false; $('prog').removeAttribute('value');
    const setStatus = (t) => { $('status').textContent = t; };
    try {
      await walk(state.root, '', out, (n) => setStatus(`ファイルを数えています… ${n.toLocaleString()} 件`));
      if (!state.cancel) await findDuplicates(setStatus);
      if (state.cancel) setStatus('中止しました'); else { setStatus('調査が完了しました。ファイルは変更していません。' + (out.errors.length ? ` (読めなかったファイル ${out.errors.length} 件)` : '')); renderReport(); }
    } catch (e) { setStatus('エラー: ' + e.message); }
    $('scan').disabled = false; $('cancel').hidden = true; $('prog').hidden = true;
  };
  $('cancel').onclick = () => { state.cancel = true; };

  function table(head, rows, numCols) {
    return '<table><tr>' + head.map((h, i) => `<th class="${numCols.includes(i) ? 'num' : ''}">${h}</th>`).join('') + '</tr>' +
      rows.map((r) => '<tr>' + r.map((c, i) => `<td class="${numCols.includes(i) ? 'num' : ''}">${c}</td>`).join('') + '</tr>').join('') + '</table>';
  }
  function renderReport() {
    const files = state.files;
    const total = files.reduce((n, f) => n + f.size, 0);
    const cat = new Map(), top = new Map();
    for (const f of files) {
      const c = O.categoryOf(O.baseName(f.path)), t = O.topFolder(f.path) || '(直下のファイル)';
      for (const [m, k] of [[cat, c], [top, t]]) { const v = m.get(k) || { n: 0, s: 0 }; v.n++; v.s += f.size; m.set(k, v); }
    }
    const junk = files.filter((f) => O.isJunk(O.baseName(f.path)));
    const dupPlan = O.buildPlan(files, state.dirs, state.protectedDirs, { junk: false, dupes: true, hashes: state.hashes, removeEmpty: false });
    const dupSize = dupPlan.moves.reduce((n, m) => n + m.size, 0);
    const empties = O.buildPlan([], state.dirs, [], {}).emptyDirs.length;
    const sorted = (m) => [...m.entries()].sort((a, b) => b[1].s - a[1].s);
    const big = [...files].sort((a, b) => b.size - a.size).slice(0, 15);
    $('report').hidden = false;
    $('report').innerHTML =
      `<p><b>${files.length.toLocaleString()}</b> ファイル / <b>${O.formatSize(total)}</b> / フォルダ ${state.dirs.length.toLocaleString()} 個</p>` +
      `<p>重複ファイル: <b>${dupPlan.moves.length.toLocaleString()}</b> 件(${O.formatSize(dupSize)} 削減見込み)　ごみ候補: <b>${junk.length}</b> 件　元から空のフォルダ: <b>${empties}</b> 個</p>` +
      '<h3>フォルダ別(最上位)</h3>' + table(['フォルダ', '件数', '容量'], sorted(top).map(([k, v]) => [esc(k), v.n.toLocaleString(), O.formatSize(v.s)]), [1, 2]) +
      '<h3>種類別</h3>' + table(['種類', '件数', '容量'], sorted(cat).map(([k, v]) => [k, v.n.toLocaleString(), O.formatSize(v.s)]), [1, 2]) +
      '<details><summary>大きいファイル上位 15</summary>' + table(['ファイル', '容量'], big.map((f) => [esc(f.path), O.formatSize(f.size)]), [1]) + '</details>';
    $('folders').innerHTML = sorted(top).map(([k, v]) => `<label><input type="checkbox" data-top="${k === '(直下のファイル)' ? '' : esc(k)}"> ${esc(k)} <span class="note">(${v.n.toLocaleString()}件)</span></label>`).join('');
    $('s3').hidden = false; $('s4').hidden = true;
  }

  // ---------- 3-4. 計画 ----------
  const REASON = { junk: 'ごみ候補', dupe: '重複', sort: '振り分け' };
  $('plan').onclick = () => {
    const sortFolders = [...document.querySelectorAll('#folders input:checked')].map((i) => i.dataset.top);
    const plan = O.buildPlan(state.files, state.dirs, state.protectedDirs, {
      junk: $('oJunk').checked, dupes: $('oDupe').checked, removeEmpty: $('oEmpty').checked,
      sortFolders, sortMode: $('sortMode').value, hashes: state.hashes,
    });
    state.plan = plan;
    const cnt = { junk: 0, dupe: 0, sort: 0 };
    plan.moves.forEach((m) => cnt[m.reason]++);
    $('planSummary').innerHTML = `<p>移動 <b>${plan.moves.length.toLocaleString()}</b> 件(ごみ候補 ${cnt.junk} / 重複 ${cnt.dupe} / 振り分け ${cnt.sort})、空フォルダ削除 <b>${plan.emptyDirs.length}</b> 個。削除されるファイルはありません。</p>`;
    const rows = plan.moves.slice(0, 300).map((m) => `<tr><td><span class="chip">${REASON[m.reason]}</span></td><td>${esc(m.from)}</td><td>${esc(m.to)}</td></tr>`);
    $('planTable').innerHTML = '<tr><th>種別</th><th>元の場所</th><th>移動先</th></tr>' + rows.join('') +
      (plan.moves.length > 300 ? `<tr><td colspan="3" class="note">… ほか ${plan.moves.length - 300} 件(全件は CSV で確認できます)</td></tr>` : '') +
      (plan.moves.length === 0 && plan.emptyDirs.length === 0 ? '<tr><td colspan="3" class="ok">整理する対象はありませんでした。</td></tr>' : '');
    $('confirm').checked = false; $('run').disabled = true; $('s4').hidden = false;
    $('s4').scrollIntoView({ behavior: 'smooth' });
  };
  $('confirm').onchange = () => { $('run').disabled = !$('confirm').checked || !state.plan || (!state.plan.moves.length && !state.plan.emptyDirs.length); };
  $('csv').onclick = () => {
    const q = (s) => '"' + String(s).replace(/"/g, '""') + '"';
    const lines = [['種別', '元の場所', '移動先', 'サイズ(byte)', '残すファイル'].map(q).join(',')]
      .concat(state.plan.moves.map((m) => [REASON[m.reason], m.from, m.to, m.size, m.keep || ''].map(q).join(',')))
      .concat(state.plan.emptyDirs.map((d) => ['空フォルダ削除', d, '', '', ''].map(q).join(',')));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv' }));
    a.download = '整理計画.csv'; a.click();
  };

  // ---------- 5. 実行と記録 ----------
  const stamp = () => { const d = new Date(), p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };
  async function writeJournal(name, data) {
    const dir = await state.root.getDirectoryHandle(O.DIRS.log, { create: true });
    const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
    await w.write(JSON.stringify(data, null, 1)); await w.close();
  }
  $('run').onclick = async () => {
    const plan = state.plan, name = `journal-${stamp()}.json`;
    const journal = { version: 1, createdAt: new Date().toISOString(), root: state.root.name, moves: [], removedDirs: [], errors: [] };
    state.cancel = false; $('run').disabled = true; $('stop').hidden = false; $('runProg').hidden = false;
    $('runProg').max = plan.moves.length || 1; $('runProg').value = 0;
    let i = 0;
    try {
      await writeJournal(name, journal);
      for (const m of plan.moves) {
        if (state.cancel) break;
        try { journal.moves.push({ from: m.from, to: await moveFile(state.root, m.from, m.to), reason: m.reason }); }
        catch (e) { journal.errors.push({ from: m.from, message: e.message }); }
        $('runProg').value = ++i;
        $('runStatus').textContent = `移動中… ${i.toLocaleString()} / ${plan.moves.length.toLocaleString()}`;
        if (i % 50 === 0) await writeJournal(name, journal);
      }
      if (!state.cancel) for (const d of plan.emptyDirs) {
        try { await removeEmptyDir(state.root, d); journal.removedDirs.push(d); } catch (e) { /* 空でなければ残す */ }
      }
    } catch (e) { journal.errors.push({ message: e.message }); }
    try { await writeJournal(name, journal); } catch (e) { journal.errors.push({ message: '記録の保存に失敗: ' + e.message }); }
    $('stop').hidden = true; $('runProg').hidden = true;
    $('runStatus').innerHTML = `<span class="${journal.errors.length ? 'warn' : 'ok'}">完了: 移動 ${journal.moves.length.toLocaleString()} 件、空フォルダ削除 ${journal.removedDirs.length} 個、失敗 ${journal.errors.length} 件。</span> 記録: ${O.DIRS.log}/${name}`;
    state.lastJournal = journal; loadJournals();
  };
  $('stop').onclick = () => { state.cancel = true; };

  // ---------- 元に戻す ----------
  async function loadJournals() {
    const sel = $('journals'); sel.innerHTML = '';
    try {
      const dir = await state.root.getDirectoryHandle(O.DIRS.log);
      const names = [];
      for await (const [n, h] of dir.entries()) if (h.kind === 'file' && n.endsWith('.json')) names.push(n);
      names.sort().reverse().forEach((n) => sel.add(new Option(n, n)));
    } catch (e) { /* まだ記録なし */ }
    if (!sel.options.length) sel.add(new Option('(記録はまだありません)', ''));
  }
  $('reload').onclick = loadJournals;
  $('undo').onclick = async () => {
    const name = $('journals').value; if (!name) return;
    if (!confirm('この記録の移動をすべて元に戻します。よろしいですか?')) return;
    const set = (t) => { $('undoStatus').textContent = t; };
    let ok = 0, fail = 0;
    try {
      const dir = await state.root.getDirectoryHandle(O.DIRS.log);
      const journal = JSON.parse(await (await (await dir.getFileHandle(name)).getFile()).text());
      for (const d of journal.removedDirs || []) { try { await getDir(state.root, d.split('/'), true); } catch (e) {} }
      for (const m of [...journal.moves].reverse()) {
        try { await moveFile(state.root, m.to, m.from); ok++; } catch (e) { fail++; }
        set(`元に戻しています… ${ok + fail} / ${journal.moves.length}`);
      }
      for (const d of [O.DIRS.sorted, O.DIRS.dupe, O.DIRS.junk]) { // 空になった保管用フォルダを片付ける
        try { const h = await state.root.getDirectoryHandle(d); if (await pruneEmpty(h)) await state.root.removeEntry(d); } catch (e) {}
      }
      set(`完了: ${ok} 件を元に戻しました` + (fail ? `(${fail} 件は戻せませんでした。移動先で名前や場所が変わっている可能性があります)` : '。'));
    } catch (e) { set('エラー: ' + e.message); }
  };
})();
