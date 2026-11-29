const assert = require('node:assert/strict');
const O = require('../organizer.js');
const T = (s) => new Date(s).getTime();
const files = [
  { path: '写真/a.jpg', size: 10, mtime: T('2021-05-01T12:00:00') },
  { path: '未整理/a.jpg', size: 10, mtime: T('2022-01-01T12:00:00') }, // 重複(写真/ 側を残す)
  { path: '未整理/b.docx', size: 5, mtime: T('2020-03-10T12:00:00') },
  { path: '未整理/c/Thumbs.db', size: 3, mtime: T('2020-03-10T12:00:00') },
  { path: '未整理/c/d.mp4', size: 7, mtime: T('2023-12-31T12:00:00') },
  { path: '未整理/e/b.docx', size: 6, mtime: T('2020-03-10T12:00:00') }, // 名前だけ同じ
  { path: 'x.txt', size: 0, mtime: T('2020-01-01T12:00:00') },
];
const hashes = new Map([['写真/a.jpg', 'H1'], ['未整理/a.jpg', 'H1']]);
const dirs = ['写真', '未整理', '未整理/c', '未整理/e', '空', '空/中', 'プロジェクト', 'プロジェクト/sub'];
const plan = O.buildPlan(files, dirs, ['プロジェクト/.git'], { sortFolders: ['未整理'], hashes });
const by = Object.fromEntries(plan.moves.map((m) => [m.from, m]));

assert.equal(by['未整理/a.jpg'].reason, 'dupe');
assert.equal(by['未整理/a.jpg'].keep, '写真/a.jpg');
assert.equal(by['未整理/a.jpg'].to, '_重複(確認用)/未整理/a.jpg');
assert.equal(by['未整理/c/Thumbs.db'].reason, 'junk');
assert.equal(by['未整理/b.docx'].to, '整理済み/書類/2020/b.docx');
assert.equal(by['未整理/e/b.docx'].to, '整理済み/書類/2020/b (2).docx'); // 衝突は連番
assert.equal(by['未整理/c/d.mp4'].to, '整理済み/動画/2023/d.mp4');
assert.ok(!by['写真/a.jpg'], '残す側・対象外フォルダは動かさない');
assert.ok(!by['x.txt'], '直下のファイルは sortFolders に "" が無ければ動かさない');
// 空フォルダ: 移動で空になった未整理配下 + 元から空の 空/中, 空。プロジェクトは保護
for (const d of ['未整理', '未整理/c', '未整理/e', '空', '空/中']) assert.ok(plan.emptyDirs.includes(d), d);
for (const d of ['写真', 'プロジェクト']) assert.ok(!plan.emptyDirs.includes(d), d);
assert.ok(plan.emptyDirs.indexOf('空/中') < plan.emptyDirs.indexOf('空'), '深い方が先');

// 方針の切り替え
const safe = O.buildPlan(files, dirs, [], { sortFolders: [], hashes, junk: false });
assert.deepEqual(safe.moves.map((m) => m.reason), ['dupe']);
// 直下も対象にする
const root = O.buildPlan(files, dirs, [], { sortFolders: [''], junk: false, dupes: false });
assert.equal(root.moves[0].to, '整理済み/書類/2020/x.txt');
// 判定
assert.equal(O.categoryOf('IMG.HEIC'), '写真');
assert.equal(O.categoryOf('noext'), 'その他');
assert.ok(O.isJunk('~$報告.docx') && O.isJunk('a.tmp') && !O.isJunk('a.bak'));
assert.ok(O.isSkippedDir('#recycle') && O.isSkippedDir('整理済み') && !O.isSkippedDir('写真'));
assert.equal(O.sizeGroups(files).length, 1);
console.log('logic OK');
