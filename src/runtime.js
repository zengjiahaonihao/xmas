// 礼物的分享与读取。由 scripts/build.mjs 内联进页面末尾，先于树的脚本运行
(() => {
  const DB = 'xmas-tree';
  const PHOTOS = 'photos';
  const OWNED = 'photos-owned';
  const MUSIC = 'music';
  const TRACK = 'track';
  const GIFT = 'xmas-gift';
  const SETTINGS = 'xmas-gift-settings';
  // 正在浏览哪一份礼物。有值时说明树上的照片是别人的，自己的作品存在 OWNED 里
  const VIEWING = 'xmas-viewing';
  // 已经生成的链接编号，最近 20 个，用来找回上一份
  const SENT = 'xmas-sent';
  const GREETING = 'xmas-greeting';
  const GREETING_LIMIT = 30;
  const THEME = 'xmas-theme';
  const PALETTE = 'xmas-palette';
  const CAMERA_COLOR = 'xmas-camera-color';
  const RUNTIME = '<script id="xmas-gift-runtime">';
  const SHARE_LIMIT = 30 * 1024 * 1024;
  const online = location.protocol === 'https:' || location.protocol === 'http:';
  // 本地单文件：页面脚本还没跑，这时的 DOM 就是原始文件，分享文件时以它为底
  // 网页版拆开加载，分享文件时改取完整的单文件 /offline.html
  const source = online ? null : '<!DOCTYPE html>' + document.documentElement.outerHTML;
  const offline = async () => {
    const response = await fetch('./offline.html');
    if (!response.ok) throw new Error('单文件取不到 ' + response.status);
    return response.text();
  };
  // 相对地址：既能挂在站点根，也能挂在 /xmas/ 这类子路径下
  const API = './api/share';

  const open = () =>
    new Promise((ok, fail) => {
      const request = indexedDB.open(DB, 3);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(PHOTOS)) db.createObjectStore(PHOTOS, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(OWNED)) db.createObjectStore(OWNED, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(MUSIC)) db.createObjectStore(MUSIC);
      };
      request.onsuccess = () => ok(request.result);
      request.onerror = () => fail(request.error);
      request.onblocked = () => fail(new Error('另一个页面还开着这棵树，关掉它再试'));
    });
  const read = (db, store, pick) =>
    new Promise((ok, fail) => {
      const request = pick(db.transaction(store, 'readonly').objectStore(store));
      request.onsuccess = () => ok(request.result);
      request.onerror = () => fail(request.error);
    });
  const encode = (blob) =>
    new Promise((ok, fail) => {
      const reader = new FileReader();
      reader.onload = () => ok({ type: blob.type, data: reader.result.slice(reader.result.indexOf(',') + 1) });
      reader.onerror = () => fail(reader.error);
      reader.readAsDataURL(blob);
    });
  const decode = async ({ type, data }) => {
    let b64 = data.replace(/-/g, '+').replace(/_/g, '/');
    b64 += '='.repeat((4 - b64.length % 4) % 4);
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type });
  };

  // 纯静态托管没有后端：把礼物压成一段 base64url，直接塞进链接里，每份链接自带内容、互不覆盖
  const b64url = (u8) => {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < u8.length; i += chunk) bin += String.fromCharCode(...u8.subarray(i, i + chunk));
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  const compressGift = async (gift) => {
    const bytes = new TextEncoder().encode(JSON.stringify(gift));
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return b64url(new Uint8Array(await new Response(stream).arrayBuffer()));
  };
  const uncompressGift = async (text) => {
    if (typeof DecompressionStream === 'undefined')
      throw new Error('当前浏览器版本太旧，不支持解压礼物，请换最新版 Chrome 或 Safari 打开');
    let b64 = text.replace(/-/g, '+').replace(/_/g, '/');
    b64 += '='.repeat((4 - b64.length % 4) % 4);
    const bin = atob(b64);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return JSON.parse(await new Response(stream).text());
  };
  // 打开别人的礼物时，引用编号可能在 ?g= 查询串或 #g= 片段里
  const viewerRef = () =>
    document.getElementById(GIFT)
      ? null
      : new URLSearchParams(location.search).get('g') || new URLSearchParams(location.hash.slice(1)).get('g');

  const settle = (tx) =>
    new Promise((ok, fail) => {
      tx.oncomplete = ok;
      tx.onerror = tx.onabort = () => fail(tx.error);
    });

  /** 自己的作品先收进 OWNED，浏览别人的链接时不动它 */
  const stash = async (db) => {
    const photos = await read(db, PHOTOS, (s) => s.getAll());
    const tx = db.transaction(OWNED, 'readwrite');
    const shelf = tx.objectStore(OWNED);
    shelf.clear();
    for (const photo of photos) shelf.put(photo);
    await settle(tx);
    return photos.length;
  };

  /** 回到自己的页面时把作品放回树读的那个仓库，别人的礼物一概丢掉 */
  const unstash = async (db) => {
    const owned = await read(db, OWNED, (s) => s.getAll());
    const tx = db.transaction([PHOTOS, OWNED], 'readwrite');
    const shelf = tx.objectStore(PHOTOS);
    shelf.clear();
    for (const photo of owned) shelf.put(photo);
    tx.objectStore(OWNED).clear();
    await settle(tx);
    return owned.length;
  };

  /** 清掉本地这一批照片，下一棵树从空白开始 */
  const clearOwn = async () => {
    const db = await open();
    try {
      const tx = db.transaction([PHOTOS, OWNED], 'readwrite');
      tx.objectStore(PHOTOS).clear();
      tx.objectStore(OWNED).clear();
      await settle(tx);
    } finally {
      db.close();
    }
    remember(VIEWING, '');
    remember(GIFT, '');
  };

  const sent = () => {
    try {
      const list = JSON.parse(recall(SENT) ?? '[]');
      return Array.isArray(list) ? list.filter((row) => row && typeof row.id === 'string') : [];
    } catch {
      return [];
    }
  };
  const markSent = (id) => remember(SENT, JSON.stringify([...sent(), { id, at: Date.now() }].slice(-20)));

  const counts = async (store) => {
    const db = await open();
    try {
      return await read(db, store, (s) => s.count());
    } finally {
      db.close();
    }
  };

  const recall = (key) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  };
  const remember = (key, value) => {
    try {
      localStorage.setItem(key, value);
    } catch {}
  };
  /** 祝福语只留一行纯文字，与 lib/gift.js 的校验一致 */
  const tidy = (text) => (typeof text === 'string' ? text.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, GREETING_LIMIT) : '');

  let timer = 0;
  const note = (text, stay = false) => {
    const tree = document.querySelector('xmas-tree');
    const toast = tree?.querySelector('[data-toast]');
    if (!toast) return;
    toast.textContent = text;
    tree.dataset.notice = '';
    clearTimeout(timer);
    if (!stay) timer = setTimeout(() => delete tree.dataset.notice, 2800);
  };

  /** 礼物来自文件里内嵌的一份，或者链接上的 ?g= 编号 */
  async function incoming() {
    const embedded = document.getElementById(GIFT);
    if (embedded) return JSON.parse(embedded.textContent);
    const hash = new URLSearchParams(location.hash.slice(1)).get('g');
    if (hash) { const gift = await uncompressGift(hash); gift.id = hash; return gift; }
    const id = online && new URLSearchParams(location.search).get('g');
    if (!id) return null;
    const response = await fetch(API + '/' + encodeURIComponent(id));
    if (response.status === 404) {
      note('这份礼物已经过期了');
      return null;
    }
    if (!response.ok) throw new Error('礼物读取失败 ' + response.status);
    return response.json();
  }

  // 第一次打开一份礼物时，先把照片、音乐和祝福语放进这台浏览器，树再去读；之后的改动归对方自己
  // 只还原送礼人的音乐开关，散成星河之类的状态不同步，每个人第一次打开都看默认的出场
  // 送礼人的设置记在本地，再打开同一份礼物不用重新下载也能还原
  const settled = (gift) => {
    const settings = gift.settings ? { music: gift.settings.music === true } : null;
    remember(SETTINGS, JSON.stringify(settings));
    return settings;
  };
  const ready = (async () => {
    const viewing = viewerRef();
    if (viewing && recall(GIFT) === viewing && recall(VIEWING) === viewing && (await counts(PHOTOS)) > 0)
      return JSON.parse(recall(SETTINGS) ?? 'null');
    const gift = await incoming();
    if (!gift) {
      // 自己的页面：上一次停在一份礼物上，就先把收起来的作品换回来
      if (!viewing && recall(VIEWING)) {
        const db = await open();
        try {
          await unstash(db);
        } finally {
          db.close();
        }
        remember(VIEWING, '');
      }
      return null;
    }
    if (recall(GIFT) === gift.id && recall(VIEWING) === gift.id) return settled(gift);
    const photos = await Promise.all(gift.items.map(async (item) => ({ ...item, blob: await decode(item.blob) })));
    const music = gift.track && (await decode(gift.track));
    const db = await open();
    try {
      // 第一次打开一份礼物时先把自己的作品收好，之后再打开多少份礼物都碰不到它
      if (!recall(VIEWING)) await stash(db);
      const tx = db.transaction([PHOTOS, MUSIC], 'readwrite');
      const shelf = tx.objectStore(PHOTOS);
      shelf.clear();
      for (const photo of photos) shelf.put(photo);
      if (music) tx.objectStore(MUSIC).put(music, TRACK);
      else tx.objectStore(MUSIC).delete(TRACK);
      await settle(tx);
    } finally {
      db.close();
    }
    remember(VIEWING, gift.id);
    remember(GREETING, tidy(gift.greeting));
    remember(THEME, gift.theme ?? '');
    remember(PALETTE, gift.palette ?? '');
    remember(GIFT, gift.id);
    return settled(gift);
  })().catch((error) => {
    console.error('礼物没能挂上树', error);
    note('礼物没能打开，刷新再试一次');
    return null;
  });
  globalThis.__xmasGiftReady = ready;

  const tree = document.querySelector('xmas-tree');
  const button = (action) => tree?.querySelector('[data-action="' + action + '"]');
  const pressed = (action) => button(action)?.getAttribute('aria-pressed') === 'true';
  const treeReady = () =>
    new Promise((ok) => {
      if (!tree) return;
      const check = () => 'ready' in tree.dataset && (watch.disconnect(), ok());
      const watch = new MutationObserver(check);
      watch.observe(tree, { attributes: true, attributeFilter: ['data-ready'] });
      check();
    });

  /** 送礼人开着音乐就为对方放上。浏览器不许网页自己出声，等对方第一次点屏幕时再放 */
  async function restore(settings) {
    await treeReady();
    if (!settings.music || pressed('music')) return;
    note('点一下屏幕播放音乐', true);
    const events = ['pointerup', 'keydown'];
    const play = (event) => {
      for (const type of events) removeEventListener(type, play, true);
      delete tree.dataset.notice;
      // 对方点的正好是音乐相关的按钮，就照对方的意思来
      if (event.target instanceof Element && event.target.closest('[data-action="music"], [data-action="track"], [data-action="default-track"]')) return;
      if (!pressed('music')) button('music')?.click();
    };
    for (const type of events) addEventListener(type, play, true);
  }
  ready.then((settings) => settings && restore(settings));

  // 祝福语：显示在标题下面，从「更多」里打开底部的输入框来写，边写边显示
  const greeting = tree?.querySelector('[data-greeting]');
  const greetingInput = tree?.querySelector('[data-greeting-input]');
  const showGreeting = (text) => {
    if (!greeting) return;
    greeting.textContent = text;
    greeting.hidden = !text;
  };
  ready.then(() => showGreeting(tidy(recall(GREETING))));
  const writing = (open) => {
    if (!tree || !greetingInput) return;
    tree.toggleAttribute('data-writing', open);
    if (!open) return greetingInput.blur();
    tree.querySelector('[popover]:popover-open')?.hidePopover();
    greetingInput.value = tidy(recall(GREETING));
    greetingInput.focus();
  };
  greetingInput?.addEventListener('input', () => {
    const text = tidy(greetingInput.value);
    remember(GREETING, text);
    // 正在写的字直接出现，不再等出场动画
    if (greeting) greeting.dataset.live = '';
    showGreeting(text);
  });
  greetingInput?.addEventListener('keydown', (event) => (event.key === 'Enter' || event.key === 'Escape') && writing(false));

  // 主题：五套预设或自定义。自定义只挑树、灯光、点缀、天空四个主色，整套配色由树的脚本推出来
  // 选择记在本地，打开礼物时换成送礼人的那套；树和界面按 data-theme 与 data-palette 换色
  const HEX = /^#[0-9a-f]{6}$/i;
  const picks = [...(tree?.querySelectorAll('[data-theme-pick]') ?? [])];
  const tones = [...(tree?.querySelectorAll('[data-tone]') ?? [])];
  const custom = picks.find((pick) => pick.dataset.themePick === 'custom');
  const themes = picks.map((pick) => pick.dataset.themePick);
  const validPalette = (text) => {
    const colors = String(text ?? '').split(',');
    return colors.length === tones.length && colors.every((color) => HEX.test(color)) ? colors.join(',') : null;
  };
  const keysOf = (id) => picks.find((pick) => pick.dataset.themePick === id)?.dataset.keys;
  const useTheme = (id, palette) => {
    if (!tree || !themes.length) return;
    let theme = themes.includes(id) ? id : themes[0];
    const colors = theme === 'custom' ? validPalette(palette) : null;
    if (theme === 'custom' && !colors) theme = themes[0];
    tree.dataset.theme = theme;
    if (colors) tree.dataset.palette = colors;
    else delete tree.dataset.palette;
    for (const pick of picks) pick.setAttribute('aria-pressed', String(pick.dataset.themePick === theme));
    // 取色器只在选中自定义时展开，上次自定义过就接着改，没有就从眼前这套开始
    const shown = (colors ?? keysOf(theme) ?? '').split(',');
    tones.forEach((tone, index) => shown[index] && (tone.value = shown[index]));
    const swatch = validPalette(recall(PALETTE)) ?? colors;
    if (custom && swatch) swatch.split(',').forEach((color, index) => custom.style.setProperty('--c' + index, color));
  };
  const savedTheme = () => useTheme(recall(THEME), recall(PALETTE));
  savedTheme();
  ready.then(savedTheme);
  const choose = (id, palette) => {
    remember(THEME, id);
    if (palette) remember(PALETTE, palette);
    useTheme(id, palette);
  };
  for (const pick of picks)
    pick.addEventListener('click', () => {
      const id = pick.dataset.themePick;
      if (id !== 'custom') return choose(id);
      choose('custom', validPalette(recall(PALETTE)) ?? keysOf(tree.dataset.theme) ?? keysOf(themes[0]));
    });
  for (const tone of tones) tone.addEventListener('input', () => choose('custom', tones.map((t) => t.value).join(',')));

  // 调主题时只留配色面板，其他界面藏起来；点完成或按 Esc 回去。面板开关都会触发 toggle，状态只在这里同步
  const panel = tree?.querySelector('.theme-panel');
  const theming = (on) => {
    if (!panel || panel.matches(':popover-open') === on) return;
    if (on) tree.querySelector('#xmas-settings:popover-open')?.hidePopover();
    on ? panel.showPopover() : panel.hidePopover();
  };
  panel?.addEventListener('toggle', (event) => tree.toggleAttribute('data-theming', event.newState === 'open'));
  tree?.querySelector('[data-theme-open]')?.addEventListener('click', () => theming(true));
  panel?.querySelector('[data-theme-done]')?.addEventListener('click', () => theming(false));
  document.addEventListener('keydown', (event) => event.key === 'Escape' && theming(false));

  // 摄像头画面默认黑白，小窗右下角的圆点切换彩色；只是显示效果，识别始终用原始画面。选择记在本地，不随礼物分享
  const cameraColor = tree?.querySelector('[data-lens-color]');
  const useCameraColor = (on) => {
    tree.toggleAttribute('data-camera-color', on);
    cameraColor.setAttribute('aria-pressed', String(on));
  };
  if (cameraColor) {
    useCameraColor(recall(CAMERA_COLOR) === '1');
    cameraColor.addEventListener('click', () => {
      const on = !tree.hasAttribute('data-camera-color');
      remember(CAMERA_COLOR, on ? '1' : '');
      useCameraColor(on);
    });
  }

  // 片头：标题和祝福语先在画面中间写出来，树聚好后停在微光里等着；写完稍停，文字滑回原位，树同时点亮
  // 点一下屏幕或按键直接跳过；减弱动效时不放片头，树画不出来时立刻结束
  const intro = tree?.querySelector('.intro');
  if (intro && matchMedia('(prefers-reduced-motion: no-preference)').matches) {
    const GATHER = 2200;
    const HOLD = { greeting: 900, title: 400 };
    const GLIDE = 1100;
    const skips = ['pointerdown', 'keydown'];
    const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
    const writes = () => intro.getAnimations({ subtree: true }).filter((animation) => animation.animationName === 'write');
    let ended = false;
    const end = (glide) => {
      if (ended) return;
      ended = true;
      for (const type of skips) removeEventListener(type, skip, true);
      for (const animation of writes()) animation.finish();
      const first = intro.getBoundingClientRect();
      delete tree.dataset.opening;
      tree.dispatchEvent(new Event('xmas-opening-end'));
      if (!glide) return;
      const last = intro.getBoundingClientRect();
      const from = `translate(${first.left - last.left}px, ${first.top - last.top}px) scale(${first.width / last.width})`;
      intro.animate([{ transformOrigin: '0 0', transform: from }, { transformOrigin: '0 0', transform: 'none' }], {
        duration: GLIDE,
        easing: 'cubic-bezier(.65, 0, .25, 1)',
      });
    };
    const skip = () => end(true);
    tree.dataset.opening = '';
    for (const type of skips) addEventListener(type, skip, true);
    new MutationObserver((_, watch) => 'fallback' in tree.dataset && (watch.disconnect(), end(false))).observe(tree, {
      attributes: true,
      attributeFilter: ['data-fallback'],
    });
    ready
      .then(() => Promise.all([treeReady().then(() => sleep(GATHER)), ...writes().map((animation) => animation.finished)]))
      .then(() => sleep(greeting && !greeting.hidden ? HOLD.greeting : HOLD.title))
      .then(() => end(true), () => end(true));
  }

  /** 把树上的照片、视频、字、音乐、祝福语、主题和音乐开关打包成礼物；什么都没有返回 null */
  // 手机原图动辄三四 MB，挂到树上只占巴掌大一块，分享前先按长边 900、质量 0.72 压一遍，链接短很多也不影响观感
  const shrink = async (blob) => {
    if (!/^image\//.test(blob.type)) return blob;
    try {
      const bitmap = await createImageBitmap(blob);
      const scale = Math.min(1, 900 / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(bitmap.width * scale);
      canvas.height = Math.round(bitmap.height * scale);
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close?.();
      const out = await new Promise((ok) => canvas.toBlob(ok, 'image/jpeg', 0.72));
      return out && out.size < blob.size ? out : blob;
    } catch {
      return blob;
    }
  };

  async function pack() {
    await globalThis.__xmasGiftReady;
    const db = await open();
    let photos, music;
    try {
      [photos, music] = await Promise.all([read(db, PHOTOS, (s) => s.getAll()), read(db, MUSIC, (s) => s.get(TRACK))]);
    } finally {
      db.close();
    }
    const greeting = tidy(recall(GREETING));
    if (!photos.length && !music && !greeting) return null;
    const items = await Promise.all(
      photos.map(async ({ id, kind, caption, added, blob }) => ({ id, kind: kind ?? 'photo', caption, added, blob: await encode(await shrink(blob)) })),
    );
    return { items, track: music ? await encode(music) : null, greeting, theme: tree?.dataset.theme, palette: tree?.dataset.palette, settings: { music: pressed('music') } };
  }

  async function exportFile() {
    note('正在打包这棵树', true);
    const gift = await pack();
    if (!gift) return note('先挂上照片或写一句祝福再分享');
    gift.id = Date.now().toString(36) + Math.random().toString(36).slice(2);
    const json = JSON.stringify(gift).replace(/</g, '\\u003c');
    // 线上那份页面本身就带了脚本和资源引用，拿它当底只要几十 KB，比拉 13 MB 的单文件模板快太多；
    // 资源地址改写成站点的绝对地址（别用 <base>，双击打开时会把模块脚本顶掉，树反而不出来）
    let base;
    let abs = '';
    if (source) {
      base = source;
    } else {
      try {
        const response = await fetch(location.pathname, { cache: 'force-cache' });
        if (!response.ok) throw new Error(String(response.status));
        base = await response.text();
        abs = location.origin + location.pathname;
      } catch {
        return note('页面取不到，网络不太行，过一会儿再试');
      }
    }
    base = base.replace(/<script type="application\/json" id="xmas-gift">[\s\S]*?<\/script>/, '');
    if (abs) {
      base = base.split('./assets/').join(abs + 'assets/');
      // 字体已经在本机缓存里（页面就是用它排的字），顺手内嵌进文件，收礼人双击打开不用再等 2MB 字体
      const used = performance
        .getEntriesByType('resource')
        .map((entry) => entry.name)
        .filter((name) => /\/assets\/font\.[0-9a-z]+\.woff2$/.test(name));
      if (used.length) {
        const data = {};
        await Promise.all(
          used.map(async (url) => {
            try {
              const blob = await (await fetch(url, { cache: 'force-cache' })).blob();
              data[url] = await new Promise((ok) => {
                const reader = new FileReader();
                reader.onload = () => ok(reader.result);
                reader.readAsDataURL(blob);
              });
            } catch {}
          }),
        );
        for (const [url, uri] of Object.entries(data)) if (uri) base = base.split(url).join(uri);
      }
    }
    const inject = '<script type="application/json" id="' + GIFT + '">' + json + '<\/script>';
    const at = base.indexOf(RUNTIME);
    const html = at < 0 ? base.replace('</body>', inject + '</body>') : base.slice(0, at) + inject + base.slice(at);
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'merry-christmas-' + new Date().getFullYear() + '-礼物.html';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    note('文件已生成，发给对方直接打开就能看到');
  }

  async function shareLink() {
    note('正在打包这棵树', true);
    const gift = await pack();
    if (!gift) return note('先挂上照片或写一句祝福再分享');
    const body = JSON.stringify(gift);
    if (body.length > SHARE_LIMIT) return note('照片和视频太大了，去掉几个再分享');
    let id, url;
    let status;
    try {
      const response = await fetch(API, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      status = response.status;
      if (status === 413) return note('照片和视频太大了，去掉几个再分享');
      if (!(status === 404 || status === 405 || status === 501)) {
        if (!response.ok) throw new Error('上传失败 ' + status);
        const data = await response.json();
        id = data.id;
        url = new URL('?g=' + encodeURIComponent(id), location.href).href;
      }
    } catch (error) {
      // 纯静态托管（GitHub Pages 之类）没有接口，或链路直接断了：把礼物压进链接本身，每份独立，互不覆盖
      status = 404;
    }
    if (status === 404 || status === 405 || status === 501) {
      id = await compressGift(gift);
      url = new URL('#g=' + encodeURIComponent(id), location.href).href;
    }
    markSent(id);
    const total = sent().length;
    // 这一份已经存好了，把本地这批清掉，下一批从头开始，十份二十份都互不相干
    await clearOwn();
    const copied = await copy(url);
    note(copied ? `第 ${total} 份链接已复制，照片已清空，可以接着传下一批` : `第 ${total} 份链接已生成，照片已清空`, true);
    if (!copied) prompt('复制这个链接发给对方', url);
    // 复制完再等一下，让画面回到干净的树上，方便直接上传下一批
    setTimeout(() => location.replace(location.pathname), 2600);
  }

  /** 写剪贴板。有的浏览器会一直不给结果，等 4 秒就交给对方手动复制 */
  const copy = async (url) => {
    try {
      await Promise.race([
        navigator.clipboard.writeText(url),
        new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 4000)),
      ]);
      return true;
    } catch {
      return false;
    }
  };

  /** 重置照片：清掉本地这一批，换一批重做一棵。每份链接都有自己的编号，旧的不会被覆盖 */
  async function resetPhotos() {
    await clearOwn();
    note('照片已清空，重新上传一批就好', true);
    setTimeout(() => location.replace(location.pathname), 800);
  }

  /** 找回上一份的链接，照片清掉之后也能再复制一次 */
  async function copyLast() {
    const list = sent();
    const last = list[list.length - 1];
    if (!last) return note('还没有分享过');
    const fragment = last.id.length > 60;
    const url = new URL((fragment ? '#g=' : '?g=') + encodeURIComponent(last.id), location.href).href;
    if (await copy(url)) note('上一个链接已复制，30 天内有效');
    else prompt('复制这个链接发给对方', url);
  }

  let busy = false;
  const run = (task) => async () => {
    if (busy) return;
    busy = true;
    try {
      await task();
    } catch (error) {
      console.error(error);
      note('没成功，再试一次');
    } finally {
      busy = false;
    }
  };
  const actions = {
    export: run(exportFile),
    share: run(shareLink),
    reset: run(resetPhotos),
    last: run(copyLast),
    greeting: () => writing(true),
    'greeting-done': () => writing(false),
  };

  // 重置照片和上一个链接只放在自己的页面上；打开别人的链接时不给入口，免得误清自己的作品
  const settings = tree?.querySelector('#xmas-settings');
  const sample = settings?.querySelector('[data-action="export"]');
  if (settings && sample && !viewerRef()) {
    const reset = sample.cloneNode(false);
    reset.dataset.action = 'reset';
    reset.textContent = '重置照片';
    settings.append(reset);
    if (sent().length) {
      const last = sample.cloneNode(false);
      last.dataset.action = 'last';
      last.textContent = '上一个链接';
      settings.append(last);
    }
  }

  // 打开别人的礼物时只当观众：藏掉上传、分享链接、分享文件、重置照片，别把别人的树改成自己的再转出去
  // 组件可能还没升级，等它把按钮建好再收；之后被重建也自动补上
  const applyViewerGating = () => {
    if (!viewerRef()) return;
    for (const action of ['upload', 'share', 'export', 'reset']) tree?.querySelector('[data-action="' + action + '"]')?.remove();
  };
  ready.then(applyViewerGating);
  if (tree) new MutationObserver(applyViewerGating).observe(tree, { childList: true, subtree: true });

  // 本地双击打开时没有服务器，收起分享链接
  if (!online) document.querySelector('[data-action="share"]')?.remove();

  // 网速慢时树的主脚本可能要二十几秒才到，页面会在 8 秒时先挂上「画不出这棵树」；等画布真的被撑开就收掉
  const late = setInterval(() => {
    const stage = document.querySelector('.stage');
    const canvas = document.querySelector('[data-tree-canvas]');
    if (!(window.customElements && window.customElements.get('xmas-tree'))) return;
    if (stage && canvas && canvas.width > 320 && 'fallback' in stage.dataset) delete stage.dataset.fallback;
  }, 800);
  setTimeout(() => clearInterval(late), 180000);

  // 手势要用 8MB 的 wasm 和模型，等页面空下来先悄悄拉进缓存，点「手势」时不用再等下载
  // 窄带（省流量模式 / 2G3G）下别预取，8MB 会把本来就慢的链路占满，拖累字体和照片
  const warmGesture = () => {
    const lazy = globalThis.__xmasLazy;
    if (!lazy) return;
    const net = navigator.connection;
    if (net && (net.saveData || /2g|3g/.test(net.effectiveType || ''))) return;
    for (const url of Object.values(lazy)) fetch(url, { cache: 'force-cache' }).catch(() => {});
  };
  if ('requestIdleCallback' in window) requestIdleCallback(warmGesture, { timeout: 8000 });
  else setTimeout(warmGesture, 7000);

  document.addEventListener('click', (event) => {
    const button =
      event.target instanceof Element &&
      event.target.closest('[data-action="export"], [data-action="share"], [data-action="reset"], [data-action="last"], [data-action="greeting"], [data-action="greeting-done"]');
    if (button) actions[button.dataset.action]();
  });
})();
