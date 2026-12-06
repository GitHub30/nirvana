// Generates favicon / app icons / OG images (and, with SCREENSHOT_BASE set, manifest screenshots)
// using headless Chromium. Output is committed to public/.
//   node scripts/gen-assets.mjs                         icons + OG images
//   SCREENSHOT_BASE=http://localhost:4173 node scripts/gen-assets.mjs screenshots
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pub = join(root, 'public');

const LOTUS = `
  <path d="M32 11C38.5 18 41 26 41 33.5 41 41 37.5 46.5 32 50.5 26.5 46.5 23 41 23 33.5 23 26 25.5 18 32 11Z"/>
  <path opacity=".86" d="M21.5 30C16 26.8 10.5 26.2 6.5 27.2 7 37 13 46 22.5 49.2c3 1 6 1.4 8.5 1.4-6-4.1-9.7-10.1-9.7-17.1 0-1.2.1-2.4.2-3.5Z"/>
  <path opacity=".86" d="M42.5 30c5.5-3.2 11-3.8 15-2.8-.5 9.8-6.5 18.8-16 22-3 1-6 1.4-8.5 1.4 6-4.1 9.7-10.1 9.7-17.1 0-1.2-.1-2.4-.2-3.5Z"/>
  <rect x="14" y="54.5" width="36" height="3" rx="1.5"/>`;

function iconSvg({ maskable = false, radius = 112 } = {}) {
  const scale = maskable ? 5 : 6.2;
  const tx = 256 - 32 * scale;
  const ty = 256 - 34.5 * scale;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#e3913f"/>
      <stop offset=".55" stop-color="#b85c12"/>
      <stop offset="1" stop-color="#7f3506"/>
    </linearGradient>
    <radialGradient id="h" cx=".3" cy=".2" r=".8">
      <stop offset="0" stop-color="#fff" stop-opacity=".28"/>
      <stop offset="1" stop-color="#fff" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="512" height="512" rx="${maskable ? 0 : radius}" fill="url(#g)"/>
  <rect width="512" height="512" rx="${maskable ? 0 : radius}" fill="url(#h)"/>
  <g fill="#fff8ee" transform="translate(${tx} ${ty}) scale(${scale})">${LOTUS}
  </g>
</svg>`;
}

const SHORTCUT_PATHS = {
  check: '<path d="m3 7 2 2 4-4M3 17l2 2 4-4M13 6h8M13 12h8M13 18h8"/>',
  history: '<path d="M3 3v18h18M7 14l4-4 3 3 6-6"/>',
};

function shortcutSvg(kind) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96">
  <rect width="96" height="96" rx="22" fill="#9c4a0b"/>
  <g transform="translate(24 24) scale(2)" fill="none" stroke="#fff8ee" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${SHORTCUT_PATHS[kind]}</g>
</svg>`;
}

const OG = {
  ja: { name: '涅槃', title: '八正道と習慣の<br>振り返りチェックリスト', sub: '毎日を整える、静かな習慣アプリ', items: ['正見', '正思惟', '正語', '正念'], tags: ['無料', 'オフライン対応', '5言語'] },
  en: { name: 'Nirvana', title: 'Noble Eightfold Path<br>& Habit Reflection', sub: 'A calm daily checklist for mindful living', items: ['Right View', 'Right Intention', 'Right Speech', 'Right Mindfulness'], tags: ['Free', 'Works offline', '5 languages'] },
  zh: { name: '涅槃', title: '八正道与习惯的<br>每日反思清单', sub: '让每一天回归平静的习惯应用', items: ['正见', '正思维', '正语', '正念'], tags: ['免费', '支持离线', '5种语言'] },
  ko: { name: '열반', title: '팔정도와 습관을<br>돌아보는 체크리스트', sub: '하루를 고요히 가다듬는 습관 앱', items: ['정견', '정사유', '정어', '정념'], tags: ['무료', '오프라인 지원', '5개 언어'] },
  vi: { name: 'Niết Bàn', title: 'Tự phản tỉnh theo<br>Bát Chánh Đạo', sub: 'Danh sách mỗi ngày cho một tâm an yên', items: ['Chánh kiến', 'Chánh tư duy', 'Chánh ngữ', 'Chánh niệm'], tags: ['Miễn phí', 'Dùng ngoại tuyến', '5 ngôn ngữ'] },
};

const FONT = {
  ja: `'Noto Sans CJK JP'`,
  en: `'Noto Sans CJK JP'`,
  zh: `'Noto Sans CJK SC'`,
  ko: `'Noto Sans CJK KR'`,
  vi: `'Noto Sans CJK JP'`,
};
const SERIF = {
  ja: `'Noto Serif CJK JP'`,
  en: `'Noto Serif CJK JP'`,
  zh: `'Noto Serif CJK SC'`,
  ko: `'Noto Serif CJK KR'`,
  vi: `'Noto Serif CJK JP'`,
};

function ogHtml(lang) {
  const o = OG[lang];
  const check = `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`;
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><style>
  *{box-sizing:border-box;margin:0}
  body{width:1200px;height:630px;overflow:hidden;font-family:${FONT[lang]},sans-serif;color:#211d18;
    background:radial-gradient(circle at 85% 15%,#fbe2c4 0,transparent 45%),radial-gradient(circle at 10% 95%,#f3d7b6 0,transparent 40%),#f6f2ea;}
  .wrap{display:flex;height:100%;padding:64px 72px;gap:48px;align-items:center}
  .left{flex:1.25;min-width:0;display:flex;flex-direction:column;gap:22px}
  .brand{display:flex;align-items:center;gap:18px}
  .brand svg{width:84px;height:84px;border-radius:20px;box-shadow:0 8px 24px rgba(120,60,10,.25)}
  .name{font-family:${SERIF[lang]},serif;font-size:56px;font-weight:700;letter-spacing:.06em}
  h1{font-family:${SERIF[lang]},serif;font-size:${lang === 'en' || lang === 'vi' ? 54 : 58}px;line-height:1.22;font-weight:700;white-space:nowrap}
  .sub{font-size:28px;color:#62584d}
  .tags{display:flex;flex-wrap:wrap;gap:12px;margin-top:6px}
  .tag{white-space:nowrap;font-size:22px;font-weight:700;color:#9c4a0b;background:#fcefdf;border:2px solid #efc79c;border-radius:999px;padding:6px 18px}
  .card{flex:1;background:#fff;border-radius:28px;box-shadow:0 20px 50px rgba(80,50,20,.16);padding:28px;display:flex;flex-direction:column;gap:14px}
  .ring{display:flex;align-items:center;gap:18px;margin-bottom:6px}
  .ring b{font-size:40px}
  .row{display:flex;align-items:center;gap:16px;padding:14px 18px;border-radius:18px;border:2px solid #e3dbce;font-size:26px;font-weight:700}
  .row.on{background:#fcefdf;border-color:#efc79c}
  .box{width:34px;height:34px;border-radius:10px;border:3px solid #b9ab98;display:grid;place-items:center;flex:none}
  .on .box{background:#9c4a0b;border-color:#9c4a0b}
  </style></head><body><div class="wrap"><div class="left">
  <div class="brand">${iconSvg().replace('<svg ', '<svg aria-hidden="true" ')}<span class="name">${o.name}</span></div>
  <h1 data-fit>${o.title}</h1><p class="sub">${o.sub}</p>
  <div class="tags">${o.tags.map((t) => `<span class="tag">${t}</span>`).join('')}</div>
  </div><div class="card">
  <div class="ring"><svg width="86" height="86" viewBox="0 0 64 64"><circle cx="32" cy="32" r="26" fill="none" stroke="#e8e0d3" stroke-width="7"/><circle cx="32" cy="32" r="26" fill="none" stroke="#9c4a0b" stroke-width="7" stroke-linecap="round" stroke-dasharray="163.36" stroke-dashoffset="54" transform="rotate(-90 32 32)"/></svg><b>67%</b></div>
  ${o.items.map((it, i) => `<div class="row${i < 3 ? ' on' : ''}"><span class="box">${i < 3 ? check : ''}</span>${it}</div>`).join('')}
  </div></div></body></html>`;
}

async function shot(page, html, file, width, height, opts = {}) {
  await page.setViewportSize({ width, height });
  await page.setContent(html, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  // shrink [data-fit] text until every line fits its box (no awkward wraps in OG titles)
  await page.evaluate(() => {
    for (const el of document.querySelectorAll('[data-fit]')) {
      let size = parseFloat(getComputedStyle(el).fontSize);
      while (el.scrollWidth > el.clientWidth && size > 24) el.style.fontSize = `${--size}px`;
    }
  });
  await mkdir(dirname(file), { recursive: true });
  await page.screenshot({ path: file, type: 'png', omitBackground: !!opts.transparent });
  console.log('wrote', file.replace(root + '/', ''));
}

const svgPage = (svg, size, transparent = false) =>
  `<!doctype html><html><head><style>html,body{margin:0;background:${transparent ? 'transparent' : '#fff'}}svg{display:block;width:${size}px;height:${size}px}</style></head><body>${svg}</body></html>`;

const browser = await chromium.launch();
try {
  const mode = process.argv[2] ?? 'images';
  if (mode === 'images') {
    const page = await browser.newPage({ deviceScaleFactor: 1 });
    await writeFile(join(pub, 'favicon.svg'), iconSvg({ radius: 120 }));
    await shot(page, svgPage(iconSvg({ radius: 120 }), 32, true), join(pub, 'favicon-32.png'), 32, 32, { transparent: true });
    await shot(page, svgPage(iconSvg(), 192, true), join(pub, 'icons/icon-192.png'), 192, 192, { transparent: true });
    await shot(page, svgPage(iconSvg(), 512, true), join(pub, 'icons/icon-512.png'), 512, 512, { transparent: true });
    await shot(page, svgPage(iconSvg({ maskable: true }), 512), join(pub, 'icons/icon-maskable-512.png'), 512, 512);
    await shot(page, svgPage(iconSvg({ maskable: true }), 180), join(pub, 'icons/apple-touch-icon.png'), 180, 180);
    await shot(page, svgPage(shortcutSvg('check'), 96, true), join(pub, 'icons/shortcut-check.png'), 96, 96, { transparent: true });
    await shot(page, svgPage(shortcutSvg('history'), 96, true), join(pub, 'icons/shortcut-history.png'), 96, 96, { transparent: true });
    for (const lang of Object.keys(OG)) await shot(page, ogHtml(lang), join(pub, `og/og-${lang}.png`), 1200, 630);
  } else if (mode === 'screenshots') {
    const base = process.env.SCREENSHOT_BASE ?? 'http://localhost:4173';
    for (const lang of Object.keys(OG)) {
      const path = lang === 'ja' ? '/nirvana/' : `/nirvana/${lang}/`;
      for (const [kind, vp, dpr] of [
        ['narrow', { width: 390, height: 844 }, 2],
        ['wide', { width: 1280, height: 800 }, 1],
      ]) {
        const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: dpr, locale: lang, serviceWorkers: 'block' });
        await ctx.addInitScript((l) => {
          localStorage.setItem('nirvana:lang', l);
          localStorage.setItem('nirvana:langHintDismissed', '1');
        }, lang);
        const page = await ctx.newPage();
        await page.goto(base + path, { waitUntil: 'networkidle' });
        // check a few items so the screenshot shows progress
        const boxes = page.locator('.check');
        for (const i of [0, 1, 2, 3, 6, 8, 10, 13, 15, 18, 20]) await boxes.nth(i).click();
        await page.waitForTimeout(400);
        await page.locator('.toasts').evaluate((el) => (el.innerHTML = ''));
        await page.evaluate(() => window.scrollTo(0, 0));
        const file = join(pub, `screenshots/${lang}-${kind}.png`);
        await mkdir(dirname(file), { recursive: true });
        await page.screenshot({ path: file });
        console.log('wrote', file.replace(root + '/', ''));
        await ctx.close();
      }
    }
  }
} finally {
  await browser.close();
}
