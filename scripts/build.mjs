// 由单文件源 src/page.html 生成 public/：
// - offline.html：完整单文件，本地双击与「分享文件」都用它
// - index.html：网页版，字体、手势资源与按需脚本拆进 assets/，文件名带内容哈希，长期缓存
// - diagnose.html：网页版加诊断面板，用来排查内置浏览器的兼容问题
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const src = (name) => join(root, 'src', name);
const OUT = join(root, 'public');
const ASSETS = join(OUT, 'assets');

const read = (path) => readFileSync(path, 'utf8');
const mb = (text) => `${(Buffer.byteLength(text) / 1024 / 1024).toFixed(2)} MB`;
const inlineSafe = (code, name) => {
  if (/<\/script|<!--/i.test(code)) throw new Error(`${name} 里不能出现 </script 或 <!--`);
  return code;
};

function replaceOnce(html, pattern, replace, label) {
  let hits = 0;
  const out = html.replace(pattern, (...args) => (hits++, typeof replace === 'function' ? replace(...args) : replace));
  if (hits !== 1) throw new Error(`${label} 应该匹配一次，实际 ${hits} 次`);
  return out;
}

/** 把 src/runtime.js 内联进单文件，并确保「更多」菜单里有分享链接与分享文件。可重复执行 */
function withRuntime(html) {
  const OPEN = '<script id="xmas-gift-runtime">';
  const SHARE = '<button type="button" class="pill" data-action="share" data-astro-cid-h63hbiql>分享链接</button>';
  const EXPORT = /<button type="button" class="pill" data-action="export" data-astro-cid-h63hbiql>(?:导出|导出文件|分享文件)<\/button>/;

  const start = html.indexOf(OPEN);
  if (start < 0) throw new Error('page.html 里没找到礼物脚本');
  html = html.slice(0, start) + OPEN + inlineSafe(read(src('runtime.js')), 'runtime.js') + html.slice(html.indexOf('</script>', start));

  const exportButton = html.match(EXPORT);
  if (!exportButton) throw new Error('page.html 里没找到分享文件按钮');
  const buttons = (html.includes(SHARE) ? '' : SHARE) + exportButton[0].replace(/>[^<]+</, '>分享文件<');
  html = html.replace(EXPORT, () => buttons);
  // 网速慢时主脚本二十几秒才到，8 秒就报「画不出这棵树」太急，放宽到 30 秒（可重复执行）
  html = html.replace(/t\.setAttribute\("data-fallback",""\)\},8000\)/, 't.setAttribute("data-fallback","")},30000)');
  // 开场别等标题字体的逐字动画：慢网下那几个字体文件要十几秒，树会一直卡在星星上
  html = html.replace(/,\s*\.\.\.writes\(\)\.map\(\(animation\) => animation\.finished\)/, '');
  return html.replace(/<!-- 不常用的操作：[^>]*-->/, '<!-- 不常用的操作：分享链接、分享文件、主题、祝福语、全屏、隐藏界面 -->');
}

/** 写进 assets/，返回站内地址。同样的内容得到同样的文件名 */
function emit(name, extension, bytes) {
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 10);
  const file = `${name}.${hash}${extension}`;
  writeFileSync(join(ASSETS, file), bytes);
  // 相对路径：既能挂在站点根，也能挂在 /xmas/ 这类子路径下（GitHub Pages）
  return `./assets/${file}`;
}

/** 单文件拆成网页版：页面只留结构、样式与入口脚本，大件按需从 assets/ 取 */
function split(html) {
  // 手势的 wasm、加载器与模型：原来藏在页尾，改成开启手势时再下载，交给 Worker 解压
  const lazy = {};
  html = html.replace(/<script type="text\/plain" id="(xmas-asset-\d+)">([^<]*)<\/script>/g, (_, id, data) => {
    lazy[id] = emit(id, '.lzma', Buffer.from(data, 'base64'));
    return '';
  });
  if (Object.keys(lazy).length !== 3) throw new Error('手势资源应该有 3 份');
  html = replaceOnce(
    html,
    /globalThis\.__xmasRaw=[^<]*?(?=<\/script>)/,
    () =>
      `const __xmasLazy=${JSON.stringify(lazy)};globalThis.__xmasRaw=ids=>Promise.all(ids.map(async id=>{const r=await fetch(__xmasLazy[id]);if(!r.ok)throw new Error("手势资源加载失败 "+r.status);return r.arrayBuffer()}));`,
    '手势解压入口',
  );

  // 字体：Long Cang 按字分片，拆开后只下载用到的分片
  html = html.replace(/url\(data:font\/(woff2|woff);base64,([A-Za-z0-9+/=]+)\)/g, (_, format, data) => `url(${emit('font', `.${format}`, Buffer.from(data, 'base64'))})`);

  // 脚本分块：import map 从 data URL 改指向文件，手势分块只在开启手势时下载
  html = replaceOnce(
    html,
    /<script type="importmap">([^<]*)<\/script>/,
    (_, json) => {
      const map = JSON.parse(json);
      for (const [name, url] of Object.entries(map.imports)) {
        const code = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
        // 树的启动离不开这一小块，别让它多跑一次网络：小分块直接留在 import map 里
        map.imports[name] = code.length <= 8 * 1024 ? `data:text/javascript;base64,${code.toString('base64')}` : emit(name.replace('@xmas/', '').split('.')[0], '.js', code);
      }
      return `<script type="importmap">${JSON.stringify(map)}</script>`;
    },
    'import map',
  );

  if (/data:font\/|id="xmas-asset-/.test(html)) throw new Error('网页版里还有没拆出去的大件');
  return html;
}

const page = withRuntime(read(src('page.html')));
writeFileSync(src('page.html'), page);

rmSync(OUT, { recursive: true, force: true });
mkdirSync(ASSETS, { recursive: true });

const site = split(page);
const diagnose = replaceOnce(site, '<meta charset="utf-8">', () => `<meta charset="utf-8"><script>${inlineSafe(read(src('diagnose.js')), 'diagnose.js')}</script>`, '诊断脚本插入点');

writeFileSync(join(OUT, 'offline.html'), page);
writeFileSync(join(OUT, 'index.html'), site);
writeFileSync(join(OUT, 'diagnose.html'), diagnose);
copyFileSync(src('_headers'), join(OUT, '_headers'));

console.log(`offline.html ${mb(page)}，index.html ${mb(site)}，diagnose.html ${mb(diagnose)}`);
