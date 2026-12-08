/* Графік чергувань: версія для Cloudflare Workers (безкоштовний план).
   Той самий API, що й у server.js (/api/state, /api/ops), тож index.html працює без змін.
   Дані зберігаються в Durable Object (SQLite) і не зникають, коли сервіс «спить».
   Потік /api/events вимкнено: застосунок і так перевіряє зміни кожні 10 с та при поверненні на вкладку.
   Секрети задаються командами `wrangler secret put ACCESS_KEY` і `wrangler secret put VIEW_KEY`. */

const pad = n => String(n).padStart(2, '0');
const mAdd = (ym, n) => { const d = new Date(+ym.slice(0, 4), +ym.slice(5) - 1 + n, 1); return d.getFullYear() + '-' + pad(d.getMonth() + 1) };
const curYM = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) };

const RE_ID = /^[A-Za-z0-9_-]{1,40}$/, RE_YM = /^\d{4}-\d{2}$/, RE_K = /^[A-Za-z0-9_-]{1,40}_\d{4}-\d{2}-\d{2}$/, RE_D = /^\d{4}-\d{2}-\d{2}$/;
const str = (v, n) => typeof v === 'string' ? v.slice(0, n) : '';

function json(code, obj) {
  return new Response(JSON.stringify(obj), { status: code, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}
function cleanEv(a) {
  if (!Array.isArray(a)) return [];
  return a.slice(0, 300).filter(e => e && RE_D.test(e.from) && RE_D.test(e.to)).map(e => ({ type: str(e.type, 30), label: str(e.label, 60), from: e.from, to: e.to }));
}
function cleanSnap(s) {
  if (!Array.isArray(s)) return null;
  return s.slice(0, 100).filter(p => p && RE_ID.test(p.id)).map(p => ({ id: p.id, name: str(p.name, 80), events: cleanEv(p.events) }));
}
const defaultStaff = () => [1, 2, 3, 4, 5, 6].map(n => ({ id: 'd' + n, name: 'Черговий_' + n, order: n, events: [] }));

export class DutyStore {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.S = null;
    this.dirty = new Set();   // місяці, які треба записати
    this.gone = new Set();    // місяці, які треба видалити
    state.blockConcurrencyWhile(() => this.load());
  }

  async load() {
    const st = this.state.storage;
    const meta = await st.get('meta');
    const months = {};
    const list = await st.list({ prefix: 'm:' });
    for (const [k, v] of list) months[k.slice(2)] = v;
    this.S = {
      rev: (meta && meta.rev) || 1,
      org: (meta && meta.org) || '',
      keep: (meta && meta.keep) || 6,
      staff: (meta && meta.staff) || defaultStaff(),
      months
    };
  }

  async persist() {
    const st = this.state.storage, S = this.S;
    const entries = { meta: { rev: S.rev, org: S.org, keep: S.keep, staff: S.staff } };
    for (const ym of this.dirty) if (S.months[ym]) entries['m:' + ym] = S.months[ym];
    const keys = Object.keys(entries);
    for (let i = 0; i < keys.length; i += 100) {
      const part = {}; keys.slice(i, i + 100).forEach(k => part[k] = entries[k]);
      await st.put(part);
    }
    if (this.gone.size) {
      const g = [...this.gone].map(ym => 'm:' + ym);
      for (let i = 0; i < g.length; i += 100) await st.delete(g.slice(i, i + 100));
    }
    this.dirty.clear(); this.gone.clear();
  }

  prune() {
    const S = this.S, keep = Math.max(1, Math.min(36, +S.keep || 6)), oldest = mAdd(curYM(), -1 - keep);
    Object.keys(S.months).forEach(ym => { if (ym < oldest) { delete S.months[ym]; this.gone.add(ym) } });
  }

  month(ym) {
    this.dirty.add(ym);
    return this.S.months[ym] || (this.S.months[ym] = { c: {}, s: null });
  }

  apply(op) {
    const S = this.S;
    if (!op || typeof op !== 'object') return false;
    switch (op.t) {
      case 'mark': {
        if (!RE_YM.test(op.ym) || !RE_K.test(op.k) || op.k.slice(-10, -3) !== op.ym) return false;
        if (!['', 'Ч', 'В'].includes(op.v)) return false;
        const m = this.month(op.ym);
        if (op.v) m.c[op.k] = op.v; else delete m.c[op.k];
        if (op.s) m.s = cleanSnap(op.s);
        return true;
      }
      case 'snap': if (!RE_YM.test(op.ym)) return false; this.month(op.ym).s = cleanSnap(op.s); return true;
      case 'staff': {
        if (!RE_ID.test(op.id)) return false;
        let p = S.staff.find(x => x.id === op.id);
        if (!p) { if (S.staff.length >= 100) return false; p = { id: op.id, name: '', order: S.staff.length + 1, events: [] }; S.staff.push(p) }
        if ('name' in op) p.name = str(op.name, 80);
        if ('order' in op && Number.isFinite(+op.order)) p.order = +op.order;
        if ('events' in op) p.events = cleanEv(op.events);
        S.staff.sort((a, b) => a.order - b.order);
        return true;
      }
      case 'del': if (!RE_ID.test(op.id)) return false; S.staff = S.staff.filter(x => x.id !== op.id); return true;
      case 'settings':
        if ('org' in op) S.org = str(op.org, 120);
        if ('keep' in op) S.keep = Math.max(1, Math.min(36, Math.round(+op.keep) || 6));
        return true;
    }
    return false;
  }

  role(req) {
    const EDIT = this.env.ACCESS_KEY || '', VIEW = this.env.VIEW_KEY || '';
    if (!EDIT) return 'edit';
    const k = req.headers.get('x-key') || new URL(req.url).searchParams.get('key') || '';
    if (k === EDIT) return 'edit';
    if (VIEW && k === VIEW) return 'view';
    return null;
  }

  async fetch(req) {
    const url = new URL(req.url), S = this.S;
    const r = this.role(req);
    if (!r) return json(401, { error: 'key' });

    if (url.pathname === '/api/state' && req.method === 'GET') {
      if (url.searchParams.get('rev') === String(S.rev)) return json(200, { same: true, rev: S.rev, role: r });
      return json(200, { role: r, rev: S.rev, org: S.org, keep: S.keep, staff: S.staff, months: S.months });
    }
    if (url.pathname === '/api/ops' && req.method === 'POST') {
      if (r !== 'edit') return json(403, { error: 'readonly' });
      const body = await req.text();
      if (body.length > 1e6) return json(413, { error: 'big' });
      let ops; try { ops = JSON.parse(body).ops } catch (e) { return json(400, { error: 'json' }) }
      if (!Array.isArray(ops) || ops.length > 500) return json(400, { error: 'ops' });
      let ch = false; ops.forEach(o => { if (this.apply(o)) ch = true });
      if (ch) { this.prune(); S.rev++; await this.persist() }
      return json(200, { rev: S.rev });
    }
    if (url.pathname === '/api/export' && req.method === 'GET') {   // ручна резервна копія (лише ключ редагування)
      if (r !== 'edit') return json(403, { error: 'readonly' });
      return json(200, S);
    }
    if (url.pathname === '/api/events') return new Response(null, { status: 204 });   // SSE вимкнено, див. коментар угорі
    return json(404, { error: 'not found' });
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/healthz') return json(200, { ok: true });
    if (url.pathname.startsWith('/api/')) return env.DUTY.get(env.DUTY.idFromName('main')).fetch(req);
    return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Not found', { status: 404 });
  }
};
