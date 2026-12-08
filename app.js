(() => {
'use strict';

/* ---------- Configurazione e utilita ---------- */

const CFG = window.HEETS_CONFIG || {};
const DB = String(CFG.databaseURL || '').replace(/\/+$/, '');
const SHARED = DB !== '';           // false = modalita locale, dati non condivisi
const POLL_MS = 20000;
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (_) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* ignora */ } },
  del(k) { try { localStorage.removeItem(k); } catch (_) { /* ignora */ } },
};

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const $ = (sel) => document.querySelector(sel);

function genCode() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
}
const fmtCode = (c) => c.match(/.{1,4}/g).join('-');
const parseCode = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'x';
const newId = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
const euro = (n) => n.toLocaleString('it-IT', { style: 'currency', currency: 'EUR' });

/* ---------- Stato ---------- */

let device = store.get('heets.device', null);        // { room, me }
let server = normalize(store.get('heets.cache', null));
let pending = store.get('heets.pending', []);        // operazioni non ancora inviate
let period = store.get('heets.period', 'all');
let forWho = null;                                   // per chi si registra
let shown = 30;                                      // righe di storico visibili
let status = 'idle';                                 // idle | sync | ok | offline | error
let busy = false;
let again = false;
let timer = null;

/* ---------- Dati: applicazione operazioni, sincronizzazione ---------- */

function applyOp(obj, op) {
  const [kind, id] = op.path.split('/');
  if (!obj[kind]) return;
  if (op.op === 'put') obj[kind][id] = op.val;
  else delete obj[kind][id];
}

function normalize(x) {
  return { events: (x && x.events) || {}, people: (x && x.people) || {}, payments: (x && x.payments) || {} };
}

const remote = SHARED ? {
  async load(room) {
    const r = await fetch(`${DB}/rooms/${room}.json`, { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return (await r.json()) || {};
  },
  async put(room, path, val) {
    const r = await fetch(`${DB}/rooms/${room}/${path}.json`, { method: 'PUT', body: JSON.stringify(val) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
  },
  async del(room, path) {
    const r = await fetch(`${DB}/rooms/${room}/${path}.json`, { method: 'DELETE' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
  },
} : null;

function persistPending() { store.set('heets.pending', pending); }

function enqueue(op) {
  pending.push(op);
  persistPending();
  render();
  sync();
}

async function sync() {
  if (!device) return;
  if (busy) { again = true; return; }
  busy = true;
  try {
    status = 'sync'; renderStatus();
    while (pending.length) {
      const op = pending[0];
      if (SHARED) {
        if (op.op === 'put') await remote.put(device.room, op.path, op.val);
        else await remote.del(device.room, op.path);
      }
      applyOp(server, op);
      pending.shift();
      persistPending();
    }
    if (SHARED) server = normalize(await remote.load(device.room));
    store.set('heets.cache', server);
    status = 'ok';
  } catch (_) {
    status = navigator.onLine ? 'error' : 'offline';
  } finally {
    busy = false;
    render();
    if (again) { again = false; sync(); }
  }
}

/* ---------- Azioni ---------- */

function addEvent(t, who, n, price) {
  const id = newId();
  const ev = { t, who, n, ts: Date.now() };
  if (typeof price === 'number' && isFinite(price) && price > 0) ev.price = price;
  enqueue({ op: 'put', path: 'events/' + id, val: ev });
  return { id, ev };
}

function removeEvent(id) {
  enqueue({ op: 'del', path: 'events/' + id });
}

// Un pagamento: `from` ha dato `amount` euro a `to`, il giorno `ts`.
function addPayment(from, to, amount, ts) {
  const id = newId();
  const pay = { from, to, amount: Math.round(amount * 100) / 100, ts };
  enqueue({ op: 'put', path: 'payments/' + id, val: pay });
  return { id, pay };
}

function removePayment(id) {
  enqueue({ op: 'del', path: 'payments/' + id });
}

function registerPerson(name) {
  enqueue({ op: 'put', path: 'people/' + slug(name), val: { name } });
}

/* ---------- Colori delle persone ---------- */

// Assegnati in ordine alfabetico dei nomi: i due telefoni vedono gli stessi colori.
const PALETTE = ['#E5502F', '#12877B', '#7B5CD6', '#B07A00'];
let colors = {};
function assignColors(names) {
  colors = {};
  [...names].sort((a, b) => a.localeCompare(b, 'it')).forEach((n, i) => { colors[n] = PALETTE[i % PALETTE.length]; });
}
const colorOf = (n) => colors[n] || PALETTE[0];

/* ---------- Calcoli ---------- */

function valid(e) {
  return e && (e.t === 'buy' || e.t === 'use') && typeof e.who === 'string' && e.who !== '' &&
    Number.isFinite(e.n) && e.n > 0 && Number.isFinite(e.ts);
}

function validPay(p) {
  return p && typeof p.from === 'string' && p.from !== '' && typeof p.to === 'string' && p.to !== '' &&
    p.from !== p.to && Number.isFinite(p.amount) && p.amount > 0 && Number.isFinite(p.ts);
}

function currentState() {
  const view = { events: { ...server.events }, people: { ...server.people }, payments: { ...server.payments } };
  for (const op of pending) applyOp(view, op);
  const list = [];
  for (const [id, e] of Object.entries(view.events)) if (valid(e)) list.push({ id, ...e });
  list.sort((a, b) => b.ts - a.ts || (a.id < b.id ? 1 : -1));
  const pays = [];
  for (const [id, p] of Object.entries(view.payments)) if (validPay(p)) pays.push({ id, ...p });
  pays.sort((a, b) => b.ts - a.ts || (a.id < b.id ? 1 : -1));
  const names = new Set();
  for (const p of Object.values(view.people)) if (p && typeof p.name === 'string' && p.name) names.add(p.name);
  for (const e of list) names.add(e.who);
  for (const p of pays) { names.add(p.from); names.add(p.to); }
  if (device) names.add(device.me);
  assignColors(names);
  const others = [...names].filter((n) => n !== (device && device.me)).sort((a, b) => a.localeCompare(b, 'it'));
  return { list, pays, names: device ? [device.me, ...others] : others };
}

/* Conti: i pacchetti usati "consumano" gli acquisti in ordine di data (il piu vecchio per primo).
   Chi usa un pacchetto comprato da un altro gli deve il prezzo di quel pacchetto. I pagamenti si sottraggono.
   Tutto in centesimi, ricalcolato dal registro: i due telefoni arrivano sempre allo stesso risultato. */
function computeLedger(list, pays) {
  const asc = [...list].sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
  const lots = asc.filter((e) => e.t === 'buy').map((e) => ({
    who: e.who, cents: typeof e.price === 'number' ? Math.round(e.price * 100) : null, left: e.n,
  }));
  const owed = {};                       // "debitore\0creditore" -> { packs, cents }
  let unpriced = 0;                      // usati ma comprati senza prezzo
  let unassigned = 0;                    // usati ma non ancora collegati a un acquisto
  let li = 0;
  for (const e of asc) {
    if (e.t !== 'use') continue;
    let need = e.n;
    while (need > 0) {
      while (li < lots.length && lots[li].left <= 0) li++;
      if (li >= lots.length) { unassigned += need; break; }
      const lot = lots[li];
      const take = Math.min(need, lot.left);
      lot.left -= take;
      need -= take;
      if (lot.who === e.who) continue;
      if (lot.cents == null) { unpriced += take; continue; }
      const k = e.who + '\u0000' + lot.who;
      const o = owed[k] || (owed[k] = { packs: 0, cents: 0 });
      o.packs += take;
      o.cents += take * lot.cents;
    }
  }
  const paid = {};
  for (const p of pays) {
    const k = p.from + '\u0000' + p.to;
    paid[k] = (paid[k] || 0) + Math.round(p.amount * 100);
  }
  const keys = new Set();
  for (const k of [...Object.keys(owed), ...Object.keys(paid)]) {
    keys.add(k.split('\u0000').sort((a, b) => a.localeCompare(b, 'it')).join('\u0000'));
  }
  const zero = { packs: 0, cents: 0 };
  const pairs = [...keys].map((k) => {
    const [x, y] = k.split('\u0000');
    const xy = owed[x + '\u0000' + y] || zero;
    const yx = owed[y + '\u0000' + x] || zero;
    const pxy = paid[x + '\u0000' + y] || 0;
    const pyx = paid[y + '\u0000' + x] || 0;
    const net = (xy.cents - yx.cents) - pxy + pyx;          // > 0: x deve a y
    return { x, y, xy, yx, pxy, pyx, net, debtor: net > 0 ? x : y, creditor: net > 0 ? y : x, amount: Math.abs(net) };
  }).sort((a, b) => b.amount - a.amount);
  return { pairs, unpriced, unassigned };
}

function startOf(p) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  if (p === 'today') return d.getTime();
  if (p === 'week') { d.setDate(d.getDate() - 6); return d.getTime(); }
  if (p === 'month') { d.setDate(1); return d.getTime(); }
  return 0;
}

function totals(list, names, since) {
  const per = {};
  for (const n of names) per[n] = { buy: 0, use: 0, spend: 0 };
  const sum = { buy: 0, use: 0, spend: 0 };
  for (const e of list) {
    if (e.ts < since) continue;
    const row = per[e.who] || (per[e.who] = { buy: 0, use: 0, spend: 0 });
    row[e.t] += e.n;
    sum[e.t] += e.n;
    if (e.t === 'buy' && typeof e.price === 'number') { row.spend += e.price * e.n; sum.spend += e.price * e.n; }
  }
  return { per, sum };
}

/* ---------- Rendering ---------- */

const PERIODS = [['all', 'Sempre'], ['month', 'Mese'], ['week', '7 giorni'], ['today', 'Oggi']];
const STATUS_TXT = {
  idle: '', sync: 'Sincronizzo…', ok: 'Sincronizzato',
  offline: 'Offline', error: 'Errore di rete',
};

function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.round((today - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
  if (diff === 0) return 'Oggi';
  if (diff === 1) return 'Ieri';
  return d.toLocaleDateString('it-IT', { weekday: 'long', day: 'numeric', month: 'long' });
}
const timeLabel = (ts) => new Date(ts).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });

function renderStatus() {
  const el = $('#status');
  if (!el) return;
  let txt;
  if (!SHARED) txt = 'Solo su questo telefono';
  else if (pending.length && status !== 'sync') txt = `${pending.length} da inviare`;
  else txt = STATUS_TXT[status];
  el.textContent = txt;
  el.className = 'status ' + (SHARED ? status : 'local') + (pending.length ? ' has-pending' : '');
}

function render() {
  if (!device) return;
  const main = $('#main');
  const { list, pays, names } = currentState();
  if (!forWho || !names.includes(forWho)) forWho = device.me;
  const ledger = computeLedger(list, pays);
  const items = [...list.map((e) => ({ ...e, kind: 'ev' })), ...pays.map((p) => ({ ...p, kind: 'pay' }))]
    .sort((a, b) => b.ts - a.ts || (a.id < b.id ? 1 : -1));

  const stock = list.reduce((s, e) => s + (e.t === 'buy' ? e.n : -e.n), 0);
  const allT = totals(list, names, 0);
  const pT = totals(list, names, startOf(period));
  const showSpend = pT.sum.spend > 0;

  const children = [];

  children.push(h('header', { class: 'top' },
    h('h1', null, 'Heets'),
    h('span', { id: 'status', class: 'status' }),
    h('button', { class: 'icon-btn', 'aria-label': 'Impostazioni', onclick: openSettings }, '⚙')
  ));

  if (!SHARED) {
    children.push(h('p', { class: 'banner' },
      'Modalità locale: i dati restano solo su questo telefono. Per condividerli con la tua ragazza serve configurare il database (vedi docs/setup-firebase.md).'));
  }

  children.push(h('section', { class: 'card stock' },
    h('div', { class: 'label' }, 'Scorta in casa'),
    h('div', { class: 'big' + (stock < 0 ? ' neg' : '') }, String(stock)),
    h('div', { class: 'sub' }, `${allT.sum.buy} comprati · ${allT.sum.use} usati in totale`),
    stock < 0 ? h('div', { class: 'warn' }, 'Hai usato più pacchetti di quelli registrati come comprati: aggiungi un acquisto per la scorta iniziale.') : null
  ));

  children.push(contiCard(ledger));

  children.push(h('section', { class: 'card' },
    h('div', { class: 'label' }, 'Per chi?'),
    h('div', { class: 'chips' }, names.map((n) =>
      h('button', { class: 'chip' + (n === forWho ? ' on' : ''), style: '--pc:' + colorOf(n), onclick: () => { forWho = n; render(); } }, n))),
    h('div', { class: 'actions' },
      h('button', { class: 'btn use', style: '--pc:' + colorOf(forWho), onclick: () => quickUse(forWho) }, '− Usato'),
      h('button', { class: 'btn buy', onclick: () => openBuy(forWho) }, '+ Comprato')
    )
  ));

  const head = ['', 'Comprati', 'Usati'];
  if (showSpend) head.push('Spesa');
  const rows = names.map((n) => statRow(n, pT.per[n] || { buy: 0, use: 0, spend: 0 }, showSpend, n === device.me));
  rows.push(statRow('Totale', pT.sum, showSpend, false, true));
  children.push(h('section', { class: 'card' },
    h('div', { class: 'chips periods' }, PERIODS.map(([k, label]) =>
      h('button', { class: 'chip small' + (k === period ? ' on' : ''), onclick: () => { period = k; store.set('heets.period', k); render(); } }, label))),
    h('table', null,
      h('thead', null, h('tr', null, head.map((x) => h('th', null, x)))),
      h('tbody', null, rows))
  ));

  children.push(h('section', { class: 'card' },
    h('div', { class: 'label' }, 'Storico'),
    items.length === 0 ? h('p', { class: 'empty' }, 'Ancora niente. Tocca «Usato» o «Comprato» per iniziare.') : historyList(items)
  ));

  main.replaceChildren(...children);
  renderStatus();
}

function statRow(name, t, showSpend, isMe, isTotal) {
  const cells = [
    h('th', { scope: 'row' },
      isTotal ? null : h('i', { class: 'dot', style: 'background:' + colorOf(name) }),
      name + (isMe ? ' (tu)' : '')),
    h('td', null, String(t.buy)), h('td', null, String(t.use))];
  if (showSpend) cells.push(h('td', null, t.spend > 0 ? euro(t.spend) : '—'));
  return h('tr', { class: isTotal ? 'total' : '' }, cells);
}

const packs = (n) => `${n} ${n === 1 ? 'pacchetto' : 'pacchetti'}`;

function contiCard(ledger) {
  const kids = [h('div', { class: 'label' }, 'Conti tra voi')];
  if (ledger.pairs.length === 0) {
    kids.push(h('p', { class: 'empty' },
      'Qui compariranno i soldi che vi dovete: servono acquisti con il prezzo e pacchetti usati da chi non li ha comprati.'));
  }
  for (const p of ledger.pairs) {
    const settled = p.amount < 1;
    const lines = [];
    if (p.xy.packs) lines.push(`${p.x} ha usato ${packs(p.xy.packs)} di ${p.y}: ${euro(p.xy.cents / 100)}`);
    if (p.yx.packs) lines.push(`${p.y} ha usato ${packs(p.yx.packs)} di ${p.x}: ${euro(p.yx.cents / 100)}`);
    if (p.pxy) lines.push(`${p.x} ha già pagato ${p.y}: ${euro(p.pxy / 100)}`);
    if (p.pyx) lines.push(`${p.y} ha già pagato ${p.x}: ${euro(p.pyx / 100)}`);
    kids.push(h('div', { class: 'pair' },
      settled
        ? h('div', { class: 'owe' }, h('b', { class: 'ok' }, 'Siete pari'), ` · ${p.x} e ${p.y}`)
        : h('div', { class: 'owe' },
            h('i', { class: 'dot', style: 'background:' + colorOf(p.debtor) }),
            h('b', null, p.debtor), ' deve a ', h('b', null, p.creditor)),
      settled ? null : h('div', { class: 'amount' }, euro(p.amount / 100)),
      lines.length ? h('div', { class: 'detail' }, lines.map((l) => h('div', null, l))) : null,
      settled
        ? h('button', { class: 'link', onclick: () => openPay(p) }, 'Registra un pagamento')
        : h('button', { class: 'btn pay', onclick: () => openPay(p) }, 'Segna come pagato')
    ));
  }
  if (ledger.unpriced > 0) {
    kids.push(h('p', { class: 'warn-note' },
      `Non conteggiati: ${packs(ledger.unpriced)} usati da un altro, comprati senza prezzo. Elimina l'acquisto e rimettilo con il prezzo.`));
  }
  if (ledger.unassigned > 0) {
    kids.push(h('p', { class: 'warn-note' },
      `Ancora senza acquisto: ${packs(ledger.unassigned)} usati. Entreranno nei conti quando registri l'acquisto.`));
  }
  return h('section', { class: 'card conti' }, kids);
}

function historyList(list) {
  const out = [];
  let lastDay = '';
  for (const e of list.slice(0, shown)) {
    const day = dayLabel(e.ts);
    if (day !== lastDay) { out.push(h('div', { class: 'day' }, day)); lastDay = day; }
    if (e.kind === 'pay') {
      out.push(h('div', { class: 'row pay' },
        h('i', { class: 'dot', style: 'background:' + colorOf(e.from) }),
        h('span', { class: 'qty pay' }, euro(e.amount)),
        h('span', { class: 'what' }, `${e.from} ha pagato ${e.to}`),
        h('span', { class: 'when' }, timeLabel(e.ts)),
        h('button', { class: 'icon-btn small', 'aria-label': 'Elimina', onclick: () => deletePaymentWithUndo(e) }, '✕')
      ));
      continue;
    }
    const txt = e.t === 'use'
      ? `${e.who} ha usato`
      : `${e.who} ha comprato` + (typeof e.price === 'number' ? ` · ${euro(e.price)} l'uno` : '');
    out.push(h('div', { class: 'row ' + e.t },
      h('i', { class: 'dot', style: 'background:' + colorOf(e.who) }),
      h('span', { class: 'qty ' + e.t }, (e.t === 'use' ? '−' : '+') + e.n),
      h('span', { class: 'what' }, txt),
      h('span', { class: 'when' }, timeLabel(e.ts)),
      h('button', { class: 'icon-btn small', 'aria-label': 'Elimina', onclick: () => deleteWithUndo(e) }, '✕')
    ));
  }
  if (list.length > shown) {
    out.push(h('button', { class: 'link', onclick: () => { shown += 30; render(); } }, `Mostra altri (${list.length - shown})`));
  }
  return out;
}

/* ---------- Toast ---------- */

let toastTimer = null;
function toast(msg, undo) {
  const el = $('#toast');
  clearTimeout(toastTimer);
  el.replaceChildren(
    h('span', null, msg),
    undo ? h('button', { onclick: () => { undo(); hideToast(); } }, 'Annulla') : null
  );
  el.classList.add('show');
  toastTimer = setTimeout(hideToast, 5000);
}
function hideToast() { $('#toast').classList.remove('show'); }

/* ---------- Azioni dell'interfaccia ---------- */

function quickUse(who) {
  const { id } = addEvent('use', who, 1);
  toast(`${who}: +1 usato`, () => removeEvent(id));
}

function deleteWithUndo(e) {
  const { id, kind, ...ev } = e;
  removeEvent(id);
  toast('Voce eliminata', () => enqueue({ op: 'put', path: 'events/' + id, val: ev }));
}

function deletePaymentWithUndo(p) {
  const { id, kind, ...pay } = p;
  removePayment(id);
  toast('Pagamento eliminato', () => enqueue({ op: 'put', path: 'payments/' + id, val: pay }));
}

/* ---------- Schede (sheet) ---------- */

function openSheet(...content) {
  closeSheet();
  const root = $('#sheet-root');
  root.append(h('div', { class: 'backdrop', onclick: (e) => { if (e.target === e.currentTarget) closeSheet(); } },
    h('div', { class: 'sheet', role: 'dialog' }, content)));
}
function closeSheet() { $('#sheet-root').replaceChildren(); }

function openBuy(who) {
  const { names } = currentState();
  let person = who;
  let qty = 1;
  const lastPrice = store.get('heets.lastPrice', '');
  const qtyInput = h('input', { type: 'number', inputmode: 'numeric', min: '1', max: '999', value: '1', id: 'qty' });
  const priceInput = h('input', { type: 'text', inputmode: 'decimal', placeholder: 'facoltativo', value: lastPrice === '' ? null : String(lastPrice), id: 'price' });
  const chipsBox = h('div', { class: 'chips' });
  const drawChips = () => chipsBox.replaceChildren(...names.map((n) =>
    h('button', { type: 'button', class: 'chip' + (n === person ? ' on' : ''), style: '--pc:' + colorOf(n), onclick: () => { person = n; drawChips(); } }, n)));
  drawChips();
  const setQty = (n) => { qty = Math.max(1, Math.min(999, n)); qtyInput.value = String(qty); };
  const err = h('p', { class: 'err' });

  openSheet(
    h('h2', null, 'Pacchetti comprati'),
    h('label', null, 'Chi ha comprato'), chipsBox,
    h('label', { for: 'qty' }, 'Quanti pacchetti'),
    h('div', { class: 'stepper' },
      h('button', { type: 'button', onclick: () => setQty((parseInt(qtyInput.value, 10) || 1) - 1) }, '−'),
      qtyInput,
      h('button', { type: 'button', onclick: () => setQty((parseInt(qtyInput.value, 10) || 0) + 1) }, '+')),
    h('div', { class: 'chips' }, [1, 2, 5, 10].map((n) => h('button', { type: 'button', class: 'chip small', onclick: () => setQty(n) }, String(n)))),
    h('label', { for: 'price' }, 'Prezzo per pacchetto (€)'), priceInput,
    err,
    h('div', { class: 'sheet-actions' },
      h('button', { class: 'btn ghost', onclick: closeSheet }, 'Annulla'),
      h('button', { class: 'btn buy', onclick: () => {
        const n = parseInt(qtyInput.value, 10);
        if (!(n >= 1 && n <= 999)) { err.textContent = 'Inserisci una quantità tra 1 e 999.'; return; }
        const raw = priceInput.value.trim().replace(',', '.');
        const price = raw === '' ? null : Number(raw);
        if (price !== null && !(price >= 0 && price < 1000)) { err.textContent = 'Prezzo non valido.'; return; }
        if (price) store.set('heets.lastPrice', price);
        const { id } = addEvent('buy', person, n, price);
        closeSheet();
        toast(`${person}: +${n} comprati`, () => removeEvent(id));
      } }, 'Salva'))
  );
}

const isoDay = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// `p` = coppia dei conti (facoltativa): precompila chi paga, a chi e quanto.
function openPay(p) {
  const { names } = currentState();
  const open = !!p && p.amount >= 1;
  let from = open ? p.debtor : (p ? p.x : device.me);
  let to = open ? p.creditor : (p ? p.y : (names.find((n) => n !== device.me) || ''));
  const today = isoDay(new Date());
  const amountInput = h('input', { type: 'text', inputmode: 'decimal', id: 'amount', placeholder: '0,00', value: open ? (p.amount / 100).toFixed(2).replace('.', ',') : null });
  const dateInput = h('input', { type: 'date', id: 'when', value: today, max: today });
  const fromBox = h('div', { class: 'chips' });
  const toBox = h('div', { class: 'chips' });
  const chip = (n, on, fn) => h('button', { type: 'button', class: 'chip' + (on ? ' on' : ''), style: '--pc:' + colorOf(n), onclick: fn }, n);
  const draw = () => {
    fromBox.replaceChildren(...names.map((n) => chip(n, n === from, () => {
      from = n;
      if (to === from) to = names.find((x) => x !== from) || '';
      draw();
    })));
    toBox.replaceChildren(...names.filter((n) => n !== from).map((n) => chip(n, n === to, () => { to = n; draw(); })));
  };
  draw();
  const err = h('p', { class: 'err' });

  openSheet(
    h('h2', null, 'Pagamento'),
    h('p', { class: 'hint' }, 'Registra quando uno ha dato davvero i soldi all\'altro. Si sottrae dal debito.'),
    h('label', null, 'Chi ha pagato'), fromBox,
    h('label', null, 'A chi'), toBox,
    h('label', { for: 'amount' }, 'Importo (€)'), amountInput,
    h('label', { for: 'when' }, 'Quando'), dateInput,
    err,
    h('div', { class: 'sheet-actions' },
      h('button', { class: 'btn ghost', onclick: closeSheet }, 'Annulla'),
      h('button', { class: 'btn buy', onclick: () => {
        const a = Number(amountInput.value.trim().replace(',', '.'));
        if (!(a > 0 && a < 100000)) { err.textContent = 'Inserisci un importo maggiore di zero.'; return; }
        if (!to || to === from) { err.textContent = 'Scegli chi riceve i soldi.'; return; }
        let ts = Date.now();
        const day = dateInput.value;
        if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day !== today) {
          const [y, m, d] = day.split('-').map(Number);
          ts = Math.min(new Date(y, m - 1, d, 12, 0, 0).getTime(), Date.now());
        }
        const { id } = addPayment(from, to, a, ts);
        closeSheet();
        toast(`${from} ha pagato ${euro(a)} a ${to}`, () => removePayment(id));
      } }, 'Salva'))
  );
}

function copyField(value) {
  const input = h('input', { type: 'text', readonly: true, value });
  const btn = h('button', { class: 'btn small', onclick: async () => {
    try { await navigator.clipboard.writeText(value); btn.textContent = 'Copiato'; }
    catch (_) { input.select(); btn.textContent = 'Seleziona e copia'; }
  } }, 'Copia');
  return h('div', { class: 'copy' }, input, btn);
}

function openSettings() {
  let leaving = false;
  const leaveBtn = h('button', { class: 'btn danger', onclick: () => {
    if (!leaving) { leaving = true; leaveBtn.textContent = 'Conferma: esci da questa coppia'; return; }
    leaveGroup();
  } }, 'Esci da questa coppia');
  const invite = SHARED
    ? [h('label', null, 'Codice coppia'), copyField(fmtCode(device.room)),
       h('label', null, 'Link di invito'), copyField(location.origin + location.pathname + '?r=' + device.room),
       h('p', { class: 'hint' }, 'Manda il link alla tua ragazza: lo apre su Safari, mette il suo nome e vede gli stessi dati.')]
    : [h('p', { class: 'hint' }, 'Condivisione non attiva (modalità locale).')];
  openSheet(
    h('h2', null, 'Impostazioni'),
    h('p', null, 'Sei: ', h('strong', null, device.me)),
    invite,
    h('div', { class: 'sheet-actions' },
      leaveBtn,
      h('button', { class: 'btn ghost', onclick: closeSheet }, 'Chiudi'))
  );
}

function leaveGroup() {
  store.del('heets.device'); store.del('heets.cache'); store.del('heets.pending');
  device = null; server = normalize(null); pending = [];
  clearInterval(timer);
  closeSheet();
  renderOnboarding();
}

/* ---------- Primo avvio ---------- */

function renderOnboarding(prefill) {
  $('#main').replaceChildren();
  let mode = prefill ? 'join' : 'create';
  const nameInput = h('input', { type: 'text', maxlength: '24', placeholder: 'Il tuo nome', autocomplete: 'given-name', id: 'name' });
  const codeInput = h('input', { type: 'text', placeholder: 'xxxx-xxxx-xxxx', autocapitalize: 'none', autocomplete: 'off', value: prefill ? fmtCode(prefill) : '', id: 'code' });
  const err = h('p', { class: 'err' });
  const modeBox = h('div', { class: 'chips' });
  const codeBox = h('div');
  const go = h('button', { class: 'btn buy full' });

  const draw = () => {
    modeBox.replaceChildren(
      h('button', { class: 'chip' + (mode === 'create' ? ' on' : ''), onclick: () => { mode = 'create'; draw(); } }, 'Nuova coppia'),
      h('button', { class: 'chip' + (mode === 'join' ? ' on' : ''), onclick: () => { mode = 'join'; draw(); } }, 'Ho un codice'));
    codeBox.replaceChildren(mode === 'join' ? h('div', null, h('label', { for: 'code' }, 'Codice coppia'), codeInput) : '');
    go.textContent = mode === 'join' ? 'Entra' : 'Inizia';
    err.textContent = '';
  };

  go.addEventListener('click', async () => {
    const me = nameInput.value.trim().slice(0, 24);
    if (!me) { err.textContent = 'Scrivi il tuo nome.'; return; }
    if (!SHARED) { finishSetup('local', me, false); return; }
    if (mode === 'create') { finishSetup(genCode(), me, true); return; }
    const room = parseCode(codeInput.value);
    if (room.length !== 12) { err.textContent = 'Il codice ha 12 caratteri (lettere e numeri).'; return; }
    go.disabled = true; err.textContent = 'Controllo il codice…';
    try {
      const data = normalize(await remote.load(room));
      if (Object.keys(data.people).length === 0 && Object.keys(data.events).length === 0) {
        err.textContent = 'Codice non trovato. Controlla di averlo copiato giusto.';
      } else {
        finishSetup(room, me, false);
      }
    } catch (_) {
      err.textContent = 'Non riesco a collegarmi. Controlla la connessione e riprova.';
    }
    go.disabled = false;
  });

  $('#main').append(h('div', { class: 'onboard' },
    h('h1', null, 'Heets'),
    h('p', { class: 'lead' }, 'Tieni il conto dei pacchetti comprati e usati, insieme.'),
    !SHARED ? h('p', { class: 'banner' }, 'Modalità locale: database non configurato, i dati non saranno condivisi.') : null,
    h('label', { for: 'name' }, 'Come ti chiami?'), nameInput,
    SHARED ? [modeBox, codeBox] : null,
    err, go));
  draw();
}

function finishSetup(room, me, isNew) {
  device = { room, me };
  store.set('heets.device', device);
  server = normalize(null);
  pending = [];
  start();
  registerPerson(me);
  if (isNew && SHARED) openSettings();
}

/* ---------- Avvio ---------- */

function start() {
  clearInterval(timer);
  forWho = device.me;
  render();
  sync();
  timer = setInterval(() => { if (!document.hidden) sync(); }, POLL_MS);
}

document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
window.addEventListener('online', sync);
window.addEventListener('offline', () => { status = 'offline'; renderStatus(); });

if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('sw.js').catch(() => { /* ignora */ });
}

const invited = parseCode(new URLSearchParams(location.search).get('r'));
if (device) start();
else renderOnboarding(SHARED && invited.length === 12 ? invited : null);

})();
