/* Minimaler PDF-Textleser für die DBKV-PDFs (TCPDF: "x y Td [(Text)] TJ", WinAnsi-Schrift).
 * Liefert alle Textstücke mit Seite und Position – ohne externe Pakete. */
'use strict';
const zlib = require('zlib');

function unescapePdf(s) {
  return s.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (m, c) => {
    if (/^[0-7]+$/.test(c)) return String.fromCharCode(parseInt(c, 8));
    return { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[c] ?? c;
  });
}

/** @returns {{page:number,x:number,y:number,text:string}[]} sortiert: Seite, oben→unten, links→rechts */
function pdfItems(buf) {
  const s = buf.toString('latin1');
  const items = [];
  const re = /(?<!end)stream\r?\n/g;
  let m, page = 0;
  while ((m = re.exec(s))) {
    const start = m.index + m[0].length;
    const end = s.indexOf('endstream', start);
    if (end < 0) break;
    let c;
    try { c = zlib.inflateSync(buf.subarray(start, end)).toString('latin1'); }
    catch { c = buf.subarray(start, end).toString('latin1'); }
    re.lastIndex = end;
    if (!/ Td /.test(c)) continue;
    page++;
    const tr = /([-\d.]+) ([-\d.]+) Td \[((?:\((?:\\.|[^\\)])*\)|[-\d.\s])*)\] TJ/g;
    let t;
    while ((t = tr.exec(c))) {
      const text = [...t[3].matchAll(/\(((?:\\.|[^\\)])*)\)/g)].map(x => unescapePdf(x[1])).join('');
      items.push({ page, x: Number(t[1]), y: Number(t[2]), text: text.trim() });
    }
  }
  return items.sort((a, b) => a.page - b.page || b.y - a.y || a.x - b.x);
}

/** Textstücke zu Zeilen gruppieren (gleiche Seite, y innerhalb tol). */
function lines(items, tol = 1.5) {
  const out = [];
  for (const it of items) {
    const l = out.at(-1);
    if (l && l.page === it.page && Math.abs(l.y - it.y) <= tol) l.items.push(it);
    else out.push({ page: it.page, y: it.y, items: [it] });
  }
  out.forEach(l => l.items.sort((a, b) => a.x - b.x));
  return out;
}

module.exports = { pdfItems, lines };
