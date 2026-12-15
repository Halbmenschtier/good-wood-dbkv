/* DBKV-Infosystem (sportkegeln-dbkv.de) auslesen: Ligen, Spielplan, Ergebnisse, Tabelle, Spielberichte.
 * Alles öffentlich zugängliche Seiten. Kleine Pause zwischen Abrufen, um den Server zu schonen. */
'use strict';
const fs = require('fs');
const path = require('path');
const { pdfItems, lines } = require('./pdf');

const BASE = 'https://sportkegeln-dbkv.de/infosystem/';
const UA = 'GoodWood-Ligadaten/1.0 (+https://good-wood-9e207.web.app)';
const sleep = ms => new Promise(r => setTimeout(r, ms));

let cacheDir = null;      // für abgeschlossene Saisons: Rohdaten lokal zwischenspeichern
let delay = 400;
function configure(o) { if (o.cacheDir !== undefined) cacheDir = o.cacheDir; if (o.delay !== undefined) delay = o.delay; }

async function get(rel, { binary = false, cache = false } = {}) {
  const file = cache && cacheDir ? path.join(cacheDir, rel.replace(/[^a-z0-9]+/gi, '_') + (binary ? '.pdf' : '.html')) : null;
  if (file && fs.existsSync(file)) { const b = fs.readFileSync(file); return binary ? b : b.toString('utf8'); }
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      await sleep(delay);
      const res = await fetch(BASE + rel, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });   // hängende Verbindung nicht ewig abwarten
      if (!res.ok) throw new Error(`HTTP ${res.status} ${rel}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (file) { fs.mkdirSync(cacheDir, { recursive: true }); fs.writeFileSync(file, buf); }
      return binary ? buf : buf.toString('utf8');
    } catch (e) { last = e; await sleep(1500 * (i + 1)); }
  }
  throw last;
}

/* ---------- kleine HTML-Helfer ---------- */
const decode = s => s.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
  .replace(/&uuml;/g, 'ü').replace(/&ouml;/g, 'ö').replace(/&auml;/g, 'ä').replace(/&Uuml;/g, 'Ü').replace(/&Ouml;/g, 'Ö').replace(/&Auml;/g, 'Ä').replace(/&szlig;/g, 'ß')
  .replace(/\s+/g, ' ').trim();
const rowsOf = html => [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map(r => [...r[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map(c => c[1]));
const num = s => { const n = Number(String(s).replace(',', '.')); return Number.isFinite(n) ? n : null; };
const ymd = d => { const m = String(d).match(/(\d{1,2})\.(\d{1,2})\.(\d{4})/); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : ''; };

/* ---------- Übersichtsseiten: welche Ligen / Spieltage gibt es? ---------- */
function auswahl(html, linkRe) {
  const content = html.slice(html.indexOf('id="inhalt"'));
  const rows = rowsOf(content.slice(content.indexOf('class="auswahl"')));
  const head = rows[0] ? rows[0].slice(1).map(decode) : [];
  const ligen = new Map();   // liga-id → { name, entries: [{date, spieltag, ref}] }
  for (const r of rows.slice(1)) {
    const date = ymd(decode(r[0] || ''));
    r.slice(1).forEach((cell, i) => {
      for (const m of cell.matchAll(linkRe)) {
        const liga = Number(m.groups.liga);
        if (!ligen.has(liga)) ligen.set(liga, { liga, name: head[i] || `Liga ${liga}`, entries: [] });
        ligen.get(liga).entries.push({ date, spieltag: Number(m.groups.st), label: decode(m.groups.label || '') });
      }
    });
  }
  const seasons = [...html.matchAll(/<option value="(\d{4})"/g)].map(m => Number(m[1]));
  const sel = html.match(/<option value="(\d{4})" selected/);
  return { ligen: [...ligen.values()], seasons, selected: sel ? Number(sel[1]) : null };
}

async function overview(jahr) {
  const q = jahr ? `&jahr=${jahr}` : '';
  const eaa = auswahl(await get(`index.php?site=EaA${q}`),
    /site=Ea&(?:amp;)?jahr=\d+\s*&(?:amp;)?liga=(?<liga>\d+)\s*&(?:amp;)?spieltag=(?<st>\d+)">(?<label>[\s\S]*?)<\/a>/g);
  const sba = auswahl(await get(`index.php?site=SBA${q}`),
    /spielberichte\.php\?jahr=\d+&(?:amp;)?type=I&(?:amp;)?liga=(?<liga>\d+)&(?:amp;)?spieltag=(?<st>\d+)/g);
  const ligen = new Map();
  for (const l of [...eaa.ligen, ...sba.ligen]) if (!ligen.has(l.liga)) ligen.set(l.liga, { liga: l.liga, name: l.name });
  return {
    jahr: jahr || eaa.selected,
    seasons: eaa.seasons,
    ligen: [...ligen.values()].sort((a, b) => a.liga - b.liga).map(l => ({
      ...l,
      ergebnisSeiten: [...new Set((eaa.ligen.find(x => x.liga === l.liga)?.entries || []).map(e => e.spieltag))],
      berichte: (sba.ligen.find(x => x.liga === l.liga)?.entries || []).map(e => ({ spieltag: e.spieltag, date: e.date })),
    })),
  };
}

/* ---------- Spielplan (PDF) ---------- */
async function spielplan(jahr, liga, cache) {
  const items = pdfItems(await get(`scripts/pdf/bundesliga/spielplan.php?jahr=${jahr}&type=I&liga=${liga}`, { binary: true, cache }));
  const games = [];
  let st = 0, date = '', title = '', venue = '';
  for (const l of lines(items)) {
    const t = l.items.map(i => i.text).join(' ');
    if (!title && /^Spielplan /.test(t)) { title = t.replace(/^Spielplan /, ''); continue; }
    const h = t.match(/^(\d+)\. Spieltag:?\s*(\d{1,2}\.\d{1,2}\.\d{4})?/);
    if (h) { st = Number(h[1]); date = ymd(h[2] || ''); venue = ''; continue; }
    const colon = l.items.findIndex(i => i.text === ':');
    if (colon < 1) continue;
    // Spielnummer = letzte reine Zahl vor dem Doppelpunkt; davor ggf. Spielort / Bahnen (Turnierform, z. B. Damen)
    let ni = -1;
    for (let i = colon - 1; i >= 0; i--) if (/^\d+$/.test(l.items[i].text)) { ni = i; break; }
    if (ni < 0) continue;
    const pre = l.items.slice(0, ni).map(i => i.text).filter(x => x && !/^\d+\s*-\s*\d+$/.test(x)).join(' ').trim();
    if (pre) venue = pre;
    const home = l.items.slice(ni + 1, colon).map(i => i.text).join(' ').trim();
    const away = l.items.slice(colon + 1).map(i => i.text).join(' ').trim();
    if (home && away) games.push({ no: Number(l.items[ni].text), spieltag: st, date, home, away, ...(venue ? { venue } : {}) });
  }
  return { title, games };
}

/* ---------- Ergebnisse + Tabelle (HTML) ---------- */
async function ergebnisse(jahr, liga, spieltag, cache) {
  const html = await get(`index.php?site=Ea&jahr=${jahr}&liga=${liga}&spieltag=${spieltag}`, { cache });
  const content = html.slice(html.indexOf('id="inhalt"'));
  const results = [], table = [];
  let inTable = false;
  for (const part of content.split(/<h[1-3][^>]*>/).slice(1)) {
    const heading = decode(part.slice(0, part.search(/<\/h[1-3]>/)));
    inTable = /tabelle/i.test(heading);
    let head = null, lastPl = 0;
    for (const r of rowsOf(part)) {
      const c = r.map(decode);
      if (inTable && !head && c.some(x => /^Mannschaft$/i.test(x))) { head = c; continue; }
      if (inTable && head && c[1] && c.length >= 4) {
        // Spalten laut Kopfzeile: Pl. | Mannschaft | Sp. | [H | A] | [+/-] | EWP (x : y) | Pkt. (x : y)
        const hasHA = head.includes('H') && head.includes('A'), hasDiff = head.includes('+/-');
        const vals = c.slice(2).filter(x => x !== ':' && x !== '').map(num);
        let i = 0;
        const row = { pl: c[0] ? Number(c[0]) : lastPl, team: c[1], sp: vals[i++] };
        if (hasHA) { row.h = vals[i++]; row.a = vals[i++]; }
        if (hasDiff) row.diff = vals[i++];
        row.ewp = [vals[i++], vals[i++]];
        row.pkt = [vals[i++], vals[i++]];
        lastPl = row.pl;
        table.push(row);
        continue;
      }
      if (!inTable && c.length >= 13 && /^\d+$/.test(c[0])) {
        const pair = (a, b) => (c[a] === '' && c[b] === '' ? null : [num(c[a]), num(c[b])]);
        const holz = pair(4, 6);
        results.push({ no: Number(c[0]), home: c[1], away: c[3], holz: holz && (holz[0] || holz[1]) ? holz : null, ewp: pair(7, 9), p: pair(10, 12), spieltag: Number((heading.match(/^(\d+)/) || [])[1]) || null });
      }
    }
  }
  return { results, table };
}

/* ---------- Spielberichte (PDF): Einzelergebnisse ---------- */
async function spielberichte(jahr, liga, spieltag, cache) {
  const items = pdfItems(await get(`scripts/pdf/bundesliga/spielberichte.php?jahr=${jahr}&type=I&liga=${liga}&spieltag=${spieltag}`, { binary: true, cache }));
  const games = [];
  let g = null, cols = null, mid = 300, date = '';
  const side = it => (it.x < mid ? 0 : 1);
  const col = (it, s) => {
    if (!cols?.[s]) return null;
    let best = null, d = Infinity;
    for (const [k, x] of Object.entries(cols[s])) { const dd = Math.abs(it.x - x); if (dd < d) { d = dd; best = k; } }
    return best;
  };
  const finish = () => { if (g) games.push(g); g = null; cols = null; };
  for (const l of lines(items)) {
    const t = l.items.map(i => i.text).join(' ');
    const sd = t.match(/(\d+)\. Spieltag, (\d{1,2}\.\d{1,2}\.\d{4})/);
    if (sd) { date = ymd(sd[2]); continue; }
    const sp = l.items.find(i => /^Spiel \d+$/.test(i.text));
    if (sp) {
      finish();
      g = { no: Number(sp.text.slice(6)), date, teams: ['', ''], players: [[], []], holz: [null, null], ewp: [null, null], p: [null, null], _x: sp.x };
      mid = sp.x + 20;
      const rest = l.items.filter(i => i !== sp && i.text);
      rest.forEach(i => { g.teams[side(i)] = (g.teams[side(i)] + ' ' + i.text).trim(); });
      continue;
    }
    if (!g) continue;
    if (l.items.some(i => i.text === 'Nr.')) {           // Kopfzeile → Spaltenpositionen je Seite
      cols = [{}, {}];
      for (const i of l.items) {
        const key = { 'Nr.': 'nr', Name: 'name', AW: 'aw', Holz: 'holz', MWP: 'mwp', 'MP': 'mwp', 'Pkt.': 'mwp' }[i.text];
        if (key) cols[side(i)][key] = i.x;
      }
      continue;
    }
    if (!cols) {                                          // Mannschaftsnamen (Zeile knapp unter „Spiel N“)
      l.items.filter(i => i.text).forEach(i => { g.teams[side(i)] = (g.teams[side(i)] + ' ' + i.text).trim(); });
      continue;
    }
    for (const s of [0, 1]) {
      const its = l.items.filter(i => side(i) === s && i.text !== '');
      if (!its.length) continue;
      const by = {};
      for (const i of its) { const k = col(i, s); by[k] = by[k] ? by[k] + ' ' + i.text : i.text; }
      // Spaltennamen-Text „AW“ in der Nr.-Spalte = Auswechselzeile
      if (by.nr === 'AW' || (by.nr && by.nr.startsWith('AW'))) {
        const name = (by.name || '').trim();
        if (name) { const out = g.players[s].find(p => p.out) || null; g.players[s].subs = [...(g.players[s].subs || []), name]; if (out) out.sub = name; }
        continue;
      }
      if (by.nr && /^\d+$/.test(by.nr)) {
        g.players[s].push({ nr: Number(by.nr), name: (by.name || '').trim(), holz: num(by.holz), mwp: num(by.mwp), out: /X/.test(by.aw || '') || undefined });
        continue;
      }
      const vals = its.map(i => i.text);
      if (vals.length >= 2 && vals.some(v => /^\d{3,5}$/.test(v)) && g.holz[s] === null) {
        g.holz[s] = num(vals.find(v => /^\d{3,5}$/.test(v)));
        const e = vals.find(v => /^\d+\.\d$/.test(v));
        if (e) g.ewp[s] = num(e);
        continue;
      }
      if (vals.length === 1 && /^\d{1,2}$/.test(vals[0]) && g.holz[s] !== null && g.p[s] === null) g.p[s] = num(vals[0]);
    }
  }
  finish();
  for (const x of games) {
    delete x._x;
    // Spieler ohne Holz (nicht angetreten) entfernen, Hilfsfelder aufräumen
    x.players = x.players.map(ps => ps.filter(p => p.name && p.holz !== null).map(p => { const o = { name: p.name, holz: p.holz, mwp: p.mwp }; if (p.out) o.out = true; if (p.sub) o.sub = p.sub; return o; }));
  }
  return games;
}

/* ---------- Eine Liga-Saison komplett ---------- */
async function ligaSaison(jahr, info, { cache = false, log = () => {} } = {}) {
  const { liga } = info;
  const plan = await spielplan(jahr, liga, cache);
  const byNo = new Map(plan.games.map(g => [g.no, { ...g }]));
  const short = new Map();            // Langname → Kurzname (aus Ergebnis-/Tabellenseiten)
  let table = [], tableSpieltag = null;
  const seiten = info.ergebnisSeiten.length ? info.ergebnisSeiten : [];
  for (const st of seiten) {
    const { results, table: t } = await ergebnisse(jahr, liga, st, cache);
    for (const r of results) {
      const g = byNo.get(r.no);
      if (!g) continue;
      short.set(g.home, r.home); short.set(g.away, r.away);
      if (r.holz || (r.p && (r.p[0] || r.p[1]))) g.res = { holz: r.holz, ewp: r.ewp, p: r.p };
    }
    if (t.length && (tableSpieltag === null || st >= tableSpieltag)) { table = t; tableSpieltag = st; }
    log(`  Ergebnisse Spieltag ${st}: ${results.length} Spiele`);
  }
  const reportDays = [...new Set(info.berichte.map(b => b.spieltag))];
  for (const st of reportDays) {
    let reps = [];
    try { reps = await spielberichte(jahr, liga, st, cache); } catch (e) { log(`  ! Spielbericht ${st}: ${e.message}`); continue; }
    for (const r of reps) {
      const g = byNo.get(r.no);
      if (!g) continue;
      if (!r.players[0].length && !r.players[1].length) continue;
      g.players = { home: r.players[0], away: r.players[1] };
      g.res = g.res || {};
      if (!g.res.holz && r.holz[0] !== null) g.res.holz = r.holz;
      if (!g.res.ewp && r.ewp[0] !== null) g.res.ewp = r.ewp;
      if (!g.res.p && r.p[0] !== null) g.res.p = r.p;
    }
    log(`  Spielbericht Spieltag ${st}: ${reps.length} Spiele`);
  }
  const longOf = new Map([...short.entries()].map(([l, s]) => [s, l]));
  const teams = [...new Set(plan.games.flatMap(g => [g.home, g.away]))].sort().map(name => ({ name, short: short.get(name) || name }));
  return {
    jahr, liga, name: (plan.title || info.name).replace(/\s*(Saison\s*)?\d{4}\s*\/\s*\d{4}\s*$/, ''), kurz: info.name,
    season: `${jahr - 1}/${jahr}`,
    teams,
    games: [...byNo.values()].sort((a, b) => a.no - b.no),
    table: table.map(r => ({ ...r, team: longOf.get(r.team) || r.team, short: r.team })),
    tableSpieltag,
    updatedAt: new Date().toISOString(),
  };
}

/* ---------- Klubanschriften (PDF): Spielstätte, Anschrift und Bahnen je Mannschaft ----------
 * Kontaktdaten der Ansprechpartner (Mail, Telefon) werden bewusst NICHT übernommen. */
async function adressen(jahr, liga) {
  const items = pdfItems(await get(`scripts/pdf/bundesliga/adressen_klubs.php?jahr=${jahr}&type=I&liga=${liga}`, { binary: true }));
  const out = {};
  let cur = null, wantAddr = false;
  for (const l of lines(items)) {
    const left = l.items.find(i => i.x < 100);
    if (left && !/Klubanschriften/i.test(left.text)) { cur = left.text.trim(); wantAddr = false; continue; }
    if (!cur) continue;
    const lanes = l.items.find(i => i.x >= 100 && i.x < 160 && /^\d+\s*-\s*\d+$/.test(i.text.trim()));
    const mid = l.items.find(i => i.x >= 160 && i.x < 300);
    if (lanes && mid) { out[cur] = { venue: mid.text.trim(), lanes: lanes.text.replace(/\s+/g, ''), address: '' }; wantAddr = true; continue; }
    if (wantAddr && mid && out[cur]) { out[cur].address = mid.text.trim(); wantAddr = false; }
  }
  return out;
}

/* ---------- Liveticker (während des Spiels): Kegler erscheinen, sobald sie fertig sind ----------
 * scripts/templates/bundesliga/live.php?jahr=…&liga=…&spieltag=… → je Spiel (Nummer) beide Mannschaften mit Name/Holz/MWP. */
async function live(jahr, liga, spieltag) {
  const html = await get(`scripts/templates/bundesliga/live.php?jahr=${jahr}&liga=${liga}&spieltag=${spieltag}`);
  const games = [];
  const parts = html.split(/<h3>\s*Spiel Nummer\s*/i).slice(1);
  for (const part of parts) {
    const no = Number((part.match(/^(\d+)/) || [])[1]);
    if (!no) continue;
    const teams = [...part.matchAll(/<h5>([\s\S]*?)<\/h5>([\s\S]*?)<\/table>/g)].slice(0, 2);
    const sides = teams.map(([, name, tbl]) => {
      const players = [];
      for (const cells of rowsOf(tbl)) {
        if (cells.length < 2) continue;
        const raw = decode(cells[0]);
        if (!raw || /^Name$/i.test(raw) || raw.startsWith('*+')) continue;   // Kopfzeile / Einwechsel-Hinweis
        const holz = num(decode(cells[1]));
        const nm = raw.replace(/\*/g, '').trim();
        const [last, first] = nm.split(',').map(s => s.trim());
        players.push({ name: first ? `${first} ${last}` : nm, holz: holz && holz > 0 ? holz : null, mwp: num(decode(cells[2] || '')) });
      }
      return { team: decode(name), players };
    });
    if (sides.length === 2) games.push({ no, teams: sides.map(s => s.team), players: sides.map(s => s.players) });
  }
  return games;
}

module.exports = { configure, overview, spielplan, ergebnisse, spielberichte, ligaSaison, live, adressen };
