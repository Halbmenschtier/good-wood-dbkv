#!/usr/bin/env node
/* Ligadaten vom DBKV-Infosystem holen und (optional) in Firestore ablegen.
 *
 *   node tools/dbkv/sync.js                 aktuelle Saison, alle Ligen → tools/dbkv/out/*.json
 *   node tools/dbkv/sync.js --upload        … und nach Firestore (Sammlung „dbkv“) hochladen
 *   node tools/dbkv/sync.js --von 2012      zusätzlich alle früheren Saisons (für „BL-Spiele gesamt“)
 *   node tools/dbkv/sync.js --upload --live "Eberswalde" [--minuten 300 --takt 60]
 *        Spieltag-Modus: nur die Ligen dieser Mannschaft, nur der neueste Spieltag, in einer Schleife jede Minute
 *   node tools/dbkv/sync.js --upload --plan --vorlauf 6 --anfragen 270
 *        Redaktionsplan-Mitteilungen senden und 270 Sekunden lang Abruf-Anfragen aus der App (Knopf) abarbeiten
 *
 * Hochladen braucht einen Firebase-Dienstkonto-Schlüssel: Umgebungsvariable FIREBASE_SERVICE_ACCOUNT (JSON-Inhalt)
 * oder GOOGLE_APPLICATION_CREDENTIALS (Pfad zur JSON-Datei). Ohne Pakete – läuft mit Node ≥ 18. */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dbkv = require('./dbkv');

const args = process.argv.slice(2);
const flag = n => args.includes('--' + n);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const OUT = path.resolve(opt('out', path.join(__dirname, 'out')));
const PROJECT = opt('project', 'good-wood-9e207');
const DATABASE = opt('database', 'default');
const log = (...a) => console.log(...a);

fs.mkdirSync(OUT, { recursive: true });
dbkv.configure({ cacheDir: path.join(OUT, 'cache'), delay: Number(opt('pause', 400)) });

const write = (name, obj) => fs.writeFileSync(path.join(OUT, name), JSON.stringify(obj));
const read = name => { try { return JSON.parse(fs.readFileSync(path.join(OUT, name), 'utf8')); } catch { return null; } };

/* ---------- Karriere: Summen pro Spieler über abgeschlossene Saisons ---------- */
const seasonFiles = () => fs.readdirSync(OUT).filter(f => /^\d{4}-\d+\.json$/.test(f)).map(read).filter(Boolean);
/** Alle Saisons bis upto aus den lokalen Dateien aufsummieren. */
function career(upto) {
  const players = {};
  for (const s of seasonFiles()) if (s.jahr <= upto) addSeason(players, s);
  return { upto, players };
}
/** Saisonwechsel: nur die neu abgeschlossenen Saisons (nach c.upto) zur vorhandenen Karriere dazurechnen. */
function extendCareer(c, upto) {
  const players = JSON.parse(JSON.stringify(c.players));
  for (const s of seasonFiles()) if (s.jahr > c.upto && s.jahr <= upto) addSeason(players, s);
  return { upto, players };
}
/** Spielklasse einer Liga: 2 = 2. Bundesliga, sonst 1 (1. BL Herren inkl. Meister-/Platzierungsrunden, BL Damen). */
const tierOf = s => (/(^|\s)2\.\s*(BL|Bundesliga)/i.test(s.name || s.kurz || '') ? 2 : 1);   // name ist zuverlässiger (kurz ist 2020–2022 teils falsch)
function addSeason(players, s) {
    const tier = tierOf(s);
    for (const g of s.games || []) {
      if (!g.players) continue;
      for (const [side, list] of [['h', g.players.home], ['a', g.players.away]]) {
        const club = side === 'h' ? g.home : g.away;
        const rec = k => players[k] || (players[k] = { g: 0, ng: 0, holz: 0, mwp: 0, hg: 0, hng: 0, hholz: 0, hmwp: 0, ag: 0, ang: 0, aholz: 0, amwp: 0, ein: 0, aus: 0, seasons: {} });
        for (const p of list) {
          // Ausgewechselt (out): Spiel zählt, das Holz gehört aber zwei Keglern → nicht in den Schnitt.
          // Eingewechselt (sub): zählt ebenfalls als Spiel, ohne eigenes Holz.
          const c = rec(p.name);
          c.g++; c[side + 'g']++;
          const t = c['t' + tier] || (c['t' + tier] = { g: 0, ng: 0, holz: 0 }); t.g++;
          if (p.out) c.aus++;
          else { c.ng++; c.holz += p.holz || 0; c.mwp += p.mwp || 0; c[side + 'ng']++; c[side + 'holz'] += p.holz || 0; c[side + 'mwp'] += p.mwp || 0; t.ng = (t.ng || 0) + 1; t.holz += p.holz || 0; }
          if (p.sub) {
            const s2 = rec(p.sub); s2.g++; s2[side + 'g']++; s2.ein++; s2.seasons[s.jahr] = club;
            const t2 = s2['t' + tier] || (s2['t' + tier] = { g: 0, ng: 0, holz: 0 }); t2.g++;
          }
          c.seasons[s.jahr] = club;
        }
      }
    }
}

/* ---------- Direkter Vergleich: alle Spiele einer Mannschaft seit 2011/12 ----------
 * Je Mannschaft der laufenden Saison ein Dokument „h2h-<H|D>-<name>“ mit allen ihren Spielen (inkl. Einzelergebnissen),
 * damit die App „Wie hat der Gegner bisher gegen uns gespielt?“ zeigen kann. */
const normName = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9ß ]/g, ' ').replace(/\s+/g, ' ').trim();
const h2hId = (g, name) => `h2h-${g}-${normName(name).replace(/ß/g, 'ss').replace(/ /g, '-').slice(0, 60)}`;
const genderOf = name => (/damen|frauen/i.test(name || '') ? 'D' : 'H');
function buildH2H(index) {
  const byTeam = new Map();
  for (const s of seasonFiles()) {
    const g = genderOf(s.name || s.kurz);
    for (const x of s.games || []) {
      if (!x.res && !x.players) continue;
      const row = { j: s.jahr, d: x.date || '', st: x.spieltag || null, h: x.home, a: x.away, l: s.kurz || s.name || '',
        r: x.res ? [x.res.holz, x.res.p, x.res.ewp] : null,
        p: x.players ? [x.players.home.map(p => [p.name, p.holz || 0, p.mwp ?? null]), x.players.away.map(p => [p.name, p.holz || 0, p.mwp ?? null])] : null };
      for (const t of [x.home, x.away]) { const k = h2hId(g, t); if (!byTeam.has(k)) byTeam.set(k, []); byTeam.get(k).push(row); }
    }
  }
  const wanted = new Set();
  for (const l of index.ligen) for (const t of l.teams || []) wanted.add(h2hId(genderOf(l.name || l.kurz), t.name || t));
  const out = {};
  for (const k of wanted) if (byTeam.has(k)) out[k] = byTeam.get(k).sort((a, b) => (a.d || '').localeCompare(b.d || ''));
  return out;
}

/* ---------- Kalender-Abos (.ics) je Mannschaft ----------
 * tools/dbkv/out/ics/<H|D>-<mannschaft>.ics – liegt im öffentlichen Repo und kann per Link abonniert werden.
 * Anwurfzeiten: Standard Sa 13:00, So 10:00 (der DBKV-Spielplan nennt keine Uhrzeiten). */
const icsSlug = (g, name) => `${g}-${normName(name).replace(/ß/g, 'ss').replace(/ /g, '-').slice(0, 60)}`;
const icsEsc = v => String(v || '').replace(/\\/g, '\\\\').replace(/[,;]/g, m => '\\' + m).replace(/\n/g, '\\n');
const VTZ = ['BEGIN:VTIMEZONE', 'TZID:Europe/Berlin', 'BEGIN:DAYLIGHT', 'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0200', 'TZNAME:CEST', 'DTSTART:19700329T020000', 'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU', 'END:DAYLIGHT',
  'BEGIN:STANDARD', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', 'TZNAME:CET', 'DTSTART:19701025T030000', 'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU', 'END:STANDARD', 'END:VTIMEZONE'];
function writeIcs(index) {
  const dir = path.join(OUT, 'ics');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  let n = 0;
  for (const l of index.ligen) {
    const data = read(`${index.current}-${l.liga}.json`); if (!data) continue;
    const g = genderOf(data.name || data.kurz);
    for (const t of data.teams || []) {
      const team = t.name || t;
      const ev = [];
      for (const x of (data.games || []).filter(x => x.date && (x.home === team || x.away === team))) {
        const wd = new Date(x.date + 'T12:00Z').getUTCDay(), hm = wd === 0 ? '1000' : '1300';
        const res = x.res?.holz && (x.res.holz[0] || x.res.holz[1]) ? ` ${x.res.p ? x.res.p.join(':') : ''} (${x.res.holz.join(':')})` : '';
        ev.push('BEGIN:VEVENT', `UID:${data.jahr}-${data.liga}-${x.no}@good-wood`, `DTSTAMP:${stamp}`,
          `DTSTART;TZID=Europe/Berlin:${x.date.replace(/-/g, '')}T${hm}00`, 'DURATION:PT4H',
          `SUMMARY:${icsEsc(`🎳 ${x.home} – ${x.away}${res}`)}`,
          `DESCRIPTION:${icsEsc(`${data.name || data.kurz}${x.spieltag ? `, ${x.spieltag}. Spieltag` : ''}\nAnwurfzeit: Standard (Sa 13 Uhr, So 10 Uhr) – bitte beim Verein prüfen.\nErstellt mit Good Wood`)}`,
          'END:VEVENT');
      }
      const cal = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Good Wood//DBKV-Spielplan//DE', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
        `X-WR-CALNAME:${icsEsc(`${team} – Spielplan`)}`, 'X-WR-TIMEZONE:Europe/Berlin', 'REFRESH-INTERVAL;VALUE=DURATION:PT12H', ...VTZ, ...ev, 'END:VCALENDAR'];
      fs.writeFileSync(path.join(dir, icsSlug(g, team) + '.ics'), cal.join('\r\n') + '\r\n');
      n++;
    }
  }
  log(`Kalender: ${n} Mannschaften`);
}

/* ---------- Firestore (REST, Dienstkonto) ---------- */
let token = null, tokenUntil = 0;
function serviceAccount() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) return JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) return JSON.parse(fs.readFileSync(process.env.GOOGLE_APPLICATION_CREDENTIALS, 'utf8'));
  throw new Error('Kein Dienstkonto: FIREBASE_SERVICE_ACCOUNT oder GOOGLE_APPLICATION_CREDENTIALS setzen.');
}
/* Google-Zugang gilt 60 Minuten. Der Spieltag-Modus läuft bis zu 6 Stunden → nach 50 Minuten neu anmelden
 * (vorher lief er nach einer Stunde nur noch in „401 ACCESS_TOKEN_EXPIRED“, Ergebnisse kamen nicht mehr an). */
async function auth() {
  if (token && Date.now() < tokenUntil) return token;
  const sa = serviceAccount();
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(unsigned), sa.private_key).toString('base64url');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }),
  });
  if (!res.ok) throw new Error('Anmeldung bei Google fehlgeschlagen: ' + await res.text());
  const j = await res.json();
  token = j.access_token;
  tokenUntil = Date.now() + Math.min(50 * 60e3, ((j.expires_in || 3600) - 300) * 1000);
  return token;
}
const docUrl = id => `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/${DATABASE}/documents/dbkv/${encodeURIComponent(id)}`;
async function download(id) {
  try {
    const r = await fetch(docUrl(id), { headers: { Authorization: 'Bearer ' + await auth() } });
    if (!r.ok) return null;
    const j = (await r.json()).fields?.json?.stringValue;
    return j ? JSON.parse(j) : null;
  } catch (e) { console.error('  ! ' + e.message); return null; }
}
/** Dokument dbkv/{id} = { json, hash, updatedAt } – nur schreiben, wenn sich der Inhalt geändert hat. */
async function upload(id, obj) {
  const { updatedAt, ...stable } = obj;
  const json = JSON.stringify(obj);
  if (json.length > 1_000_000) throw new Error(`${id} ist zu groß für ein Firestore-Dokument (${json.length} Zeichen)`);
  const hash = crypto.createHash('sha1').update(JSON.stringify(stable)).digest('hex');
  // bis zu 3 Versuche: abgelaufener Zugang (401) → neu anmelden; Netz-/Serverfehler → kurz warten
  for (let i = 0; ; i++) {
    try {
      const h = { Authorization: 'Bearer ' + await auth() };
      const cur = await fetch(docUrl(id) + '?mask.fieldPaths=hash', { headers: h, signal: AbortSignal.timeout(30000) });
      if (cur.status === 401) { token = null; throw new Error('Zugang abgelaufen'); }
      if (cur.ok && (await cur.json()).fields?.hash?.stringValue === hash) { log(`  = ${id} unverändert`); return; }
      const res = await fetch(docUrl(id), {
        method: 'PATCH', headers: { ...h, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(60000),
        body: JSON.stringify({ fields: { json: { stringValue: json }, hash: { stringValue: hash }, updatedAt: { timestampValue: new Date().toISOString() } } }),
      });
      if (res.status === 401) token = null;
      if (!res.ok) throw new Error(`Hochladen ${id} fehlgeschlagen: ${(await res.text()).slice(0, 300)}`);
      log(`  ↑ ${id} hochgeladen (${Math.round(json.length / 1024)} KB)`);
      return;
    } catch (e) {
      if (i >= 2) throw e;
      await new Promise(r => setTimeout(r, 3000 * (i + 1)));
    }
  }
}

/* ---------- Push: „Ergebnis ist da“ an alle Geräte, die eine der beiden Mannschaften verfolgen ----------
 * Geräte melden sich in der App an (Sammlung pushTokens: { token, teams: ["H:spielgemeinschaft eberswalde", …], uid }).
 * Gemeldete Spiele stehen in dbkv/push-sent, damit jedes Ergebnis nur einmal kommt (auch über mehrere Abläufe hinweg). */
const fsBase = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/${DATABASE}/documents`;
const pushKey = (g, team) => `${g}:${normName(team)}`;
let sent = null;
async function sentSet() {
  if (sent) return sent;
  sent = new Set((await download('push-sent'))?.keys || []);
  return sent;
}
/** Spiele, die in data ein Ergebnis haben, in prev aber noch nicht. */
function newResults(prev, data) {
  const before = new Map((prev?.games || []).map(g => [g.no, g]));
  return (data.games || []).filter(g => g.res?.holz && (g.res.holz[0] || g.res.holz[1]) && !before.get(g.no)?.res?.holz);
}
async function subscribers(keys) {
  const r = await fetch(`${fsBase}:runQuery`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + await auth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId: 'pushTokens' }],
      where: { fieldFilter: { field: { fieldPath: 'teams' }, op: 'ARRAY_CONTAINS_ANY', value: { arrayValue: { values: keys.map(k => ({ stringValue: k })) } } } } } }),
  });
  if (!r.ok) throw new Error('Push-Empfänger lesen: ' + await r.text());
  return parseSubs(await r.json());
}
const parseSubs = rows => rows.filter(x => x.document).map(x => {
  const F = x.document.fields;
  return { name: x.document.name, token: F.token?.stringValue, clubId: F.clubId?.stringValue || '',
    teams: (F.teams?.arrayValue?.values || []).map(v => v.stringValue), kinds: F.kinds ? (F.kinds.arrayValue?.values || []).map(v => v.stringValue) : null,
    plan: (F.plan?.arrayValue?.values || []).map(v => Object.fromEntries(Object.entries(v.mapValue?.fields || {}).map(([k, x]) => [k, x.stringValue ?? Number(x.integerValue ?? x.doubleValue ?? 0)]))) };
});
/** Seit App 1.45 sind alle Mitteilungsarten für alle an (nicht abwählbar) – alte Auswahlen auf Geräten zählen nicht mehr. */
const wants = () => true;
async function allSubscribers() {
  const r = await fetch(`${fsBase}:runQuery`, { method: 'POST', headers: { Authorization: 'Bearer ' + await auth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId: 'pushTokens' }] } }) });
  if (!r.ok) throw new Error('Push-Empfänger lesen: ' + await r.text());
  return parseSubs(await r.json());
}
/** Gemeldete Schlüssel speichern – vorher mit dem aktuellen Stand zusammenführen (Spieltag- und Plan-Lauf schreiben parallel). */
const saveSent = async () => {
  const cur = (await download('push-sent'))?.keys || [];
  return upload('push-sent', { keys: [...new Set([...cur, ...sent])].slice(-3000) });
};
const berlin = (d = new Date()) => ({ date: d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' }), hour: Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', hourCycle: 'h23' }).format(d)) });
const SITE = 'https://good-wood-9e207.web.app';

/** Hat der Verein zu diesem Spiel schon einen Post dieser Art erstellt? (Sammlung clubs/{id}/posts der App) */
const postedCache = new Map();
async function clubPosted(clubId, matchId, type) {
  if (!clubId) return false;
  const k = `${clubId}|${matchId}`;
  if (!postedCache.has(k)) postedCache.set(k, (async () => {
    const r = await fetch(`${fsBase}/clubs/${clubId}:runQuery`, { method: 'POST', headers: { Authorization: 'Bearer ' + await auth(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ structuredQuery: { from: [{ collectionId: 'posts' }], where: { fieldFilter: { field: { fieldPath: 'matchId' }, op: 'EQUAL', value: { stringValue: matchId } } } } }) });
    if (!r.ok) return [];
    return (await r.json()).filter(x => x.document).map(x => x.document.fields.type?.stringValue);
  })());
  return (await postedCache.get(k)).includes(type);
}

/** Redaktionsplan: fällige Punkte (bis 40 Min. alt) an das jeweilige Gerät – außer der Verein hat den Post schon erstellt.
 *  vorlauf (Minuten): Punkte, die in dieser Zeit fällig werden, wartet der Lauf ab und schickt sie auf die Minute genau.
 *  Angestoßen wird der Lauf alle 5 Minuten von außen (cron-job.org → workflow_dispatch), siehe push-plan.yml. */
async function sendPlan(vorlauf = 0) {
  try {
    const start = Date.now(), done = await sentSet(), jobs = [];
    for (const sub of await allSubscribers()) {
      if (!sub.token || !wants(sub, 'posten')) continue;
      const dev = sub.name.split('/').pop().slice(0, 12);
      for (const p of sub.plan || []) {
        if (!p.at || p.at > start + vorlauf * 60e3 || p.at < start - 40 * 60e3) continue;
        const key = `p-${dev}-${p.key}`;
        if (!done.has(key)) jobs.push({ sub, p, key });
      }
    }
    jobs.sort((a, b) => a.p.at - b.p.at);
    let n = 0;
    for (const { sub, p, key } of jobs) {
      const wait = p.at - Date.now();
      if (wait > 0) { await saveSent(); await new Promise(r => setTimeout(r, wait)); }
      if (done.has(key)) continue;
      done.add(key);
      if (p.matchId && await clubPosted(sub.clubId, p.matchId, p.type)) continue;
      if (await sendPush(sub, { title: p.title, body: p.body || 'Jetzt posten', url: p.url || '#/plan', tag: `plan-${p.key}` })) n++;
    }
    await saveSent();
    log(`Redaktionsplan: ${n} Mitteilung(en) gesendet`);
  } catch (e) { console.error('  ! Redaktionsplan: ' + e.message); }
}

/** Neue App-Version → einmal an alle Geräte (nur tagsüber; beim allerersten Lauf nur merken). */
async function notifyAppUpdate() {
  if (!flag('upload')) return;
  try {
    const h = berlin().hour;
    if (h < 8 || h > 21) return;
    const log0 = await (await fetch(`${SITE}/changelog.json`, { cache: 'no-store' })).json();
    const e = log0[0]; if (!e?.v) return;
    const state = await download('push-app');
    if (state?.v === e.v) return;
    await upload('push-app', { v: e.v });
    let n = 0;
    for (const sub of await allSubscribers()) if (sub.token && wants(sub, 'update') && await sendPush(sub, { title: `✨ Good Wood ${e.v}: ${e.title}`, body: e.items[0] || 'Jetzt öffnen und ansehen, was neu ist.', url: '#/neu', tag: `update-${e.v}` })) n++;
    log(`  🔔 Update-Mitteilung ${e.v} an ${n} Gerät(e)`);
  } catch (err) { console.error('  ! Update-Mitteilung: ' + err.message); }
}
async function sendPush(sub, msg) {
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${PROJECT}/messages:send`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + await auth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { token: sub.token, data: msg, webpush: { headers: { Urgency: 'high', TTL: '86400' } } } }),
  });
  if (r.ok) return true;
  const t = await r.text();
  if (r.status === 404 || /UNREGISTERED|INVALID_ARGUMENT/.test(t)) {   // Gerät abgemeldet → Eintrag löschen
    await fetch(`https://firestore.googleapis.com/v1/${sub.name}`, { method: 'DELETE', headers: { Authorization: 'Bearer ' + await auth() } }).catch(() => {});
    log('  – abgemeldetes Gerät entfernt');
  } else console.error('  ! Push fehlgeschlagen: ' + t.slice(0, 200));
  return false;
}
/** Zwischenstand melden, sobald je Seite 2 bzw. 4 Kegler fertig sind (Endstand meldet notifyResults). */
async function notifyLive(data) {
  try {
    const done = await sentSet();
    const g0 = genderOf(data.name || data.kurz);
    let n = 0;
    for (const x of data.games || []) {
      if (!x.live || x.res?.holz) continue;
      const k = Math.min(x.live.home.length, x.live.away.length);
      if (k >= x.live.n) continue;   // alle fertig → gleich kommt „Ergebnis ist da“
      const block = [4, 2].find(b => k >= b && b < x.live.n);
      if (!block) continue;
      const key = `zw-${data.jahr}-${data.liga}-${x.no}-${block}`;
      if (done.has(key)) continue;
      done.add(key); if (block === 4) done.add(`zw-${data.jahr}-${data.liga}-${x.no}-2`);
      const sum = ps => ps.slice(0, k).reduce((a, p) => a + (p.holz || 0), 0);
      const hs = sum(x.live.home), as = sum(x.live.away);
      for (const sub of await subscribers([pushKey(g0, x.home), pushKey(g0, x.away)])) {
        if (!sub.token || !wants(sub, 'zwischen')) continue;
        const weHome = sub.teams.includes(pushKey(g0, x.home));
        const [we, they] = weHome ? [hs, as] : [as, hs], d = we - they;
        if (await sendPush(sub, {
          title: `🎳 Zwischenstand: ${x.home} – ${x.away}`,
          body: `Nach ${k} von ${x.live.n} Keglern: ${we.toLocaleString('de-DE')} : ${they.toLocaleString('de-DE')} Holz (${d >= 0 ? '+' : ''}${d}) · jetzt posten`,
          url: `#/create?type=zwischenstand&match=dbkv-${data.jahr}-${data.liga}-${x.no}`, tag: `zw-${data.jahr}-${data.liga}-${x.no}`,
        })) n++;
      }
    }
    if (n) { await saveSent(); log(`  🔔 ${n} Zwischenstand-Mitteilung(en)`); }
  } catch (e) { console.error('  ! Zwischenstand: ' + e.message); }
}

/** Neue Ergebnisse einer Liga melden. Fehler hier dürfen den Abruf nie stoppen. */
async function notifyResults(prev, data) {
  if (!flag('upload') || !prev) return;          // ohne vorherigen Stand wäre alles „neu“
  try {
    const games = newResults(prev, data);
    if (!games.length) return;
    const done = await sentSet();
    const g = genderOf(data.name || data.kurz);
    let n = 0;
    for (const x of games) {
      const key = `${data.jahr}-${data.liga}-${x.no}`;
      if (done.has(key)) continue;
      done.add(key);
      const subs = await subscribers([pushKey(g, x.home), pushKey(g, x.away)]);
      const pts = x.res.p && (x.res.p[0] || x.res.p[1]) ? `${x.res.p[0]}:${x.res.p[1]}` : `${x.res.holz[0]}:${x.res.holz[1]}`;
      for (const sub of subs) {
        if (!sub.token || !wants(sub, 'ergebnis')) continue;
        const ours = sub.teams.includes(pushKey(g, x.home)) ? x.home : x.away;
        const won = ours === x.home ? x.res.holz[0] > x.res.holz[1] : x.res.holz[1] > x.res.holz[0];
        const p = x.res.p || [0, 0], i = ours === x.home ? 0 : 1;
        const sieg = p[i] || p[1 - i] ? (p[i] > p[1 - i] ? 'Sieg' : p[i] < p[1 - i] ? 'Niederlage' : 'Unentschieden') : (won ? 'Sieg' : 'Niederlage');
        if (await sendPush(sub, {
          title: `🎳 ${sieg}: ${x.home} – ${x.away} ${pts}`,
          body: `${x.res.holz[0].toLocaleString('de-DE')} : ${x.res.holz[1].toLocaleString('de-DE')} Holz · jetzt Ergebnis-Post erstellen`,
          url: `#/create?type=ergebnis&match=dbkv-${data.jahr}-${data.liga}-${x.no}`, tag: `erg-${key}`,
        })) n++;
      }
    }
    await saveSent();
    if (n) log(`  🔔 ${n} Mitteilung(en) zu neuen Ergebnissen gesendet`);
  } catch (e) { console.error('  ! Push: ' + e.message); }
}

/* ---------- Spieltag-Modus: nur die eigenen Ligen, nur der neueste Spieltag (wenige Anfragen je Durchlauf) ---------- */
async function liveRound(team, { fromCloud = false } = {}) {
  const cur = await dbkv.overview();
  const idx = read('index.json');
  // „alle“: jede Liga, die heute spielt und deren heutige Spiele noch nicht komplett (mit Spielbericht) vorliegen.
  // Sonst: nur die Ligen der genannten Mannschaft.
  const all = !team || /^alle$/i.test(team), want = normName(team);
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const ligen = cur.ligen.filter(info => {
    const prev = read(`${cur.jahr}-${info.liga}.json`) || idx?.ligen?.find(l => String(l.liga) === String(info.liga));
    if (!all) return (prev?.teams || []).some(t => normName(t.name || t).includes(want));
    const todays = (prev?.games || []).filter(g => g.date === today);
    return todays.length && todays.some(g => !g.players);
  });
  if (!ligen.length) { log(all ? 'Live: heute keine offenen Spiele' : `Live: keine Liga mit „${team}“ gefunden`); return 0; }
  log(`Live: ${ligen.map(l => l.name).join(', ')}`);
  for (const info of ligen) {
    const file = `${cur.jahr}-${info.liga}.json`;
    // Reserve-Lauf (Plan-Ablauf): lokale Dateien sind dort bis zu 12 Std. alt → neuesten Stand aus Firestore nehmen
    const prev = (fromCloud && flag('upload') && await download(`${cur.jahr}-${info.liga}`)) || read(file);
    try {
      const data = await refreshLiga(cur, info, prev, today);
      write(file, data);
      if (flag('upload')) { await upload(`${cur.jahr}-${info.liga}`, data); await notifyResults(prev, data); await notifyLive(data); }
    } catch (e) { console.error(`  ! ${info.name}: ${e.message}`); }
  }
  return ligen.length;
}

/* ---------- Lebenszeichen des Spieltag-Modus (dbkvStatus/live) ----------
 * Der Spieltag-Ablauf meldet nach jeder Runde „ich laufe“. Fehlt das länger als 3 Minuten (cron-job.org hat nicht angestoßen,
 * Lauf abgebrochen …), übernimmt der Plan-Ablauf (alle 5 Min.) die Live-Runden selbst. */
const statusUrl = `${fsBase}/dbkvStatus/live`;
async function heartbeat() {
  try {
    await fetch(statusUrl, { method: 'PATCH', headers: { Authorization: 'Bearer ' + await auth(), 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000),
      body: JSON.stringify({ fields: { at: { timestampValue: new Date().toISOString() } } }) });
  } catch { /* egal */ }
}
async function liveAlive() {
  try {
    const r = await fetch(statusUrl, { headers: { Authorization: 'Bearer ' + await auth() }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) return false;
    return Date.now() - Date.parse((await r.json()).fields?.at?.timestampValue || 0) < 3 * 60e3;
  } catch { return false; }
}
/** Gibt es heute (laut lokalem Spielplan) Spiele ohne Spielbericht? – ohne Anfrage beim DBKV. */
function openGamesToday() {
  const idx = read('index.json'), today = berlin().date;
  return (idx?.ligen || []).some(l => (read(`${idx.current}-${l.liga}.json`)?.games || []).some(g => g.date === today && !g.players));
}
/** Reserve im Plan-Ablauf: jede Minute eine Live-Runde, solange der Spieltag-Ablauf kein Lebenszeichen gibt. */
async function liveReserve(seconds) {
  const { hour } = berlin();
  if (hour < 9 || hour >= 23 || !openGamesToday()) return;
  const end = Date.now() + seconds * 1000;
  let n = 0;
  while (Date.now() < end - 20e3) {
    const t0 = Date.now();
    if (!(await liveAlive())) {
      if (!n) log('Spieltag-Ablauf ohne Lebenszeichen → Plan-Ablauf übernimmt die Live-Runden');
      try { await liveRound('alle', { fromCloud: true }); n++; } catch (e) { console.error('  ! Reserve: ' + e.message); }
    }
    const wait = 60e3 - (Date.now() - t0);
    if (Date.now() + wait >= end) break;
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
  }
  if (n) log(`Reserve: ${n} Live-Runde(n)`);
}

/** Eine Liga schnell nachziehen: Ergebnisse der letzten Spieltage, Spielberichte, Liveticker (wenige Anfragen). */
async function refreshLiga(cur, info, prev, today) {
      let data;
      if (!prev) data = await dbkv.ligaSaison(cur.jahr, info, { log: () => {} });
      else {
        data = JSON.parse(JSON.stringify(prev));
        const byNo = new Map(data.games.map(g => [g.no, g]));
        const lastSt = Math.max(0, ...info.ergebnisSeiten);
        for (const st of info.ergebnisSeiten.filter(s => s >= lastSt - 1)) {      // neuester (und vorheriger) Spieltag
          const { results, table } = await dbkv.ergebnisse(cur.jahr, info.liga, st, false);
          for (const r of results) { const g = byNo.get(r.no); if (g && (r.holz || (r.p && (r.p[0] || r.p[1])))) g.res = { ...(g.res || {}), holz: r.holz, ewp: r.ewp, p: r.p }; }
          if (table.length && st >= (data.tableSpieltag || 0)) {
            const longOf = new Map((data.teams || []).map(t => [t.short, t.name]));
            data.table = table.map(r => ({ ...r, team: longOf.get(r.team) || r.team, short: r.team })); data.tableSpieltag = st;
          }
        }
        const days = [...new Set(info.berichte.map(b => b.spieltag))].sort((a, b) => a - b).slice(-2);
        for (const st of days) {
          let reps = []; try { reps = await dbkv.spielberichte(cur.jahr, info.liga, st, false); } catch { continue; }
          for (const r of reps) {
            const g = byNo.get(r.no); if (!g || (!r.players[0].length && !r.players[1].length)) continue;
            g.players = { home: r.players[0], away: r.players[1] };
            g.res = g.res || {};
            if (!g.res.holz && r.holz[0] !== null) g.res.holz = r.holz;
            if (!g.res.ewp && r.ewp[0] !== null) g.res.ewp = r.ewp;
            if (!g.res.p && r.p[0] !== null) g.res.p = r.p;
          }
        }
        // Liveticker: Zwischenstände der heutigen Spiele (Kegler erscheinen, sobald sie fertig sind)
        const todays = data.games.filter(g => g.date === today && !g.res?.holz);
        const sts = [...new Set(todays.map(g => g.spieltag).filter(Boolean))];
        for (const st of sts) {
          let lv = []; try { lv = await dbkv.live(cur.jahr, info.liga, st); } catch { continue; }
          for (const x of lv) {
            const g = byNo.get(x.no); if (!g || g.res?.holz) continue;
            const done = x.players.map(ps => ps.filter(p => p.holz));
            if (done[0].length || done[1].length) g.live = { home: done[0], away: done[1], n: Math.max(x.players[0].length, x.players[1].length, 6), at: new Date().toISOString() };
          }
        }
        for (const g of data.games) if (g.live && g.res?.holz) delete g.live;   // Endstand da → Live-Werte weg
        data.updatedAt = new Date().toISOString();
      }
      return data;
}

/* ---------- Abruf auf Knopfdruck: die App legt dbkvAnfragen/{liga} an, der Plan-Lauf (alle 5 Min.) arbeitet sie ab ----------
 * Während des Laufs wird alle 30 Sekunden nachgeschaut; erledigte Anfragen werden gelöscht (daran erkennt die App „fertig“). */
async function serveRequests(seconds) {
  const end = Date.now() + seconds * 1000;
  let cur = null, n = 0;
  do {
    const t0 = Date.now();
    try {
      const r = await fetch(`${fsBase}/dbkvAnfragen?pageSize=20`, { headers: { Authorization: 'Bearer ' + await auth() } });
      if (!r.ok) throw new Error('Anfragen lesen: ' + (await r.text()).slice(0, 200));
      for (const d of (await r.json()).documents || []) {
        const liga = d.fields?.liga?.stringValue || d.name.split('/').pop();
        const at = Date.parse(d.fields?.at?.timestampValue || 0);
        try {
          if (Date.now() - at < 20 * 60e3) {
            cur = cur && Date.now() - cur.t < 10 * 60e3 ? cur : { t: Date.now(), ov: await dbkv.overview() };
            const info = cur.ov.ligen.find(l => String(l.liga) === String(liga));
            if (info) {
              const id = `${cur.ov.jahr}-${info.liga}`, prev = (await download(id)) || read(id + '.json');
              const data = await refreshLiga(cur.ov, info, prev, berlin().date);
              write(id + '.json', data);
              await upload(id, data); await notifyResults(prev, data); await notifyLive(data);
              log(`Anfrage: ${info.name} abgerufen`); n++;
            } else log(`Anfrage: Liga ${liga} gibt es in der aktuellen Saison nicht`);
          }
        } catch (e) { console.error(`  ! Anfrage ${liga}: ${e.message}`); }
        await fetch(`https://firestore.googleapis.com/v1/${d.name}`, { method: 'DELETE', headers: { Authorization: 'Bearer ' + await auth() } }).catch(() => {});
      }
    } catch (e) { console.error('  ! ' + e.message); }
    const wait = 30e3 - (Date.now() - t0);
    if (Date.now() + wait >= end) break;
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
  } while (Date.now() < end);
  if (n) log(`Anfragen: ${n} Liga(en) auf Knopfdruck abgerufen`);
}

/* ---------- Ablauf ---------- */
if (flag('plan')) {
  Promise.all([sendPlan(Number(opt('vorlauf', 0))), opt('anfragen') && flag('upload') ? serveRequests(Number(opt('anfragen'))) : null,
    opt('anfragen') && flag('upload') ? liveReserve(Number(opt('anfragen'))) : null])
    .then(() => notifyAppUpdate()).catch(e => { console.error(e); process.exit(1); });
} else if (opt('live')) {
  (async () => {
    const team = opt('live'), minutes = Number(opt('minuten', 0)), takt = Math.max(30, Number(opt('takt', 60)));
    const end = Date.now() + minutes * 60000;
    let reminded = false;
    do {
      const t0 = Date.now();
      let open = -1;   // -1 = Runde fehlgeschlagen → weitermachen
      try { open = await liveRound(team); log(`${new Date().toLocaleTimeString('de-DE')} Live-Abgleich fertig`); } catch (e) { console.error(e.message); }
      if (flag('upload')) await heartbeat();
      if (!reminded) { reminded = true; await notifyAppUpdate(); }
      if (!minutes) break;
      if (open === 0) { log('Live: alle heutigen Spiele komplett (oder heute keine) – Spieltag-Modus beendet'); break; }
      const wait = takt * 1000 - (Date.now() - t0);
      if (wait > 0) await new Promise(r => setTimeout(r, wait));
    } while (Date.now() < end);
  })();
} else

(async () => {
  const cur = await dbkv.overview();
  const current = Number(opt('jahr', cur.jahr));
  const von = Number(opt('von', current));
  const seasons = cur.seasons.filter(j => j >= von && j <= current);
  if (!seasons.includes(current)) seasons.push(current);
  // Saisonwechsel: Ist die Karriere älter als die zuletzt abgeschlossene Saison, diese frisch holen (letzte
  // Spielberichte, kein Zwischenspeicher) und danach zur Karriere dazurechnen.
  const oldCareer = read('career.json') || (flag('upload') ? await download('career') : null);
  const fresh = new Set();
  if (oldCareer?.upto) for (let j = oldCareer.upto + 1; j < current; j++) if (cur.seasons.includes(j)) { fresh.add(j); if (!seasons.includes(j)) seasons.push(j); }
  seasons.sort((a, b) => a - b);
  log(`DBKV-Abgleich: Saison${seasons.length > 1 ? 's' : ''} ${seasons.join(', ')}`);

  const pendingPush = [];   // erst nach dem Hochladen melden (dann sind die Daten in der App schon da)
  const index = { current, season: `${current - 1}/${current}`, ligen: [], updatedAt: new Date().toISOString() };
  const changed = [];
  for (const jahr of seasons) {
    const ov = jahr === cur.jahr ? cur : await dbkv.overview(jahr);
    const done = jahr < current;                  // abgeschlossene Saison → Rohdaten zwischenspeichern
    for (const info of ov.ligen) {
      const file = `${jahr}-${info.liga}.json`;
      if (done && read(file) && !flag('neu') && !fresh.has(jahr)) { log(`${jahr} ${info.name}: vorhanden`); continue; }
      log(`${jahr} ${info.name} (liga=${info.liga})`);
      try {
        const prev = jahr === current ? read(file) : null;
        const data = await dbkv.ligaSaison(jahr, info, { cache: done && !fresh.has(jahr), log });
        if (jahr === current) { try { data.venues = await dbkv.adressen(jahr, info.liga); } catch (e) { console.error('  ! Spielorte: ' + e.message); } }   // Spielstätten (ohne Kontaktdaten)
        write(file, data);
        if (prev) pendingPush.push([prev, data]);
        changed.push(file);
        if (jahr === current) index.ligen.push({ liga: info.liga, name: data.name, kurz: data.kurz, teams: data.teams });
      } catch (e) { console.error(`  ! ${e.message}`); process.exitCode = 1; }
    }
  }
  write('index.json', index);
  try { writeIcs(index); } catch (e) { console.error('  ! Kalender: ' + e.message); }
  const fullRun = seasons.some(j => j < current && !fresh.has(j));      // --von: alle Saisons liegen lokal vor
  const noTiers = oldCareer && (!oldCareer.tiers || !oldCareer.subs);
  if (fullRun || !oldCareer || fresh.size || noTiers) {
    const c = fullRun || !oldCareer || noTiers ? career(current - 1) : extendCareer(oldCareer, current - 1);
    c.tiers = true; c.subs = true;
    if (Object.keys(c.players).length) { write('career.json', c); changed.push('career.json'); log(`Karriere: ${Object.keys(c.players).length} Spieler bis ${current - 1}`); }
  }

  if (flag('upload')) {
    log('Hochladen nach Firestore …');
    await upload('index', index);
    for (const l of index.ligen) await upload(`${current}-${l.liga}`, read(`${current}-${l.liga}.json`));
    for (const [prev, data] of pendingPush) await notifyResults(prev, data);
    await notifyAppUpdate();
    if (changed.includes('career.json')) await upload('career', read('career.json'));
    // Direkter Vergleich nur mit vollständigem Archiv (sonst würden die Dokumente mit weniger Daten überschrieben)
    const archive = seasonFiles().filter(x => x.jahr < current).length;
    const h2h = archive >= 20 ? buildH2H(index) : {};
    if (archive < 20) log('Direkter Vergleich übersprungen – frühere Saisons fehlen lokal (tools/dbkv/out).');
    log(`Direkter Vergleich: ${Object.keys(h2h).length} Mannschaften`);
    for (const [id, games] of Object.entries(h2h)) {
      try { await upload(id, { games }); } catch (e) { console.error('  ! ' + e.message); }
    }
  }
  log('Fertig.');
})().catch(e => { console.error(e); process.exit(1); });
