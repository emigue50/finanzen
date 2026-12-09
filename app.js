/* Finanz-App – Version 1
   Datenhaltung: lokal (localStorage) + Google Sheets über Apps Script.
   Jede Buchung hat eine eindeutige ID; Änderungen werden in eine Warteschlange
   gelegt und beim nächsten Kontakt mit dem Server übertragen. */
'use strict';

const VERSION = '2.3.0';
const PERSONEN = ['Jutta & Emilio', 'Emilio', 'Jutta', 'Emilio an Jutta', 'Jutta an Emilio'];
const STANDARD_PERSON = 'Jutta & Emilio';
const STANDARD_KATEGORIE = 'Haushalt-Budget'; // wird vorausgewählt, wenn es im Budget vorkommt
const MONATE = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];
const MONATE_LANG = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];

/* ---------- Speicher ---------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem('fa_' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { localStorage.setItem('fa_' + k, JSON.stringify(v)); },
};
const S = {
  settings: store.get('settings', { url: '', token: '' }),
  bookings: store.get('bookings', []),           // [{id, datum, betrag, kategorie, person, notiz, geaendert, geloescht}]
  budget: store.get('budget2', {}),              // { "2026|Jutta": { kategorien: [..], werte: { Kat: [12 Zahlen] } }, "2026|Emilio": … }
  pending: store.get('pending', []),             // IDs von Buchungen, die noch nicht beim Server sind
  pendingBudget: store.get('pendingBudget2', []),// Budget-Schlüssel ("2026|Jutta"), die noch hochgeladen werden müssen
  lastSync: store.get('lastSync', null),
  lastError: null,
};
function save() {
  store.set('bookings', S.bookings); store.set('budget2', S.budget); store.set('pending', S.pending);
  store.set('pendingBudget2', S.pendingBudget); store.set('lastSync', S.lastSync); store.set('settings', S.settings);
}

/* ---------- Hilfsfunktionen ---------- */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const chf = (n) => (Math.round(n * 100) / 100).toLocaleString('de-CH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const parseBetrag = (s) => { const n = Number(String(s).replace(/['’\s]/g, '').replace(',', '.')); return isFinite(n) ? Math.round(n * 100) / 100 : NaN; };
const aktive = () => S.bookings.filter((b) => !b.geloescht);
const BUDGET_PERSONEN = ['Jutta', 'Emilio'];
/* Wie viel einer Buchung dem Budget von Jutta bzw. Emilio belastet wird. */
const ANTEILE = {
  'Jutta & Emilio': { Jutta: 0.5, Emilio: 0.5 },
  'Jutta': { Jutta: 1, Emilio: 0 },
  'Emilio': { Jutta: 0, Emilio: 1 },
  'Jutta an Emilio': { Jutta: 1, Emilio: 0 },   // Emilio hat für Jutta bezahlt
  'Emilio an Jutta': { Jutta: 0, Emilio: 1 },   // Jutta hat für Emilio bezahlt
};
const anteil = (b, wer) => wer === 'Gesamt' ? b.betrag : b.betrag * ((ANTEILE[b.person] || {})[wer] || 0);
const bKey = (jahr, wer) => `${jahr}|${wer}`;
const jahrVon = (b) => Number(b.datum.slice(0, 4));
const monatVon = (b) => Number(b.datum.slice(5, 7)) - 1;

function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), 2200);
}

function kategorienJahr(jahr) {
  const kats = [];
  BUDGET_PERSONEN.forEach((p) => (S.budget[bKey(jahr, p)]?.kategorien || []).forEach((k) => { if (!kats.includes(k)) kats.push(k); }));
  return kats;
}
function kategorienFuer(jahr) {
  const k = kategorienJahr(jahr);
  if (k.length) return k;
  // Fallback: neuestes vorhandenes Budget
  const jahre = [...new Set(Object.keys(S.budget).map((x) => x.split('|')[0]))].sort();
  return jahre.length ? kategorienJahr(jahre[jahre.length - 1]) : [];
}
function alleJahre() {
  const set = new Set([new Date().getFullYear(), ...Object.keys(S.budget).map((k) => Number(k.split('|')[0])), ...aktive().map(jahrVon)]);
  return [...set].sort((a, b) => b - a);
}

/* ---------- Navigation ---------- */
const TITEL = { erfassen: 'Erfassen', buchungen: 'Buchungen', auswertung: 'Auswertung', saldo: 'Saldo', mehr: 'Mehr' };
function zeige(v) {
  document.querySelectorAll('.view').forEach((el) => el.classList.toggle('active', el.id === 'v-' + v));
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
  $('title').textContent = TITEL[v];
  render(v);
  window.scrollTo(0, 0);
}
function render(v) {
  if (v === 'buchungen') renderBuchungen();
  if (v === 'auswertung') renderAuswertung();
  if (v === 'saldo') renderSaldo();
  if (v === 'mehr') renderMehr();
  if (v === 'erfassen') renderLetzte();
}
function aktuelleAnsicht() { return (document.querySelector('.view.active')?.id || 'v-erfassen').slice(2); }

/* ---------- Erfassen ---------- */
const datumText = (d) => {
  if (d === today()) return '📅 Heute';
  const g = new Date(); g.setDate(g.getDate() - 1);
  const gestern = `${g.getFullYear()}-${String(g.getMonth() + 1).padStart(2, '0')}-${String(g.getDate()).padStart(2, '0')}`;
  return d === gestern ? '📅 Gestern' : '📅 ' + d.split('-').reverse().join('.');
};
function fuelleKategorien(sel) {
  const jahr = ($('f-datum').value || today()).slice(0, 4);
  const kats = kategorienFuer(jahr);
  if (!kats.length && !sel) { $('f-kategorie').innerHTML = '<option value="">Zuerst Budget importieren (Mehr)</option>'; return; }
  const opts = ['<option value="" disabled>– wählen –</option>'].concat(kats.map((k) => `<option>${esc(k)}</option>`));
  if (sel && !kats.includes(sel)) opts.push(`<option>${esc(sel)}</option>`);
  $('f-kategorie').innerHTML = opts.join('');
  $('f-kategorie').value = sel || '';
}
function zeigeNotiz(an) {
  $('f-notiz').classList.toggle('hidden', !an);
  $('f-notiz-btn').classList.toggle('on', an);
}
function oeffneFormular(b) {
  $('f-id').value = b ? b.id : '';
  $('f-titel').textContent = b ? 'Ausgabe bearbeiten' : 'Neue Ausgabe';
  $('f-betrag').value = b ? String(b.betrag) : '';
  $('f-datum').value = b ? b.datum : today();
  $('f-datum-text').textContent = datumText($('f-datum').value);
  $('f-person').value = b ? b.person : STANDARD_PERSON;
  $('f-notiz').value = b ? b.notiz || '' : '';
  zeigeNotiz(!!(b && b.notiz));
  const standard = kategorienFuer($('f-datum').value.slice(0, 4))
    .find((k) => k.trim().toLowerCase() === STANDARD_KATEGORIE.toLowerCase()) || '';
  fuelleKategorien(b ? b.kategorie : standard);
  $('f-save').textContent = b ? 'Änderung speichern' : 'Speichern';
  $('f-delete').classList.toggle('hidden', !b);
  $('modal').classList.remove('hidden'); document.body.classList.add('modal-open');
  if (!b) $('f-betrag').focus();
}
function schliesseFormular() {
  $('modal').classList.add('hidden'); document.body.classList.remove('modal-open');
  document.activeElement?.blur();
}
function bearbeiten(id) {
  const b = S.bookings.find((x) => x.id === id); if (b) oeffneFormular(b);
}
function speichereBuchung(b) {
  b.geaendert = new Date().toISOString();
  const i = S.bookings.findIndex((x) => x.id === b.id);
  if (i >= 0) S.bookings[i] = b; else S.bookings.push(b);
  if (!S.pending.includes(b.id)) S.pending.push(b.id);
  save(); updateBadge(); render(aktuelleAnsicht()); sync();
}
function onSubmit(e) {
  e.preventDefault();
  const betrag = parseBetrag($('f-betrag').value);
  if (!(betrag > 0)) return toast('Bitte gültigen Betrag eingeben');
  const kategorie = $('f-kategorie').value;
  if (!kategorie) return toast('Bitte Kategorie wählen');
  const datum = $('f-datum').value || today();
  const id = $('f-id').value || uuid();
  const alt = S.bookings.find((x) => x.id === id);
  schliesseFormular();
  speichereBuchung({ ...(alt || {}), id, datum, betrag, kategorie, person: $('f-person').value, notiz: $('f-notiz').value.trim(), geloescht: false });
  toast(alt ? 'Geändert' : `Gespeichert: CHF ${chf(betrag)}`);
}
function loeschen() {
  const b = S.bookings.find((x) => x.id === $('f-id').value); if (!b) return;
  if (!confirm(`Buchung CHF ${chf(b.betrag)} vom ${b.datum} löschen?`)) return;
  schliesseFormular();
  speichereBuchung({ ...b, geloescht: true });
  toast('Gelöscht');
}
const buchungZeile = (b) => `
    <li data-id="${esc(b.id)}">
      <div><div class="l1">${esc(b.kategorie || '–')}</div>
        <div class="l2">${esc(b.datum.split('-').reverse().join('.'))} · ${esc(b.person)}${b.notiz ? ' · ' + esc(b.notiz) : ''}</div></div>
      <div class="amt">${chf(b.betrag)}${S.pending.includes(b.id) ? '<div class="unsynced">nicht synchron</div>' : ''}</div>
    </li>`;
function renderLetzte() {
  const l = aktive().sort((a, b) => b.geaendert.localeCompare(a.geaendert)).slice(0, 5);
  $('letzte').innerHTML = l.map(buchungZeile).join('') || '<li class="muted">Noch keine Buchungen</li>';
}

/* ---------- Buchungen ---------- */
function fuelleMonatsfilter() {
  const sel = $('b-monat'); const alt = sel.value;
  const keys = new Set(aktive().map((b) => b.datum.slice(0, 7))); keys.add(today().slice(0, 7));
  const sorted = [...keys].sort().reverse();
  sel.innerHTML = '<option value="">Alle Monate</option>' + sorted.map((k) => {
    const [j, m] = k.split('-'); return `<option value="${k}">${MONATE_LANG[Number(m) - 1]} ${j}</option>`;
  }).join('');
  sel.value = sel.dataset.init && (alt === '' || sorted.includes(alt)) ? alt : today().slice(0, 7);
  sel.dataset.init = '1';
}
function renderBuchungen() {
  fuelleMonatsfilter();
  const m = $('b-monat').value; const q = $('b-suche').value.trim().toLowerCase();
  const liste = aktive().filter((b) => (!m || b.datum.startsWith(m)) &&
    (!q || [b.kategorie, b.person, b.notiz, String(b.betrag)].join(' ').toLowerCase().includes(q)))
    .sort((a, b) => (b.datum + b.geaendert).localeCompare(a.datum + a.geaendert));
  const summe = liste.reduce((s, b) => s + b.betrag, 0);
  $('b-summe').textContent = `${liste.length} Buchungen · Ausgaben CHF ${chf(summe)}`;
  $('b-liste').innerHTML = liste.map(buchungZeile).join('') || '<li class="muted">Keine Buchungen</li>';
}

/* ---------- Auswertung ---------- */
let modus = 'kum';
let auswertungWer = 'Jutta';
function budgetWerte(jahr, wer, k) {
  const wers = wer === 'Gesamt' ? BUDGET_PERSONEN : [wer];
  return MONATE.map((_, i) => wers.reduce((s, p) => s + (Number(S.budget[bKey(jahr, p)]?.werte[k]?.[i]) || 0), 0));
}
function istProMonat(jahr, wer, k) {
  const m = MONATE.map(() => 0);
  for (const x of aktive()) if (jahrVon(x) === jahr && (x.kategorie || '(ohne Kategorie)') === k) m[monatVon(x)] += anteil(x, wer);
  return m;
}
function auswertung(jahr, bisMonat, nurMonat, wer) {
  const kats = wer === 'Gesamt' ? kategorienJahr(jahr) : [...(S.budget[bKey(jahr, wer)]?.kategorien || [])];
  for (const x of aktive()) {
    const k = x.kategorie || '(ohne Kategorie)';
    if (jahrVon(x) === jahr && anteil(x, wer) > 0 && !kats.includes(k)) kats.push(k);
  }
  const von = nurMonat ? bisMonat : 0;
  const sum = (arr) => arr.slice(von, bisMonat + 1).reduce((s, v) => s + v, 0);
  return kats.map((k) => {
    const monate = budgetWerte(jahr, wer, k), ist = istProMonat(jahr, wer, k);
    const ausgaben = sum(ist), budget = sum(monate);
    return { kategorie: k, ausgaben, budget, differenz: budget - ausgaben, monate, ist };
  });
}
function renderAuswertung() {
  const jSel = $('a-jahr'), mSel = $('a-monat');
  if (!jSel.dataset.init) {
    jSel.innerHTML = alleJahre().map((j) => `<option>${j}</option>`).join('');
    mSel.innerHTML = MONATE_LANG.map((m, i) => `<option value="${i}">${m}</option>`).join('');
    jSel.value = new Date().getFullYear(); mSel.value = new Date().getMonth(); jSel.dataset.init = '1';
  }
  const jahr = Number(jSel.value), mon = Number(mSel.value);
  const rows = auswertung(jahr, mon, modus === 'monat', auswertungWer);
  if (!rows.length) { $('a-tabelle').innerHTML = `<p class="muted">Kein Budget ${auswertungWer === 'Gesamt' ? '' : 'von ' + auswertungWer + ' '}für ${jahr}. Unter „Mehr“ importieren.</p>`; return; }
  const tot = rows.reduce((t, r) => ({ a: t.a + r.ausgaben, b: t.b + r.budget }), { a: 0, b: 0 });
  const zeile = (r) => {
    const pct = r.budget > 0 ? Math.min(100, (r.ausgaben / r.budget) * 100) : (r.ausgaben > 0 ? 100 : 0);
    const over = r.ausgaben > r.budget;
    return `<tr><td>${esc(r.kategorie)}<div class="bar"><i class="${over ? 'over' : ''}" style="width:${pct}%"></i></div></td>
      <td>${chf(r.ausgaben)}</td><td>${chf(r.budget)}</td><td class="${r.differenz < 0 ? 'neg' : 'pos'}">${chf(r.differenz)}</td></tr>`;
  };
  const regel = auswertungWer === 'Gesamt' ? 'Alle Ausgaben mit vollem Betrag, Budget von Jutta und Emilio zusammen.'
    : `Belastet: eigene Ausgaben voll, „Jutta & Emilio“ zur Hälfte, „${auswertungWer === 'Jutta' ? 'Jutta an Emilio' : 'Emilio an Jutta'}“ voll.`;
  $('a-tabelle').innerHTML = `<table>
    <thead><tr><th>Kategorie</th><th>Ist</th><th>Budget</th><th>Differenz</th></tr></thead>
    <tbody>${rows.map(zeile).join('')}
    <tr class="total"><td>Total</td><td>${chf(tot.a)}</td><td>${chf(tot.b)}</td><td class="${tot.b - tot.a < 0 ? 'neg' : 'pos'}">${chf(tot.b - tot.a)}</td></tr>
    </tbody></table>
    <p class="muted small">${auswertungWer}, ${modus === 'kum' ? `Januar bis und mit ${MONATE_LANG[mon]} ${jahr}` : `${MONATE_LANG[mon]} ${jahr}`}. Differenz = Budget − Ist. ${regel}</p>`;
}

/* ---------- Saldo ---------- */
function saldo(filterJahr, filterMonat) {
  const s = { gemeinsam: 0, juttaAnEmilio: 0, emilioAnJutta: 0 };
  for (const b of aktive()) {
    if (filterJahr && jahrVon(b) !== filterJahr) continue;
    if (filterMonat != null && monatVon(b) !== filterMonat) continue;
    if (b.person === 'Jutta & Emilio') s.gemeinsam += b.betrag;
    if (b.person === 'Jutta an Emilio') s.juttaAnEmilio += b.betrag;
    if (b.person === 'Emilio an Jutta') s.emilioAnJutta += b.betrag;
  }
  s.total = s.gemeinsam / 2 + s.juttaAnEmilio - s.emilioAnJutta;
  return s;
}
const saldoText = (t) => Math.abs(t) < 0.005 ? 'Ihr seid quitt' : t > 0 ? 'Jutta schuldet Emilio' : 'Emilio schuldet Jutta';
let saldoJahr = new Date().getFullYear();
let saldoMonat = new Date().getMonth();
function renderSaldo() {
  const s = saldo(saldoJahr, saldoMonat);
  const monate = MONATE.map((_, i) => saldo(saldoJahr, i).total);
  const jahrTotal = monate.reduce((a, x) => a + x, 0);
  $('s-inhalt').innerHTML = `
    <div class="filters">
      <select id="s-jahr">${alleJahre().map((j) => `<option ${j === saldoJahr ? 'selected' : ''}>${j}</option>`).join('')}</select>
      <select id="s-monat">${MONATE_LANG.map((m, i) => `<option value="${i}" ${i === saldoMonat ? 'selected' : ''}>${m}</option>`).join('')}</select>
    </div>
    <div class="card"><div class="muted">${MONATE_LANG[saldoMonat]} ${saldoJahr}: ${saldoText(s.total)}</div>
      ${Math.abs(s.total) >= 0.005 ? `<div class="huge">CHF ${chf(Math.abs(s.total))}</div>` : ''}</div>
    <table>
      <tr><td>Gemeinsame Ausgaben („Jutta &amp; Emilio“)<div class="l2 muted small">Emilio hat bezahlt</div></td><td>${chf(s.gemeinsam)}</td></tr>
      <tr><td>davon Hälfte</td><td>${chf(s.gemeinsam / 2)}</td></tr>
      <tr><td>+ „Jutta an Emilio“<div class="l2 muted small">Emilio hat für Jutta bezahlt</div></td><td>${chf(s.juttaAnEmilio)}</td></tr>
      <tr><td>− „Emilio an Jutta“<div class="l2 muted small">Jutta hat für Emilio bezahlt</div></td><td>${chf(s.emilioAnJutta)}</td></tr>
      <tr class="total"><td>= Jutta schuldet Emilio</td><td class="${s.total < 0 ? 'neg' : ''}">${chf(s.total)}</td></tr>
    </table>
    <h2>Alle Monate ${saldoJahr}</h2>
    <table id="s-monate">
      <thead><tr><th>Monat</th><th>Jutta schuldet Emilio</th></tr></thead>
      <tbody>${monate.map((t, i) => `<tr data-m="${i}" class="${i === saldoMonat ? 'sel' : ''}"><td>${MONATE_LANG[i]}</td><td class="${t < 0 ? 'neg' : ''}">${chf(t)}</td></tr>`).join('')}
      <tr class="total"><td>Total ${saldoJahr}</td><td class="${jahrTotal < 0 ? 'neg' : ''}">${chf(jahrTotal)}</td></tr></tbody>
    </table>
    <p class="muted small">Pro Monat nur die Buchungen dieses Monats. Negativ = Emilio schuldet Jutta. Monat antippen für Details.</p>`;
  $('s-jahr').onchange = (e) => { saldoJahr = Number(e.target.value); renderSaldo(); };
  $('s-monat').onchange = (e) => { saldoMonat = Number(e.target.value); renderSaldo(); };
  $('s-monate').onclick = (e) => { const m = e.target.closest('tr')?.dataset.m; if (m != null) { saldoMonat = Number(m); renderSaldo(); window.scrollTo(0, 0); } };
}

/* ---------- Mehr: Einstellungen, Import, Export ---------- */
function renderMehr() {
  $('e-url').value = S.settings.url || ''; $('e-token').value = S.settings.token || '';
  $('i-jahr').value = $('i-jahr').value || new Date().getFullYear();
  $('x-jahr').innerHTML = alleJahre().map((j) => `<option>${j}</option>`).join('');
  $('version').textContent = VERSION; renderPin();
  const st = [];
  st.push(S.settings.url ? 'Verbunden konfiguriert.' : 'Noch nicht verbunden – Daten bleiben nur auf diesem Gerät.');
  if (S.lastSync) st.push('Letzte Synchronisation: ' + new Date(S.lastSync).toLocaleString('de-CH'));
  if (S.pending.length) st.push(`${S.pending.length} Buchung(en) warten auf Upload.`);
  if (S.lastError) st.push('Fehler: ' + S.lastError);
  $('e-status').textContent = st.join(' ');
}

const MONATS_ERKENNUNG = [
  /^(jan|januar|1)$/, /^(feb|februar|2)$/, /^(m(ä|ae|a)r|m(ä|ae|a)rz|mrz|3)$/, /^(apr|april|4)$/, /^(mai|5)$/, /^(jun|juni|6)$/,
  /^(jul|juli|7)$/, /^(aug|august|8)$/, /^(sep|sept|september|9)$/, /^(okt|oktober|10)$/, /^(nov|november|11)$/, /^(dez|dezember|12)$/,
];
function parseBudgetDatei(rows) {
  // Kopfzeile suchen: Zeile, in der eine Zelle "Kategorie" heisst
  let h = rows.findIndex((r) => r.some((c) => String(c).trim().toLowerCase().startsWith('kategorie')));
  if (h < 0) throw new Error('Keine Spalte „Kategorie“ gefunden.');
  const head = rows[h].map((c) => String(c).trim().toLowerCase().replace(/\.$/, ''));
  const kCol = head.findIndex((c) => c.startsWith('kategorie'));
  let mCols = MONATS_ERKENNUNG.map((re) => head.findIndex((c) => re.test(c)));
  if (mCols.some((c) => c < 0)) {
    // Fallback: die letzten 12 Spalten sind die Monate
    const n = Math.max(...rows.slice(h).map((r) => r.length));
    if (n - 12 <= kCol) throw new Error('Monatsspalten Jan–Dez nicht erkannt.');
    mCols = Array.from({ length: 12 }, (_, i) => n - 12 + i);
  }
  const kategorien = [], werte = {};
  for (const r of rows.slice(h + 1)) {
    const k = String(r[kCol] ?? '').trim();
    if (!k || /^total|^summe/i.test(k)) continue;
    if (werte[k]) throw new Error(`Kategorie „${k}“ kommt doppelt vor.`);
    werte[k] = mCols.map((c) => { const v = r[c]; return typeof v === 'number' ? v : (parseBetrag(v || 0) || 0); });
    kategorien.push(k);
  }
  if (!kategorien.length) throw new Error('Keine Kategorien gefunden.');
  return { kategorien, werte };
}
function leseBlatt(ws) { return XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: true }); }
async function onImportDatei() {
  const f = $('i-datei').files[0]; if (!f) return;
  const jahr = String($('i-jahr').value || new Date().getFullYear());
  try {
    const wb = XLSX.read(await f.arrayBuffer(), { type: 'array' });
    // Enthält die Datei Blätter "Jutta" und "Emilio", werden beide importiert. Sonst das erste Blatt für die gewählte Person.
    const blatt = (p) => wb.SheetNames.find((n) => n.trim().toLowerCase() === p.toLowerCase());
    const teile = BUDGET_PERSONEN.every(blatt)
      ? BUDGET_PERSONEN.map((p) => ({ wer: p, b: parseBudgetDatei(leseBlatt(wb.Sheets[blatt(p)])) }))
      : [{ wer: $('i-person').value, b: parseBudgetDatei(leseBlatt(wb.Sheets[wb.SheetNames[0]])) }];
    const info = teile.map(({ wer, b }) => {
      const total = b.kategorien.reduce((s, k) => s + b.werte[k].reduce((a, x) => a + x, 0), 0);
      return `<p><b>Budget ${esc(wer)} ${jahr}:</b> ${b.kategorien.length} Kategorien, total CHF ${chf(total)}</p>
        <p class="muted small">${b.kategorien.map(esc).join(', ')}</p>
        ${S.budget[bKey(jahr, wer)] ? `<p class="neg small">Ersetzt das bestehende Budget ${esc(wer)} ${jahr}.</p>` : ''}`;
    }).join('');
    $('i-vorschau').innerHTML = `<div class="card">${info}
      <div class="row"><button class="primary" id="i-ok">Übernehmen</button><button class="ghost" id="i-no">Abbrechen</button></div></div>`;
    $('i-ok').onclick = () => {
      teile.forEach(({ wer, b }) => {
        const key = bKey(jahr, wer); S.budget[key] = b;
        if (!S.pendingBudget.includes(key)) S.pendingBudget.push(key);
      });
      save(); sync(); $('i-vorschau').innerHTML = ''; $('i-datei').value = '';
      $('a-jahr').dataset.init = ''; toast(`Budget ${teile.map((t) => t.wer).join(' & ')} ${jahr} importiert`);
    };
    $('i-no').onclick = () => { $('i-vorschau').innerHTML = ''; $('i-datei').value = ''; };
  } catch (err) {
    $('i-vorschau').innerHTML = `<p class="neg">Import fehlgeschlagen: ${esc(err.message)}</p>`;
  }
}

async function exportExcel() {
  const jahr = Number($('x-jahr').value);
  const heute = new Date();
  const bisMonat = jahr === heute.getFullYear() ? heute.getMonth() : 11;
  const wb = XLSX.utils.book_new();
  for (const wer of [...BUDGET_PERSONEN, 'Gesamt']) {
    const rows = auswertung(jahr, bisMonat, false, wer);
    const a = [['Kategorie', `Ausgaben kum. bis ${MONATE[bisMonat]}`, `Budget kum. bis ${MONATE[bisMonat]}`, 'Differenz', ...MONATE.map((m) => 'Budget ' + m), ...MONATE.map((m) => 'Ist ' + m)]];
    rows.forEach((r) => a.push([r.kategorie, r.ausgaben, r.budget, r.differenz, ...r.monate, ...r.ist]));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(a), `${wer} ${jahr}`);
  }
  const bu = [['Datum', 'Betrag', 'Kategorie', 'Person', 'Notiz', 'Anteil Jutta', 'Anteil Emilio']];
  aktive().filter((b) => jahrVon(b) === jahr).sort((x, y) => x.datum.localeCompare(y.datum))
    .forEach((b) => bu.push([b.datum, b.betrag, b.kategorie, b.person, b.notiz || '', anteil(b, 'Jutta'), anteil(b, 'Emilio')]));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(bu), `Buchungen ${jahr}`);
  const sal = [['Monat', 'Gemeinsam (Jutta & Emilio)', 'Hälfte', 'Jutta an Emilio', 'Emilio an Jutta', 'Jutta schuldet Emilio']];
  MONATE_LANG.forEach((m, i) => { const s = saldo(jahr, i); sal.push([m, s.gemeinsam, s.gemeinsam / 2, s.juttaAnEmilio, s.emilioAnJutta, s.total]); });
  const sj = saldo(jahr); sal.push([`Total ${jahr}`, sj.gemeinsam, sj.gemeinsam / 2, sj.juttaAnEmilio, sj.emilioAnJutta, sj.total]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sal), `Saldo ${jahr}`);
  const name = `Finanzen_${jahr}_${today()}.xlsx`;
  const data = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  const file = new File([data], name, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  // Auf dem iPhone: Teilen-Menü (→ „In Dateien sichern“ → iCloud Drive)
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  XLSX.writeFile(wb, name);
}

/* ---------- Synchronisation ---------- */
let syncLaeuft = false;
function updateBadge() {
  const b = $('syncBadge'); const n = S.pending.length + S.pendingBudget.length;
  b.className = 'badge' + (S.lastError ? ' error' : n ? ' pending' : '');
  b.textContent = !S.settings.url ? 'lokal' : S.lastError ? 'Fehler' : n ? `${n} offen` : 'synchron';
}
async function sync(voll = false) {
  if (!S.settings.url || !S.settings.token || syncLaeuft) { updateBadge(); return; }
  if (!navigator.onLine) { updateBadge(); return; }
  syncLaeuft = true;
  const changes = S.bookings.filter((b) => S.pending.includes(b.id));
  const budgets = S.pendingBudget.map((key) => ({ jahr: key.split('|')[0], person: key.split('|')[1], ...S.budget[key] }));
  const gesendet = { ids: changes.map((b) => b.id + '|' + b.geaendert), jahre: [...S.pendingBudget] };
  try {
    const res = await fetch(S.settings.url, {
      method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // "simple request", kein CORS-Preflight
      body: JSON.stringify({ token: S.settings.token, action: 'sync', changes, budgets }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'Unbekannter Fehler');
    // Was während des Sync lokal geändert wurde, bleibt offen
    const nochOffen = S.bookings.filter((b) => S.pending.includes(b.id) && !gesendet.ids.includes(b.id + '|' + b.geaendert));
    const map = new Map(data.bookings.map((b) => [b.id, b]));
    nochOffen.forEach((b) => map.set(b.id, b));
    S.bookings = [...map.values()];
    S.pending = nochOffen.map((b) => b.id);
    const offeneJahre = S.pendingBudget.filter((j) => !gesendet.jahre.includes(j));
    const neu = data.budgets || {};
    offeneJahre.forEach((j) => { neu[j] = S.budget[j]; });
    S.budget = neu; S.pendingBudget = offeneJahre;
    S.lastSync = new Date().toISOString(); S.lastError = null;
    save();
    render(aktuelleAnsicht());
    if (voll) toast('Daten neu geladen');
  } catch (err) {
    S.lastError = navigator.onLine ? String(err.message || err) : null;
    if (voll) toast('Sync fehlgeschlagen: ' + err.message);
  } finally {
    syncLaeuft = false; updateBadge();
  }
}

/* ---------- PIN-Sperre ----------
   Die PIN gilt pro Gerät und wird nur als Hash gespeichert.
   Gesperrt wird beim Öffnen und nach 1 Minute im Hintergrund.
   PIN vergessen: mit dem Schlüssel (Token) entsperren und die PIN entfernen. */
const PIN_LAENGE = 4;
const SPERRE_NACH_MS = 60 * 1000;
let pinModus = null;  // 'entsperren' | 'neu1' | 'neu2' | 'alt'
let pinEingabe = '', pinErste = '', pinFehler = 0, pinGesperrtBis = 0, imHintergrundSeit = 0;
const pinGesetzt = () => !!store.get('pin', null);

async function pinHash(pin, salt) {
  const data = new TextEncoder().encode(salt + ':' + pin);
  const buf = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
async function pinPruefen(pin) {
  const p = store.get('pin', null); return !!p && (await pinHash(pin, p.salt)) === p.hash;
}
async function pinSpeichern(pin) {
  const salt = uuid(); store.set('pin', { salt, hash: await pinHash(pin, salt) });
}
function lockZeigen(modus) {
  pinModus = modus; pinEingabe = '';
  const titel = { entsperren: 'PIN eingeben', alt: 'Aktuelle PIN eingeben', neu1: 'Neue PIN (4 Ziffern)', neu2: 'Neue PIN wiederholen' };
  $('lock-titel').textContent = titel[modus];
  $('lock-alt').textContent = modus === 'entsperren' ? 'PIN vergessen?' : 'Abbrechen';
  $('lock-msg').textContent = '';
  lockDots(); $('lock').classList.remove('hidden'); document.activeElement?.blur();
}
function lockSchliessen() { $('lock').classList.add('hidden'); pinModus = null; pinEingabe = ''; }
function lockDots() {
  $('lock-dots').innerHTML = Array.from({ length: PIN_LAENGE }, (_, i) => `<i class="${i < pinEingabe.length ? 'on' : ''}"></i>`).join('');
}
function lockFalsch(msg) {
  $('lock-msg').textContent = msg; pinEingabe = '';
  const d = $('lock-dots'); d.classList.remove('shake'); void d.offsetWidth; d.classList.add('shake'); lockDots();
}
async function lockTaste(t) {
  if (!pinModus) return;
  if (t === 'del') { pinEingabe = pinEingabe.slice(0, -1); lockDots(); return; }
  if (Date.now() < pinGesperrtBis) { $('lock-msg').textContent = `Zu viele Versuche. Bitte ${Math.ceil((pinGesperrtBis - Date.now()) / 1000)} s warten.`; return; }
  if (pinEingabe.length >= PIN_LAENGE) return;
  pinEingabe += t; lockDots();
  if (pinEingabe.length < PIN_LAENGE) return;
  const pin = pinEingabe;
  if (pinModus === 'entsperren' || pinModus === 'alt') {
    if (await pinPruefen(pin)) {
      pinFehler = 0;
      if (pinModus === 'alt' && pinAktion === 'entfernen') { store.set('pin', null); lockSchliessen(); renderMehr(); toast('PIN entfernt'); }
      else if (pinModus === 'alt') lockZeigen('neu1');
      else lockSchliessen();
    } else {
      pinFehler++;
      if (pinFehler >= 5) { pinGesperrtBis = Date.now() + 30000; pinFehler = 0; lockFalsch('Zu viele Versuche. Bitte 30 s warten.'); }
      else lockFalsch('Falsche PIN');
    }
  } else if (pinModus === 'neu1') {
    pinErste = pin; lockZeigen('neu2');
  } else if (pinModus === 'neu2') {
    if (pin !== pinErste) { pinErste = ''; lockZeigen('neu1'); $('lock-msg').textContent = 'Die PINs stimmen nicht überein.'; return; }
    await pinSpeichern(pin); pinErste = ''; lockSchliessen(); renderMehr(); toast('PIN gespeichert');
  }
}
let pinAktion = null; // 'aendern' | 'entfernen'
function pinVergessen() {
  const t = prompt('PIN vergessen? Gib den Schlüssel (Token) aus der Anleitung ein. Danach ist die PIN entfernt und du kannst eine neue festlegen.');
  if (t == null) return;
  if (S.settings.token && t.trim() === S.settings.token) { store.set('pin', null); lockSchliessen(); zeige('mehr'); toast('PIN entfernt. Bitte neue PIN festlegen.'); }
  else $('lock-msg').textContent = 'Schlüssel stimmt nicht.';
}
function renderPin() {
  const an = pinGesetzt();
  $('p-status').textContent = an ? 'Die App ist mit einer PIN geschützt. Sie wird beim Öffnen und nach 1 Minute im Hintergrund abgefragt.'
    : 'Keine PIN festgelegt. Jedes Gerät hat seine eigene PIN.';
  $('p-setzen').textContent = an ? 'PIN ändern' : 'PIN festlegen';
  $('p-entfernen').classList.toggle('hidden', !an);
}
function initPin() {
  $('lock-pad').innerHTML = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'del']
    .map((k) => k === '' ? '<button type="button" class="leer"></button>'
      : `<button type="button" data-k="${k}" class="${k === 'del' ? 'del' : ''}">${k === 'del' ? '⌫' : k}</button>`).join('');
  $('lock-pad').addEventListener('click', (e) => { const k = e.target.closest('button')?.dataset.k; if (k) lockTaste(k); });
  $('lock-alt').addEventListener('click', () => { if (pinModus === 'entsperren') pinVergessen(); else lockSchliessen(); });
  $('p-setzen').addEventListener('click', () => { pinAktion = 'aendern'; lockZeigen(pinGesetzt() ? 'alt' : 'neu1'); });
  $('p-entfernen').addEventListener('click', () => { pinAktion = 'entfernen'; lockZeigen('alt'); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') imHintergrundSeit = Date.now();
    else if (pinGesetzt() && pinModus !== 'entsperren' && imHintergrundSeit && Date.now() - imHintergrundSeit > SPERRE_NACH_MS) lockZeigen('entsperren');
  });
  if (pinGesetzt()) lockZeigen('entsperren');
}

/* ---------- Start ---------- */
function init() {
  $('f-person').innerHTML = PERSONEN.map((p) => `<option>${esc(p)}</option>`).join('');
  $('plus').addEventListener('click', () => oeffneFormular(null));
  $('f-datum').addEventListener('change', () => {
    if (!$('f-datum').value) $('f-datum').value = today();
    $('f-datum-text').textContent = datumText($('f-datum').value); fuelleKategorien($('f-kategorie').value);
  });
  $('f-notiz-btn').addEventListener('click', () => { const an = $('f-notiz').classList.contains('hidden'); zeigeNotiz(an); if (an) $('f-notiz').focus(); });
  $('form').addEventListener('submit', onSubmit);
  $('f-cancel').addEventListener('click', schliesseFormular);
  $('modal').addEventListener('click', (e) => { if (e.target.id === 'modal') schliesseFormular(); });
  $('f-delete').addEventListener('click', loeschen);
  document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => zeige(b.dataset.v)));
  $('b-monat').addEventListener('change', renderBuchungen);
  $('b-suche').addEventListener('input', renderBuchungen);
  $('letzte').addEventListener('click', (e) => { const id = e.target.closest('li')?.dataset.id; if (id) bearbeiten(id); });
  $('b-liste').addEventListener('click', (e) => { const id = e.target.closest('li')?.dataset.id; if (id) bearbeiten(id); });
  $('a-jahr').addEventListener('change', renderAuswertung);
  $('a-monat').addEventListener('change', renderAuswertung);
  $('a-wer').addEventListener('click', (e) => {
    const w = e.target.closest('button')?.dataset.w; if (!w) return; auswertungWer = w;
    $('a-wer').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.w === w)); renderAuswertung();
  });
  $('a-modus').addEventListener('click', (e) => {
    const m = e.target.closest('button')?.dataset.m; if (!m) return; modus = m;
    $('a-modus').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.m === m)); renderAuswertung();
  });
  $('e-save').addEventListener('click', async () => {
    S.settings.url = $('e-url').value.trim(); S.settings.token = $('e-token').value.trim(); save();
    await sync(true); renderMehr();
  });
  $('i-datei').addEventListener('change', onImportDatei);
  $('x-btn').addEventListener('click', exportExcel);
  $('d-reload').addEventListener('click', () => sync(true));
  $('syncBadge').addEventListener('click', () => sync(true));
  window.addEventListener('online', () => sync());
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sync(); });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
  initPin(); renderLetzte(); updateBadge(); sync();
}
init();
