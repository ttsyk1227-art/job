/* ファイル整理ツールの中核ロジック(ファイルには一切触れない純粋関数のみ)。
 * ブラウザでは globalThis.Organizer、Node では module.exports として使えます。
 * パスはすべて「選んだフォルダからの相対パス」で、区切りは "/" です。 */
(function (root) {
  'use strict';

  const DIRS = { sorted: '整理済み', dupe: '_重複(確認用)', junk: '_ごみ候補', log: '_整理ログ' };

  const CATEGORIES = [
    ['写真', 'jpg jpeg png gif bmp webp heic heif tif tiff raw cr2 cr3 nef arw dng orf rw2 svg ico'],
    ['動画', 'mp4 mov m4v avi mkv wmv flv webm mts m2ts 3gp mpg mpeg'],
    ['音楽', 'mp3 wav flac aac m4a ogg wma aif aiff mid'],
    ['書類', 'pdf doc docx xls xlsx xlsm ppt pptx txt rtf odt ods odp csv md one'],
    ['圧縮・インストーラー', 'zip rar 7z tar gz bz2 iso exe msi'],
  ];
  const EXT_TO_CATEGORY = new Map();
  for (const [cat, exts] of CATEGORIES) for (const e of exts.split(' ')) EXT_TO_CATEGORY.set(e, cat);
  const OTHER = 'その他';

  // 触らないフォルダ(OS・NAS の管理用、ソフトウェアのプロジェクト)
  const SKIP_DIR_NAMES = new Set([
    '$recycle.bin', 'system volume information', '#recycle', '@eadir', '@recycle', '#snapshot',
    '.git', '.svn', 'node_modules', '.venv',
  ].concat(Object.values(DIRS).map((s) => s.toLowerCase())));

  const JUNK_NAMES = new Set(['thumbs.db', 'desktop.ini', '.ds_store', 'ehthumbs.db', '.localized']);
  const JUNK_EXTS = new Set(['tmp', 'temp', 'crdownload', 'part']);

  function extOf(name) {
    const i = name.lastIndexOf('.');
    return i > 0 ? name.slice(i + 1).toLowerCase() : '';
  }
  function categoryOf(name) { return EXT_TO_CATEGORY.get(extOf(name)) || OTHER; }
  function isJunk(name) {
    const n = name.toLowerCase();
    return JUNK_NAMES.has(n) || n.startsWith('~$') || n.startsWith('.~lock') || JUNK_EXTS.has(extOf(n));
  }
  function isSkippedDir(name) { return SKIP_DIR_NAMES.has(name.toLowerCase()); }

  function baseName(p) { return p.slice(p.lastIndexOf('/') + 1); }
  function dirName(p) { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); }
  function topFolder(p) { const i = p.indexOf('/'); return i < 0 ? '' : p.slice(0, i); }

  function formatSize(n) {
    if (n < 1024) return n + ' B';
    const u = ['KB', 'MB', 'GB', 'TB'];
    let v = n / 1024, i = 0;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return v.toFixed(v >= 100 ? 0 : 1) + ' ' + u[i];
  }

  /** 同じサイズのファイルが 2 つ以上あるグループ(重複候補)。空ファイルは除く。 */
  function sizeGroups(files) {
    const m = new Map();
    for (const f of files) {
      if (f.size <= 0) continue;
      if (!m.has(f.size)) m.set(f.size, []);
      m.get(f.size).push(f);
    }
    return [...m.values()].filter((g) => g.length > 1);
  }

  function withSuffix(path, n) {
    const dir = dirName(path), name = baseName(path);
    const i = name.lastIndexOf('.');
    const stem = i > 0 ? name.slice(0, i) : name, ext = i > 0 ? name.slice(i) : '';
    return (dir ? dir + '/' : '') + `${stem} (${n})${ext}`;
  }

  function sortedPath(f, mode, dirs) {
    const d = new Date(f.mtime);
    const y = String(d.getFullYear()), ym = y + '-' + String(d.getMonth() + 1).padStart(2, '0');
    const parts = [dirs.sorted, categoryOf(baseName(f.path))];
    if (mode === 'category-year') parts.push(y);
    else if (mode === 'category-year-month') parts.push(y, ym);
    parts.push(baseName(f.path));
    return parts.join('/');
  }

  /**
   * 整理計画を作る。
   * files: [{path,size,mtime}]  dirs: スキャンしたフォルダのパス一覧  protectedDirs: 触らないフォルダのパス
   * opts: { junk, dupes, sortFolders:[最上位フォルダ名('' = 直下のファイル)], sortMode, hashes:Map(path→hash), removeEmpty }
   * 戻り値: { moves:[{from,to,reason,size,keep?}], emptyDirs:[...] } ※ここでは何も実行しない
   */
  function buildPlan(files, dirs, protectedDirs, opts) {
    const o = Object.assign({ junk: true, dupes: true, sortFolders: [], sortMode: 'category-year', hashes: new Map(), removeEmpty: true }, opts);
    const sortSet = new Set(o.sortFolders);
    const moved = new Map(); // from -> move
    const add = (f, to, reason, extra) => moved.set(f.path, Object.assign({ from: f.path, to, reason, size: f.size }, extra));

    if (o.junk) {
      for (const f of files) if (isJunk(baseName(f.path))) add(f, DIRS.junk + '/' + f.path, 'junk');
    }

    if (o.dupes) {
      const groups = new Map();
      for (const f of files) {
        if (moved.has(f.path) || f.size <= 0) continue;
        const h = o.hashes.get(f.path);
        if (!h) continue;
        const key = f.size + ':' + h;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(f);
      }
      const rank = (f) => [sortSet.has(topFolder(f.path)) ? 1 : 0, f.mtime, f.path.length, f.path];
      const cmp = (a, b) => {
        const ra = rank(a), rb = rank(b);
        for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] < rb[i] ? -1 : 1;
        return 0;
      };
      for (const g of groups.values()) {
        if (g.length < 2) continue;
        g.sort(cmp);
        for (const f of g.slice(1)) add(f, DIRS.dupe + '/' + f.path, 'dupe', { keep: g[0].path });
      }
    }

    if (o.sortFolders.length) {
      const used = new Set(files.map((f) => f.path));
      for (const m of moved.values()) used.add(m.to);
      for (const f of files) {
        if (moved.has(f.path) || !sortSet.has(topFolder(f.path))) continue;
        let to = sortedPath(f, o.sortMode, DIRS);
        for (let n = 2; used.has(to); n++) to = withSuffix(sortedPath(f, o.sortMode, DIRS), n);
        used.add(to);
        if (to !== f.path) add(f, to, 'sort');
      }
    }

    const emptyDirs = [];
    if (o.removeEmpty) {
      const nonEmpty = new Set();
      const mark = (p) => { for (let d = dirName(p); d; d = dirName(d)) nonEmpty.add(d); };
      for (const f of files) if (!moved.has(f.path)) mark(f.path);
      for (const p of protectedDirs) { nonEmpty.add(p); mark(p); }
      for (const d of dirs) if (d && !nonEmpty.has(d)) emptyDirs.push(d);
      emptyDirs.sort((a, b) => b.split('/').length - a.split('/').length || (a < b ? -1 : 1));
    }
    return { moves: [...moved.values()], emptyDirs };
  }

  const api = { DIRS, CATEGORIES, OTHER, categoryOf, isJunk, isSkippedDir, extOf, baseName, dirName, topFolder, formatSize, sizeGroups, buildPlan, withSuffix };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Organizer = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
