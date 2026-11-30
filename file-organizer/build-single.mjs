// index.html + organizer.js + app.js を 1 ファイルにまとめる: node file-organizer/build-single.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const d = dirname(fileURLToPath(import.meta.url));
const r = (f) => readFileSync(join(d, f), 'utf8');
const html = r('index.html')
  .replace('<script src="organizer.js"></script>', () => `<script>\n${r('organizer.js')}\n</script>`)
  .replace('<script src="app.js"></script>', () => `<script>\n${r('app.js')}\n</script>`);
writeFileSync(join(d, 'drive-organizer.html'), html);
console.log('wrote file-organizer/drive-organizer.html', html.length, 'bytes');
