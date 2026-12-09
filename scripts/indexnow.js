#!/usr/bin/env node
// Tell IndexNow which pages the live deploy changed.
//
// IndexNow is a push channel into Bing's index (shared with Yandex, Seznam,
// Naver), and Bing's index is what ChatGPT search and Copilot read. Without it
// a changed page waits for Bing to recrawl it on its own schedule, which for a
// young, thinly linked domain is slow — and these pages carry this week's
// hours and occupancy, so a slow recrawl serves something stale.
//
// postbuild-web.js decides WHAT changed (the same content hash that sets each
// page's sitemap lastmod, recorded as `changed` in seo-lastmod.json). This
// decides WHEN to say so: only once the domain is serving that build, because
// a ping sent during the build has Bing fetch the page the previous
// deployment is still serving. Run by .github/workflows/indexnow.yml on
// Vercel's production deployment_status.
//
//   EXPECT_SHA=<commit> node scripts/indexnow.js   # wait for that deploy, then send
//   node scripts/indexnow.js --dry                 # print what the live build would send

const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, 'postbuild-web.js'), 'utf8');
const SITE = src.match(/^const SITE = '([^']+)'/m)?.[1];
const KEY = src.match(/^const INDEXNOW_KEY = '([0-9a-f]+)'/m)?.[1];
if (!SITE || !KEY) {
  console.error('✗ indexnow: could not read SITE / INDEXNOW_KEY from postbuild-web.js');
  process.exit(1);
}
const HOST = new URL(SITE).host;
const DRY = process.argv.includes('--dry');
const EXPECT = process.env.EXPECT_SHA || null;
const WAIT_MS = 10 * 60 * 1000;
const POLL_MS = 20 * 1000;
const BATCH = 10000; // the protocol's per-request cap

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The CDN caches the manifest like any file; a query string skips that cache.
const getManifest = async () => {
  const res = await fetch(`${SITE}/seo-lastmod.json?t=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`seo-lastmod.json HTTP ${res.status}`);
  return res.json();
};

(async () => {
  let m = await getManifest();
  if (EXPECT) {
    const deadline = Date.now() + WAIT_MS;
    while (m.commit !== EXPECT && Date.now() < deadline) {
      await sleep(POLL_MS);
      m = await getManifest();
    }
    if (m.commit !== EXPECT) {
      // Usually a newer deploy overtook this one. Its build diffed against
      // whatever was live, so these changes are in its own list — no loss.
      console.log(`indexnow: live build is ${m.commit || 'unknown'}, not ${EXPECT} — nothing to send for this deploy`);
      return;
    }
  }
  if (!Array.isArray(m.changed)) {
    console.log('indexnow: build had no previous manifest to diff against — sending nothing (sitemap covers it)');
    return;
  }
  const urls = m.changed.map((p) => `${SITE}${p}`);
  if (!urls.length) {
    console.log('indexnow: no page content changed in this deploy');
    return;
  }
  if (DRY) {
    console.log(`indexnow (dry): would send ${urls.length} URL(s) from build ${m.commit || '?'}`);
    for (const u of urls.slice(0, 20)) console.log(`  ${u}`);
    if (urls.length > 20) console.log(`  … ${urls.length - 20} more`);
    return;
  }

  // The search engine verifies ownership by fetching this file; if it isn't
  // served, every submission is rejected (403), so fail with the real cause.
  const keyRes = await fetch(`${SITE}/${KEY}.txt?t=${Date.now()}`);
  const keyBody = keyRes.ok ? (await keyRes.text()).trim() : '';
  if (keyBody !== KEY) throw new Error(`key file ${SITE}/${KEY}.txt not served (HTTP ${keyRes.status})`);

  for (let i = 0; i < urls.length; i += BATCH) {
    const urlList = urls.slice(i, i + BATCH);
    const res = await fetch('https://api.indexnow.org/indexnow', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ host: HOST, key: KEY, keyLocation: `${SITE}/${KEY}.txt`, urlList }),
    });
    // 200 = accepted, 202 = accepted while the key is still being verified.
    if (res.status !== 200 && res.status !== 202) {
      throw new Error(`IndexNow HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
    console.log(`✓ indexnow: submitted ${urlList.length} URL(s) (HTTP ${res.status})`);
  }
})().catch((err) => {
  console.error(`✗ indexnow: ${err.message}`);
  process.exit(1);
});
