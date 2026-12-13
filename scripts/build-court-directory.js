#!/usr/bin/env node
/*
 * Build data/court-directory.js — per-court facility facts (court counts, lights,
 * restrooms, nets) for tennis + pickleball, scraped from SF Rec & Park's public
 * court directories. Run with:  npm run build:directory
 *
 *   Tennis:     https://sfrecpark.org/1446/Tennis-Court-Directory
 *   Pickleball: https://sfrecpark.org/1772/Pickleball-Court-Directory
 *
 * Each directory is a single HTML table keyed by facility name. We parse the rows,
 * match each to one of our outdoor courts by name (sport-gated, with a few manual
 * aliases for names that don't line up), and write a courtId -> { sport: {...} }
 * map merged at runtime by lib/useCourts.js and shown on the court detail card.
 *
 * Resilience mirrors the other builds: live fetch -> last-good cache
 * (directory-cache.json); a fetch failure keeps the existing data file.
 */

const fs = require('fs');
const path = require('path');
const { fetchT } = require('./fetch-timeout');
const cheerio = require('cheerio');

const SOURCES = {
  tennis: 'https://sfrecpark.org/1446/Tennis-Court-Directory',
  pickleball: 'https://sfrecpark.org/1772/Pickleball-Court-Directory',
};
const CACHE_FILE = path.join(__dirname, 'directory-cache.json');
const OUT_FILE = path.join(__dirname, '..', 'data', 'court-directory.js');
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// Abort (keep last-good data) if fewer than this many courts get directory facts.
const MIN_COURTS_OK = 30;

// Directory facility name (normalized) -> our court id, for names that don't match
// by substring (the directory shortens or renames a few parks).
const ALIASES = {
  'alice marble rec center': 'alice-marble-tennis-courts-outdoor',
  'north beach': 'joe-dimaggio-playground-outdoor',
  rossi: 'angelo-j-rossi-playground-outdoor',
  'dolores park': 'mission-dolores-park-outdoor',
  larsen: 'carl-larsen-park-outdoor',
  mclaren: 'mclaren-park-tennis-courts-outdoor',
  'j p murphy': 'j-p-murphy-playground-outdoor',
  'margaret s hayward': 'margaret-s-hayward-playground-outdoor',
  'minnie and lovie ward': 'minnie-and-lovie-rec-center-outdoor',
  'stern grove': 'sigmund-stern-recreation-grove-outdoor',
};

// Pickleball open-play times for "See schedule" directory rows come from the
// schedule PDF each row links (DocumentCenter): openPlayFromPdf() parses the
// poster's weekly grid when the PDF has a text layer (Moscone) into a 7-day
// week of [startMin, endMin] blocks (0=Sun..6=Sat — same convention as
// court.dropins, so the app can merge them into the schedule rows). Some
// posters are flattened images with NO text layer (Presidio Wall, Rossi as of
// 2026-07) — those fall back to the entries below, transcribed from the
// posters: a `week` of open-play blocks, plus an optional `note` for nuance
// the week can't carry. The build logs when a fallback is used; re-verify
// these if SFRP posts a new poster (the log prints the PDF URL).
const PDF_FALLBACK = {
  // Poster: courts B/D/F are open play 9AM-dark every day; courts A/C/E are
  // open play 9AM-1PM (weekends 9AM-3PM) then reservable until dark. One
  // tagged open-play block per day (true via B/D/F, ending at the 8PM the app
  // uses for park daylight hours) REPLACES the generic dropins — pickleball
  // doesn't exist here before 9AM (tennis holds 7:30-9). The A/C/E split
  // rides OPEN_PLAY_NOTES.
  'presidio wall': { playWeek: Array.from({ length: 7 }, () => [[540, 1200, 'openplay']]) },
  // Poster ("Rossi Court 3"): open play Tue/Thu/Fri 9AM-3PM & Sun 9AM-5PM on
  // the main pod. Unlike Moscone, pickleball at Rossi is available all day on
  // OTHER courts (1 & 2 walk-up, court E reservable), so this is an open-play
  // overlay on the general daylight hours — NOT a playWeek replacement — and
  // the court split rides OPEN_PLAY_NOTES.
  rossi: { week: [[[540, 1020]], [], [[540, 900]], [], [[540, 900]], [[540, 900]], []] },
  // Moscone's poster parses live today (it has a text layer) — this transcription
  // is insurance for the day SFRP re-posts it as a flattened image like the two
  // above. Mirrors the 2025-09-15 poster exactly (what openPlayFromPdf returns):
  // playWeek REPLACES dropins with honest gaps while tennis holds courts 3 & 4.
  moscone: {
    playWeek: [
      [[420, 540, 'openplay']], // Sun
      [[420, 900, 'openplay'], [900, 1080, 'reservable']],
      [[420, 540, 'openplay'], [900, 1080, 'reservable']],
      [[420, 900, 'openplay'], [900, 1080, 'reservable']],
      [[420, 540, 'openplay'], [900, 1080, 'reservable']],
      [[420, 540, 'openplay'], [900, 1080, 'reservable']],
      [[420, 1020, 'openplay']], // Sat
    ],
  },
};

// Court-split / reservation nuance the weekly open-play blocks can't carry,
// transcribed from the same posters (applies to parsed and fallback courts
// alike); the card shows it under the weekly schedule. Re-verify with the
// posters when SFRP revises them.
const OPEN_PLAY_NOTES = {
  moscone: 'Evenings after the times shown: court 4 reservable for tennis or pickleball (Tue/Thu tennis-only); court 3 tennis-only.',
  'presidio wall': 'Courts B/D/F: open play all day. Courts A/C/E: reservable after 1 PM (3 PM weekends).',
  rossi: 'Open play is on court 3 (main pod), reservable after it ends. Courts 1 & 2: walk-up, bring your own net (tennis reservations may take them weekend mornings). Court E (permanent net): reservable all day.',
};

// The same posters constrain TENNIS at these facilities. Presidio Wall's poster
// covers every court, so tennis there is literally 7:30-9 AM daily — playWeek
// REPLACES the court's dropins.tennis at runtime (lib/useCourts.js), so the
// map's open-now status and the schedule agree. Moscone's and Rossi's posters
// govern only courts 3(&4) while their other courts stay all-day tennis, so
// they get a note instead of an override.
const TENNIS_ADJUST = {
  'presidio wall': {
    playWeek: Array.from({ length: 7 }, () => [[450, 540]]),
    note: 'Tennis 7:30-9 AM daily only — courts convert to pickleball at 9 AM. High-school tennis may reserve 3-6 PM in season.',
  },
  moscone: {
    note: 'Courts 3 & 4 host pickleball part-day; tennis-only Tue/Thu 9 AM-3 PM & Sun 9 AM-5 PM, shared 3-6 PM weekdays. Courts 1 & 2 all-day tennis.',
  },
  rossi: {
    note: 'Court 3 hosts pickleball part-day (shared from 3 PM weekdays / 5 PM weekends); courts 1 & 2 all-day tennis.',
  },
};

const norm = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ') // drop parentheticals like "(15th St)"
    .replace(/&/g, ' and ')
    .replace(/[.,'’"]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(jr|sr)\b/g, '')
    .trim()
    .replace(/\s+/g, ' ');

const num = (s) => {
  const n = parseInt(String(s).replace(/[^0-9]/g, ''), 10);
  return Number.isFinite(n) ? n : 0;
};
const yes = (s) => /^\s*y/i.test(String(s || ''));
// Three-state for a column the card asserts on. Both directory tables fill
// Lights for every row today (tennis 24 Yes / 40 No, pickleball 7 / 10), but
// yes() maps a blank to false, so a column that ever goes sparse would ship
// "No lights" onto courts nobody checked. Absent stays absent.
const yesNo = (s) => {
  const v = String(s ?? '').trim();
  if (!v) return undefined;
  return /^y/i.test(v);
};
// Only emit a key the source actually answered.
const opt = (k, v) => (v === undefined ? {} : { [k]: v });

async function getHtml(url) {
  const res = await fetchT(url, { headers: { 'User-Agent': BROWSER_UA } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

// Read a directory table into header-keyed row objects. Cell links survive as
// row._links[header] (absolute URLs) — the pickleball "See schedule" cells link
// each court's posted schedule PDF.
function parseTable($, table) {
  const rows = $(table).find('tr');
  const head = rows
    .first()
    .find('th,td')
    .map((i, c) => $(c).text().trim().replace(/\s+/g, ' '))
    .get();
  const out = [];
  rows.slice(1).each((i, tr) => {
    const cellEls = $(tr).find('th,td');
    const cells = cellEls.map((j, c) => $(c).text().trim().replace(/\s+/g, ' ')).get();
    if (!cells.length || !cells[0]) return;
    const row = { _links: {} };
    head.forEach((h, k) => {
      row[h] = cells[k] ?? '';
      const href = cellEls.eq(k).find('a[href]').attr('href');
      if (href) row._links[h] = new URL(href, 'https://sfrecpark.org').href;
    });
    out.push(row);
  });
  return out;
}

// ---- posted schedule PDFs ---------------------------------------------------
// Parse a court-schedule poster (e.g. Moscone's) into a compact open-play string.
// The template is a weekly grid: 7 day rows top-to-bottom Mon..Sun, each
// pickleball open-play block an "OPEN GROUP PLAY" label under a "PICKLEBALL"
// heading with its time range beside it. We pull positioned text via pdfjs-dist
// (build-only devDep, same as build-pools), cluster items into day rows by
// y-gaps, and take the time ranges x-aligned with each OPEN GROUP PLAY label.
// Returns null when the PDF has no text layer (a flattened image poster).
const TIME_RE = /^\d{1,2}(:\d{2})?(AM|PM)?\s*-\s*\d{1,2}(:\d{2})?(AM|PM)$/i;

// "7AM" / "10:30 a.m." → minutes from midnight; a missing meridiem borrows the
// range's end meridiem ("3-6PM" → 3PM).
function toMin(s, fallbackMer) {
  const m = String(s).trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?$/i);
  if (!m) return null;
  let h = +m[1] % 12;
  if (/^p/i.test(m[3] || fallbackMer || '')) h += 12;
  return h * 60 + (+m[2] || 0);
}

// "7AM-3PM" / "10:30 a.m. to 1:30 p.m." → [startMin, endMin], or null.
function parseRange(str) {
  const m = String(str).match(
    /(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?)\s*(?:-|–|to)\s*(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?))/i
  );
  if (!m) return null;
  const endMer = (m[2].match(/a\.?m\.?|p\.?m\.?/i) || [''])[0];
  const s = toMin(m[1], endMer);
  const e = toMin(m[2]);
  return s != null && e != null && e > s ? [s, e] : null;
}

// Explicit directory-cell text like "Tuesdays and Thursdays, 10:30 a.m. to
// 1:30 p.m." → a 7-day week (one shared time range), or null when unparseable.
const DAY_TOKENS = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
function weekFromText(text) {
  const days = new Set();
  const re = /\b(sun|mon|tue|wed|thu|fri|sat)[a-z]*\b/gi;
  let m;
  while ((m = re.exec(text))) days.add(DAY_TOKENS[m[1].toLowerCase()]);
  const range = parseRange(text);
  if (!days.size || !range) return null;
  const week = Array.from({ length: 7 }, () => []);
  for (const d of days) week[d] = [range];
  return week;
}

async function openPlayFromPdf(url) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const res = await fetchT(url, { headers: { 'User-Agent': BROWSER_UA } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await res.arrayBuffer()) }).promise;
  const page = await doc.getPage(1);
  const tc = await page.getTextContent();
  const items = tc.items
    .map((it) => ({ s: it.str.trim().replace(/\s+/g, ' '), x: it.transform[4], y: it.transform[5] }))
    .filter((it) => it.s);
  if (!items.length) return null; // image-only poster — caller falls back

  // Cluster into horizontal bands: rows of the grid sit far apart in y compared
  // to the lines within one block.
  const sorted = [...items].sort((a, b) => b.y - a.y);
  const bands = [];
  for (const it of sorted) {
    const band = bands[bands.length - 1];
    if (band && band[band.length - 1].y - it.y < 60) band.push(it);
    else bands.push([it]);
  }
  // Day rows are the bands that contain schedule times (title/footer bands don't).
  const dayBands = bands.filter((b) => b.some((it) => TIME_RE.test(it.s)));
  if (dayBands.length !== 7) {
    throw new Error(`expected 7 day rows in ${url}, found ${dayBands.length} — poster layout changed?`);
  }

  // Per day: time ranges x-aligned with a standalone "PICKLEBALL" heading — the
  // open-group-play blocks. Reservable blocks are headed "TENNIS OR PICKLEBALL"
  // (never plain PICKLEBALL), and as a guard we skip a heading whose block
  // carries an x-aligned RESERVABLE tag. (Most blocks also say "OPEN GROUP
  // PLAY", but e.g. Moscone's Sunday block omits it, so it can't be the anchor.)
  // Rows read top-to-bottom Mon..Sun; emit Sun-first to match court.dropins.
  // Blocks carry display tags: 'openplay' (standalone PICKLEBALL heading) and
  // 'reservable' (shared TENNIS OR PICKLEBALL heading). Tennis-only windows
  // simply don't appear, and court-specific evening slots (icon-only in the
  // poster) ride the facility note — so the week is the court's complete
  // pickleball hours and REPLACES the generic daylight dropins (playWeek).
  const week = Array.from({ length: 7 }, () => []);
  dayBands.forEach((band, i) => {
    const blocks = [];
    const collect = (headRe, tag, tol) => {
      for (const h of band.filter((it) => headRe.test(it.s))) {
        if (tag === 'openplay' && band.some((it) => /^reservable$/i.test(it.s) && Math.abs(it.x - h.x) < tol)) continue;
        for (const it of band) {
          if (TIME_RE.test(it.s) && Math.abs(it.x - h.x) < tol) {
            const r = parseRange(it.s);
            if (r) blocks.push([r[0], r[1], tag]);
          }
        }
      }
    };
    collect(/^pickleball$/i, 'openplay', 60);
    collect(/^tennis\s*or\s*pickleball$/i, 'reservable', 120);
    week[(i + 1) % 7] = blocks.sort((a, b) => a[0] - b[0]);
  });
  return week.some((d) => d.length) ? week : null;
}

// Our outdoor courts, indexed for name matching, with the sports each offers.
function ourCourts() {
  const outdoor = require('../data/outdoor-courts.js').default;
  const offers = (c, s) => (c.dropins?.[s] || []).some((d) => d && d.length);
  return outdoor.map((c) => ({
    id: c.id,
    name: c.name,
    n: norm(c.name),
    sports: ['tennis', 'pickleball'].filter((s) => offers(c, s)),
  }));
}

// Match a directory facility (for a given sport) to one of our courts. Sport-gated;
// prefers an alias, then exact name, then the closest name that contains the
// facility name as whole words (fewest extra tokens wins).
function matchCourt(facility, sport, courts) {
  const fn = norm(facility);
  if (ALIASES[fn]) return courts.find((c) => c.id === ALIASES[fn]) || null;
  // Prefer courts already known to offer the sport — that gate disambiguates
  // parks whose names overlap. But it can't be a hard requirement: a court's
  // sports come from DataSF, and SFRP's directory is the better authority on
  // what it runs, so gating on DataSF made SFRP's own pickleball rows for Alta
  // Plaza, Goldman, States Street and Willie "Woo Woo" Wong unmatchable — the
  // directory said pickleball, we discarded it for not being in DataSF first.
  // Fall back to the full list only when the gated pass finds nothing, so no
  // existing match can change.
  return pickBest(fn, courts.filter((c) => c.sports.includes(sport))) || pickBest(fn, courts);
}

function pickBest(fn, pool) {
  let best = null,
    bestScore = Infinity;
  for (const c of pool) {
    if (c.n === fn) return c; // exact
    const contains =
      c.n.startsWith(fn + ' ') || c.n.endsWith(' ' + fn) || c.n.includes(' ' + fn + ' ');
    if (!contains || fn.length < 4) continue;
    const extra = c.n.split(' ').length - fn.split(' ').length; // fewer extra words = closer
    if (extra < bestScore) {
      bestScore = extra;
      best = c;
    }
  }
  return best;
}

// ---- tennissf.com hitting-wall flags ----------------------------------------
// tennissf.com's court list is the only source marking which SF public courts
// have a practice/hitting wall — a purely factual flag folded into the tennis
// directory entries (everything else there duplicates SFRP data). Advisory
// source: any failure just skips the flags.
const TENNISSF_URL = 'https://www.tennissf.com/SF-Tennis-Courts';

async function tennisWalls(out, courts) {
  try {
    const html = await getHtml(TENNISSF_URL);
    // Venue blocks start at a literal "SF - <name>" heading and run until the
    // next one; a standalone "Wall" chip inside the block marks a hitting wall.
    const seen = new Set();
    let flagged = 0;
    for (const seg of html.split('SF - ').slice(1)) {
      const name = seg.slice(0, seg.indexOf('<')).replace(/\s+/g, ' ').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      if (!/>\s*Wall\s*</.test(seg)) continue;
      const court = matchCourt(name, 'tennis', courts);
      if (court) {
        // A court can have a wall without appearing in SFRP's tennis directory
        // (e.g. Sunset Rec Center) — a minimal wall-only entry is fine; the
        // card skips the court-count chip when `total` is absent.
        ((out[court.id] ||= {}).tennis ||= {}).wall = true;
        flagged++;
      } else {
        console.log(`  ⚠ tennissf wall venue unmatched: ${name}`);
      }
    }
    console.log(`  tennissf: hitting-wall flag on ${flagged} courts`);
  } catch (e) {
    console.log(`  ⚠ tennissf: ${e.message} — wall flags skipped`);
  }
}

// ---- tennissf.com community ratings ------------------------------------------
// Each tennissf court_detail page carries what no official source publishes:
// player ratings of the court (overall / surface / how crowded, out of 5) and a
// lifetime count of league matches played there. Purely advisory community
// color, rendered as one line on the tennis card; unrated venues and any
// fetch/parse failure are skipped. Their page text flattens to
// "Court Rating (6 rating(s) …) Overall Rating 60.0% Complete 3.0 Surface
// Rating … Crowded …" — the number after each "% Complete" is the 0-5 score.
async function tsfRatings(out, courts) {
  try {
    const html = await getHtml(TENNISSF_URL);
    const slugs = [...new Set([...html.matchAll(/href="(\/court_detail\/[^"]+)"/g)].map((m) => m[1]))];
    let rated = 0;
    for (const slug of slugs) {
      let page;
      try {
        page = await getHtml('https://www.tennissf.com' + slug);
      } catch {
        continue;
      }
      const text = cheerio.load(page)('body').text().replace(/\s+/g, ' ');
      const pick = (re) => {
        const m = text.match(re);
        return m ? Number(m[1]) : null;
      };
      const ratings = pick(/\((\d+)\s*rating/i);
      const overall = pick(/Overall Rating\s*[\d.]+%\s*Complete\s*([\d.]+)/i);
      if (!ratings || overall == null) continue; // unrated venue
      // Title is the only clean name delimiter: " SF - <name> tennis courts | …"
      // (body text runs the name straight into the street address).
      const name = ((page.match(/<title>\s*SF - (.*?)\s*tennis courts/i) || [])[1] || '').trim();
      const court = name && matchCourt(name, 'tennis', courts);
      if (!court) continue; // private club or venue outside our data
      const surface = pick(/Surface Rating\s*[\d.]+%\s*Complete\s*([\d.]+)/i);
      const crowded = pick(/Crowded\s*[\d.]+%\s*Complete\s*([\d.]+)/i);
      const matches = pick(/Matches Played Here\s*(\d+)/i);
      ((out[court.id] ||= {}).tennis ||= {}).tsf = {
        ratings,
        overall,
        ...(surface != null ? { surface } : {}),
        ...(crowded != null ? { crowded } : {}),
        ...(matches ? { matches } : {}),
        // The court_detail page these numbers came from — the card credits
        // tennissf and links here (App.js SourceCredit).
        src: 'https://www.tennissf.com' + slug,
      };
      rated++;
    }
    console.log(`  tennissf: community ratings on ${rated} courts (${slugs.length} venue pages)`);
  } catch (e) {
    console.log(`  ⚠ tennissf ratings: ${e.message} — skipped`);
  }
}

// ---- pickleballsf.com enrichment --------------------------------------------
// The community-maintained venue pages provide what SFRP doesn't publish: a
// short human description of each location. SFRP stays CANONICAL for schedules
// — pickleballsf can lag (their Buena Vista page still referenced Spotery,
// SFRP's pre-rec.us booking system) — so schedule-looking text from these
// pages is only LOGGED as an advisory cross-reference, never written to data.
// The site is WordPress, so we read its REST API instead of scraping the pages:
// one request returns every mapped venue with clean markup AND a `modified`
// timestamp, which is the only staleness signal available (several venue pages
// haven't been touched since 2022). mod_security 406s a request that doesn't
// send a browser User-Agent, and blocks wp-sitemap.xml outright, but the REST
// API itself is open. Venue pages are POSTS, not pages — wp/v2/pages holds only
// the site's nav/boilerplate.
//
// Keyed by pickleballsf URL slug (stabler than page titles) -> our court id.
const PBSF_API = 'https://pickleballsf.com/wp-json/wp/v2/posts';
const PBSF_VENUES = {
  'buena-vista-park': 'buena-vista-park-outdoor',
  'christopher-playground': 'george-christopher-playground-outdoor',
  // Reachable only since SFRP's directory rows for these two started matching
  // (see matchCourt) — before that they had no pickleball entry to attach to.
  'golden-gate-park-tennis-complex': 'goldman-tennis-center-outdoor',
  'states-street-playground': 'states-street-playground-outdoor',
  'crocker-amazon': 'crocker-amazon-playground-outdoor',
  'jackson-playground': 'jackson-playground-outdoor',
  'larsen-playground-pb-court-hub': 'carl-larsen-park-outdoor',
  'louis-sutter-pickleball-complex': 'louis-sutter-playground-outdoor',
  'moscone-playground': 'moscone-rec-center-outdoor',
  'parkside-square-courts': 'parkside-square-outdoor',
  'presidio-wall': 'presidio-wall-playground-outdoor',
  'richmond-playground': 'richmond-playground-outdoor',
  'rossi-playground': 'angelo-j-rossi-playground-outdoor',
  'stern-grove-playground': 'sigmund-stern-recreation-grove-outdoor',
  'upper-noe-recreation-center': 'upper-noe-rec-center-outdoor',
};

// Indoor rec-center pickleball, where pickleballsf is the ONLY source. SFRP
// lists "Pickleball (Indoor)" as a facility amenity at these gyms but publishes
// no drop-in row for it, so build-indoor-courts.js correctly scrapes an empty
// week and the sessions are invisible app-wide (build-classes.js skips map-sport
// drop-ins too, so they can't surface there either).
//
// This is the one place a community schedule is allowed into the data, and only
// because SFRP is silent — `communityWeek` is merged by lib/useCourts.js ONLY
// into a sport whose week is empty, so it can never override SFRP.
//
// Trust it exactly as far as it has earned. Against the 8 sessions where SFRP
// also publishes (Glen Park, Eureka Valley, Richmond), this source got the DAY
// right 8/8 and the START time 7/8, but the END time only 3/8 — missing by -90,
// -60, -30, -30 and +60 minutes. It is wrong in BOTH directions, so the blocks
// are tagged 'community' and the card labels them rather than presenting them
// as posted hours.
// `schedule: true` = SFRP publishes no drop-in row for this gym, so the
// community week is the only one there is. The other three DO have SFRP hours
// and take facts only — emitting a communityWeek for them would be discarded at
// runtime anyway, but it would also light up the card's "times reported by…"
// warning over hours that actually came from the city, which would be a lie.
const PBSF_INDOOR = {
  'hamilton-recreation-center': { id: 'hamilton-recreation-center', schedule: true },
  'minnie-lovie-ward-rec-center': { id: 'minnie-lovie-ward-recreation-center', schedule: true },
  // Upper Noe stays listed but is currently rejected by the stale-year guard
  // below: its own schedule is captioned "(2022)". Left in the map deliberately
  // so it starts working by itself if they ever refresh the page.
  'upper-noe-recreation-center': { id: 'upper-noe-recreation-center', schedule: true },
  'glen-park-rec-center': { id: 'glen-park-recreation-center' },
  'eureka-valley-recreation-center': { id: 'eureka-valley-recreation-center' },
  'richmond-recreation-center': { id: 'richmond-recreation-center' },
};

// Whether a venue lends gear, which decides if a beginner can turn up with
// nothing — the single most useful fact this source carries, and one no
// official feed publishes. Five of the six indoor gyms lend paddles; four of
// those lend balls too. Normalized to an enum rather than kept as scraped
// English so the card can localize it like everything else.
function pbsfLoaner(sections) {
  for (const b of sections.header || []) {
    for (const sent of b.text.split(/(?<=[.!?])\s+/)) {
      if (!/\b(loaner|borrow|check ?out)\b/i.test(sent)) continue;
      if (!/\bpaddles?\b/i.test(sent)) continue;
      return /\bballs?\b/i.test(sent) ? 'paddles-balls' : 'paddles';
    }
  }
  return null;
}

// A schedule the page itself dates ("DROP-IN SESSIONS: (2022)") is not a
// schedule. Reject anything captioned with a year this far in the past.
const PBSF_SCHEDULE_MAX_AGE_YEARS = 2;

// Last-resort descriptions, used only if a venue page stops yielding one at all
// (pbsfDesc now composes bulleted pages from their own bullets, which is where
// both of these came from). Kept as a safety net against a page redesign.
const PBSF_DESC_FALLBACK = {
  'larsen-playground-pb-court-hub':
    'Dedicated drop-in pickleball hub — "next up" paddle queues when busy. Bring your own paddle and balls; no fees. Play during daylight hours (no play before 7:30 AM).',
  'crocker-amazon': '4 permanent pickleball courts, reservable on rec.us.',
};

// The API hands back decoded text where the HTML scrape saw entities, so the
// literal characters need the same normalizing the entity forms already got —
// otherwise the same sentence renders differently depending on the source path.
const dehtmlText = (s) =>
  String(s)
    .replace(/<[^>]+>/g, '')
    .replace(/&#0?38;|&amp;/g, '&')
    .replace(/&#8217;|&rsquo;|&#039;|[‘’]/g, "'")
    .replace(/&#8211;|&ndash;|–/g, '-')
    .replace(/&#8212;|&mdash;/g, '—')
    .replace(/&#8220;|&#8221;|&quot;|[“”]/g, '"')
    .replace(/&nbsp;| /g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

// Fetch every mapped venue in ONE request (the slug filter takes a comma list),
// rather than a page load apiece.
async function pbsfFetch(slugs) {
  // `link` is the venue's canonical page — carried through to descSrc so the
  // credit shown beside their description points at the page it came from.
  const url = `${PBSF_API}?per_page=100&slug=${slugs.join(',')}&_fields=slug,modified,content,link`;
  const res = await fetchT(url, { headers: { 'User-Agent': BROWSER_UA } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for pickleballsf API`);
  const posts = await res.json();
  return new Map(posts.map((p) => [p.slug, p]));
}

// A venue page is a two-column Enfold layout. The `av_two_third` column is the
// venue; its `av_one_third` sibling is an "Other OUTDOOR courts" nav list whose
// text (other venues' names, post dates, author bylines) would otherwise land in
// the extract. Inside the main column, headings delimit the sections, so the
// venue's own header — name, court-count line, address, description — is
// everything above the first one. Confining `desc` to that header region is what
// keeps schedule text out of it: the old whole-page scrape pulled Moscone's and
// Parkside's descriptions straight out of their Play Schedule sections.
const PBSF_SECTIONS = [
  [/^play schedule/i, 'schedule'],
  [/^(more|additional) information/i, 'links'],
  [/^how to get there/i, 'directions'],
];

function pbsfSections(html) {
  const $ = cheerio.load(html);
  const main = $('.flex_column.av_two_third').first();
  const scope = main.length ? main : $.root();
  const sections = { header: [] };
  let cur = 'header';
  scope.find('h1,h2,h3,h4,h5,p,li').each((_, el) => {
    const tag = el.tagName.toLowerCase();
    const text = dehtmlText($(el).text());
    if (!text) return;
    if (/^h[1-5]$/.test(tag)) {
      const hit = PBSF_SECTIONS.find(([re]) => re.test(text));
      if (hit) {
        cur = hit[1];
        sections[cur] = sections[cur] || [];
        return;
      }
    }
    (sections[cur] = sections[cur] || []).push({ tag, text });
  });
  return sections;
}

// These pages are edited at wildly different cadences — some were last touched
// in 2022 — and two kinds of claim in them decay, each needing its own handling.
//
// (1) Dead booking systems, scrubbed at ANY age. SFRP retired Spotery for
// rec.us, so a sentence naming it is simply wrong today, and we were shipping
// "This location is not on Spotery" onto a live card. Drop the whole sentence:
// what it conveys (not on Spotery = walk-up only) is already carried, and kept
// current, by the reservable/walkup counts scraped from SFRP above. Deleting
// the claim is safer than rewriting it — a stale page is not evidence about
// which system a court is on now.
const PBSF_DEAD_SYSTEM_RE = /[^.!?]*\bspotery\b[^.!?]*(?:[.!?]\s*|$)/gi;

// (2) Recency claims, scrubbed only once the page is old. "New courts",
// "recently resurfaced" were true when written and quietly stopped being so.
// Strip just the temporal qualifier and keep the fact it modifies — the courts
// described are still there, they're only no longer new.
const PBSF_STALE_YEARS = 2;
const PBSF_RECENCY_RES = [/^new\s+(?=\w)/i, /\b(recently|newly|brand[- ]new)\s+(?=\w)/gi];

function pbsfFreshen(desc, modified) {
  let out = desc.replace(PBSF_DEAD_SYSTEM_RE, '').trim();
  const years = (Date.now() - Date.parse(modified)) / 31557600000;
  if (years >= PBSF_STALE_YEARS) {
    for (const re of PBSF_RECENCY_RES) out = out.replace(re, '');
    out = out.charAt(0).toUpperCase() + out.slice(1);
  }
  // Removing a mid-paragraph sentence takes the space that followed the previous
  // one with it ("…2 pickleball courts.Must bring net"). Only re-space before a
  // capital, so a bare domain like "sfrecpark.org" isn't split in half.
  return out.replace(/([.!?])(?=[A-Z])/g, '$1 ').replace(/\s+/g, ' ').trim();
}

// Build the card description out of the header region. Two shapes in the wild:
// most venues write a prose paragraph, but several (Larsen, Parkside, Moscone,
// Crocker) summarize themselves as a bullet list of short facts instead, and
// those bullets ARE the description — joining them beats the hand-transcribed
// fallbacks the bulleted pages used to need. Note the blocks aren't restricted
// to <p>: these pages put body prose in <h3>/<h4> too, and it's the >=80 char
// test that excludes the venue name, court-count line and address (all short).
function pbsfDesc(sections) {
  const blocks = sections.header || [];
  const texts = blocks.map((b) => b.text);
  const usable = (p) =>
    !/https?:/i.test(p) && !/pickleball community is a friendly/i.test(p) &&
    (p.match(/[a-z]/gi) || []).length / p.length > 0.6;

  const candidates = texts.filter((p) => p.length >= 80 && usable(p));
  // Require the lead to actually be about the courts. Falling back to
  // candidates[0] the way this used to would make Moscone's description its
  // parking advice, since that's its only long line in the header.
  const desc = candidates.find((p) => /pickleball|court/i.test(p));

  if (desc) {
    // Drop a lead sentence that references the source page's own layout
    // ("Dedicated hours for pickleball below. …") — meaningless in our card.
    const cleaned = desc
      // Only when below/above ENDS the sentence ("Dedicated hours for
      // pickleball below."), which is what a page-layout reference looks like.
      // Matching it anywhere ate real geography — States Street's "just below
      // Randall Museum" left the card describing nothing but its parking.
      .replace(/^[^.!?]*\b(below|above)\s*[.!?]\s*/i, '')
      // ...and a trailing lead-in that ran into a list on the source page
      // ("Open play hours are:") — a dangling colon reads broken in our card.
      .replace(/\s*[^.!?]*:$/, '');
    let finalDesc = cleaned.length >= 40 ? cleaned : desc;
    // Append one practical tip (parking / restrooms / entrance) when the
    // page has one and it fits — e.g. Louis Sutter's driveway directions.
    const practical = candidates.find(
      (p) => p !== desc && /parking|restroom|entrance|water fountain/i.test(p)
    );
    if (practical && (finalDesc + practical).length <= 330) {
      finalDesc += ' ' + practical.replace(/\s*[^.!?]*:$/, '');
    }
    return clampDesc(finalDesc);
  }

  // Bulleted page: join the header bullets in document order. Skip the address
  // line, and stop before a bullet that would blow the budget rather than
  // truncating one mid-sentence.
  const bullets = blocks
    .filter((b) => b.tag === 'li' && b.text.length >= 12 && usable(b.text))
    // Strip pointers to the source page's own layout ("(see below)") — they
    // refer to a schedule table our card doesn't show.
    .map((b) => b.text.replace(/\s*\((?:see\s+)?(?:below|above)\)/gi, '').trim())
    .filter((p) => p.length >= 12 && !/^\d+\s+\S+.*\b(st|ave|avenue|blvd|street|way|rd)\b\.?,?\s*/i.test(p));
  if (bullets.length) {
    let joined = '';
    for (const b of bullets) {
      const piece = /[.!?]$/.test(b) ? b : b + '.';
      if (joined && (joined + ' ' + piece).length > 300) break;
      joined = joined ? `${joined} ${piece}` : piece;
    }
    if (joined) return joined;
  }

  // Neither court-specific prose nor bullets: take the longest usable block.
  // Reached only by pages that describe the venue without naming the sport
  // (Hamilton opens "…a large multi-use facility…"), which otherwise ended up
  // with no description at all. Last in the chain so it can't pre-empt the
  // better two — Moscone's bullets still beat its parking paragraph.
  const longest = candidates.sort((a, b) => b.length - a.length)[0];
  return longest ? clampDesc(longest) : null;
}

const clampDesc = (s) =>
  s.length > 340 ? s.slice(0, 337).replace(/[,;\s]+\S*$/, '') + '…' : s;

// Parse a venue's Play Schedule section into a dropins-style week. Each line is
// one day-plus-range ("Wednesdays 10:30 AM - 1:30 PM", "Wed evenings 4 PM -
// 6:30 PM"), so weekFromText handles a line at a time and the results union.
// Returns { week, staleYear } — staleYear set when the section captions itself
// with an old year, which disqualifies the whole schedule.
function pbsfIndoorWeek(sections) {
  const lines = (sections.schedule || []).map((b) => b.text);
  const thisYear = new Date().getFullYear();
  let staleYear = null;
  for (const line of lines) {
    const m = line.match(/\((19|20)\d{2}\)/);
    if (m) {
      const y = +m[0].slice(1, -1);
      if (thisYear - y >= PBSF_SCHEDULE_MAX_AGE_YEARS) staleYear = y;
    }
  }
  const week = Array.from({ length: 7 }, () => []);
  let found = 0;
  for (const line of lines) {
    const w = weekFromText(line);
    if (!w) continue;
    for (let d = 0; d < 7; d++) {
      for (const range of w[d]) {
        if (week[d].some((b) => b[0] === range[0] && b[1] === range[1])) continue;
        week[d].push([range[0], range[1], 'community']);
        found++;
      }
    }
  }
  if (!found) return { week: null, staleYear };
  for (const d of week) d.sort((a, b) => a[0] - b[0]);
  return { week, staleYear };
}

async function pbsfEnrich(out) {
  const slugs = [...Object.keys(PBSF_VENUES), ...Object.keys(PBSF_INDOOR)];
  let posts;
  try {
    posts = await pbsfFetch(slugs);
  } catch (e) {
    // One request covers every venue, so a single blip would otherwise drop all
    // 13 descriptions — and main() caches whatever this build produced, making
    // the loss stick. Carry the last-good descriptions forward instead, the same
    // live -> cache fallback the rest of the build uses.
    const cached = (loadCache() || {}).directory || {};
    let kept = 0;
    for (const courtId of Object.values(PBSF_VENUES)) {
      const desc = ((cached[courtId] || {}).pickleball || {}).desc;
      const entry = out[courtId] && out[courtId].pickleball;
      if (desc && entry) {
        entry.desc = desc;
        kept++;
      }
    }
    console.log(`  ⚠ pickleballsf: ${e.message} — kept ${kept} cached descriptions`);
    return;
  }
  const missing = slugs.filter((s) => !posts.has(s));
  if (missing.length) console.log(`  ⚠ pickleballsf: no post for ${missing.join(', ')}`);

  let added = 0;
  for (const [slug, courtId] of Object.entries(PBSF_VENUES)) {
    const entry = out[courtId] && out[courtId].pickleball;
    const post = posts.get(slug);
    if (!entry || !post) continue;
    const sections = pbsfSections(post.content.rendered);
    const raw = pbsfDesc(sections) || PBSF_DESC_FALLBACK[slug];
    if (raw) {
      const desc = pbsfFreshen(raw, post.modified);
      if (desc !== raw) {
        console.log(`  ✂ pickleballsf ${slug} (${post.modified.slice(0, 10)}): scrubbed a stale claim`);
      }
      if (desc) {
        entry.desc = clampDesc(desc);
        // Attribution travels with the text — the card credits pickleballsf and
        // links here (App.js SourceCredit).
        if (post.link) entry.descSrc = post.link;
        added++;
      }
    }
    // Advisory cross-reference: surface their schedule text beside ours so a
    // human running the build can spot drift — SFRP data is not overwritten.
    const sched = (sections.schedule || [])
      .map((b) => b.text)
      .filter((p) => /open play|drop-?in|group play/i.test(p) && /\d/.test(p));
    if (sched.length && (entry.playWeek || entry.openPlayWeek)) {
      console.log(`  ✎ pickleballsf x-ref for ${courtId} (page updated ${post.modified.slice(0, 10)}):`);
      for (const s of sched.slice(0, 3)) console.log(`      "${s.slice(0, 140)}"`);
    }
  }
  console.log(`  pickleballsf: descriptions for ${added} courts`);

  // Indoor rec centers: facts for all of them, plus a schedule for the ones
  // where SFRP publishes none.
  let weeks = 0;
  let loaners = 0;
  for (const [slug, { id: courtId, schedule }] of Object.entries(PBSF_INDOOR)) {
    const post = posts.get(slug);
    if (!post) continue;
    const sections = pbsfSections(post.content.rendered);
    const facts = {};

    const loaner = pbsfLoaner(sections);
    if (loaner) {
      facts.loaner = loaner;
      loaners++;
    }

    if (schedule) {
      const { week, staleYear } = pbsfIndoorWeek(sections);
      if (staleYear) {
        console.log(`  ⊘ pickleballsf ${slug}: schedule captioned "(${staleYear})" — too old to publish`);
      } else if (!week) {
        console.log(`  ⊘ pickleballsf ${slug}: no parseable drop-in times`);
      } else {
        facts.communityWeek = week;
        facts.communitySrc = 'pickleballsf.com';
        const days = week.filter((d) => d.length).length;
        console.log(`  + pickleballsf indoor week for ${courtId}: ${days} day(s) (page ${post.modified.slice(0, 10)})`);
        weeks++;
      }
      // Only these gyms have no description from anywhere else; the other three
      // already carry SFRP-backed cards.
      const raw = pbsfDesc(sections);
      if (raw) {
        facts.desc = clampDesc(pbsfFreshen(raw, post.modified));
        // Same attribution the outdoor venues get — the card credits
        // pickleballsf and links to this venue page.
        if (post.link) facts.descSrc = post.link;
      }
    }

    if (!Object.keys(facts).length) continue;
    const entry = (out[courtId] = out[courtId] || {});
    entry.pickleball = { ...(entry.pickleball || {}), ...facts };
  }
  if (weeks) console.log(`  pickleballsf: ${weeks} indoor community schedule(s) SFRP doesn't publish`);
  if (loaners) console.log(`  pickleballsf: loaner gear at ${loaners} indoor gym(s)`);
}

function loadCache() {
  try {
    return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

async function build() {
  const courts = ourCourts();
  const out = {}; // courtId -> { sport: {...} }
  const misses = [];

  // --- Tennis ---
  const $t = cheerio.load(await getHtml(SOURCES.tennis));
  for (const r of parseTable($t, $t('table').first())) {
    const facility = r['Facility'];
    const court = matchCourt(facility, 'tennis', courts);
    const total = num(r['Total courts']);
    if (!court) {
      if (total > 0) misses.push(`tennis: ${facility}`);
      continue;
    }
    const tAdj = TENNIS_ADJUST[norm(facility)];
    (out[court.id] ||= {}).tennis = {
      total,
      reservable: num(r['Reservable courts']),
      walkup: num(r['Walk-up courts']),
      ...opt('lights', yesNo(r['Lights'])),
      restrooms: yes(r['Restrooms']),
      ...(tAdj && tAdj.playWeek ? { playWeek: tAdj.playWeek } : {}),
      ...(tAdj && tAdj.note ? { note: tAdj.note } : {}),
    };
  }

  // --- Pickleball (outdoor table only; indoor gym courts aren't in our data) ---
  const $p = cheerio.load(await getHtml(SOURCES.pickleball));
  for (const r of parseTable($p, $p('table').first())) {
    const facility = r['Facility'];
    const court = matchCourt(facility, 'pickleball', courts);
    const total = num(r['Total courts']);
    if (!court) {
      if (total > 0) misses.push(`pickleball: ${facility}`);
      continue;
    }
    const nets = (r['Nets*'] || r['Nets'] || '').trim();
    // "Open Play" column: a court count (dedicated open-play courts), explicit
    // times ("Tues/Thurs 10:30am-1:30pm"), or "See schedule" linking the court's
    // posted schedule PDF — parsed when it has a text layer, else the transcribed
    // fallback above.
    const openKey = Object.keys(r).find((k) => /open\s*play/i.test(k) && k !== '_links');
    const openRaw = openKey ? String(r[openKey]).trim() : '';
    const openPlayCourts = /^\d+$/.test(openRaw) ? num(openRaw) : 0;
    let openPlayWeek = null;
    let pbPlayWeek = null; // authoritative pickleball hours replacing base dropins
    let openPlayTimes = openRaw && !/^\d+$/.test(openRaw) ? openRaw : null;
    if (openPlayTimes && /^(see\s+)?schedule/i.test(openPlayTimes)) {
      const link = openKey && r._links[openKey];
      if (link) {
        try {
          pbPlayWeek = await openPlayFromPdf(link);
        } catch (e) {
          console.log(`  ⚠ ${facility} schedule PDF: ${e.message}`);
        }
      }
      if (!pbPlayWeek) {
        const fb = PDF_FALLBACK[norm(facility)];
        openPlayWeek = (fb && fb.week) || null;
        pbPlayWeek = (fb && fb.playWeek) || null;
        console.log(
          `  ↺ ${facility}: open-play from ${fb ? 'transcribed fallback' : 'nowhere (left as-is)'}` +
            (link ? ` — poster is not machine-readable, re-verify against ${link}` : '')
        );
      }
    } else if (openPlayTimes) {
      // Explicit times right in the cell (e.g. Upper Noe) — structure when parseable.
      openPlayWeek = weekFromText(openPlayTimes);
    }
    if (openPlayWeek || pbPlayWeek) openPlayTimes = null; // structured data supersedes the string
    const note = OPEN_PLAY_NOTES[norm(facility)] || null;
    (out[court.id] ||= {}).pickleball = {
      total,
      reservable: num(r['Reservable']),
      walkup: num(r['Walk-up shared use']),
      ...opt('lights', yesNo(r['Lights'])),
      restrooms: yes(r['Restrooms']),
      nets: nets || null,
      ...(openPlayCourts > 0 ? { openPlayCourts } : {}),
      ...(openPlayWeek ? { openPlayWeek } : {}),
      ...(pbPlayWeek ? { playWeek: pbPlayWeek } : {}),
      ...(openPlayTimes ? { openPlayTimes } : {}),
      ...(note ? { note } : {}),
    };
  }

  await tennisWalls(out, courts);
  await tsfRatings(out, courts);
  await pbsfEnrich(out);

  let count = 0;
  for (const id of Object.keys(out)) count += Object.keys(out[id]).length;
  if (count < MIN_COURTS_OK) {
    throw new Error(`only ${count} directory readings (min ${MIN_COURTS_OK}) — page shape may have changed`);
  }
  if (misses.length) console.log(`  ⚠ unmatched directory rows:\n    ${misses.join('\n    ')}`);
  return { out, count };
}

function render(directory, generatedAt) {
  const ids = Object.keys(directory).sort();
  const body = ids
    .map((id) => `  ${JSON.stringify(id)}: ${JSON.stringify(directory[id])},`)
    .join('\n');
  return `// AUTO-GENERATED by scripts/build-court-directory.js — do not edit by hand.
// Regenerate with: npm run build:directory
// Generated: ${generatedAt}
//
// Per-court facility facts from SF Rec & Park's tennis + pickleball court
// directories. Map of our court id -> { sport: { total, reservable, walkup,
// lights, restrooms, [dedicated], [nets], [openPlayCourts], [openPlayTimes] } }.
// openPlayCourts = dedicated open-play court count; openPlayWeek = shared-use
// open-play blocks as a dropins-style week (0=Sun..6=Sat, [startMin, endMin] —
// parsed from the posted schedule PDF each "See schedule" row links, or from
// explicit cell text; transcribed fallback for image-only posters); openPlayTimes
// = display-only string when the times can't be structured; note = court-split /
// reservation nuance shown under the card's schedule; desc = short location
// description from pickleballsf.com (community site — descriptions only, never
// schedules); wall (tennis) = practice/hitting wall on site (tennissf.com);
// playWeek (tennis) =
// authoritative week that REPLACES the court's dropins for that sport at runtime
// (poster covers every court, e.g. Presidio Wall). Merged onto courts by
// lib/useCourts.js; the card folds openPlayWeek into the weekly schedule rows
// tagged "(open play)".

export const DIRECTORY = {
${body}
};

export default DIRECTORY;
`;
}

async function main() {
  console.log('Fetching SF Rec & Park court directories…');
  let directory, source;
  try {
    const { out, count } = await build();
    directory = out;
    source = 'live';
    fs.writeFileSync(
      CACHE_FILE,
      JSON.stringify({ directory, fetchedAt: new Date().toISOString() }, null, 2) + '\n'
    );
    console.log(`  parsed ${count} court-sport entries`);
  } catch (e) {
    const cache = loadCache();
    if (!cache || !cache.directory) {
      throw new Error(`fetch failed (${e.message}) and no cache — data/court-directory.js left unchanged`);
    }
    directory = cache.directory;
    source = 'cache';
    console.log(`  ↺ ${e.message}; using cache from ${cache.fetchedAt || 'unknown'}`);
  }

  fs.writeFileSync(OUT_FILE, render(directory, new Date().toISOString()));
  console.log(`\n✅ Wrote ${Object.keys(directory).length} courts to data/court-directory.js (${source})`);
}

main().catch((e) => {
  console.error('\n❌ Failed:', e.message);
  process.exit(1);
});
