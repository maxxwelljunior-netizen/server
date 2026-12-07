'use strict';
/**
 * AXIS · Jurídico → Google Agenda
 * --------------------------------------------------------------------------
 * Cria, atualiza e apaga eventos no Google Agenda a partir das audiências
 * dos processos trabalhistas. Sem dependências: usa só o Node 18+ (fetch e crypto).
 *
 * Rotas (todas POST, com o token do Supabase em "Authorization: Bearer ..."):
 *   /agenda/sincronizar   { processo:{id,emp,num,trib,adv,rec,status}, audiencias:[{k,d,h,t,m,r}] }
 *   /agenda/remover       { processo:"<id>" }
 *   /agenda/testar        {}
 *
 * Uso (Express):
 *   const agenda = require('./agenda-google');
 *   agenda.registrar(app);          // depois do express.json() e do CORS
 *
 * Variáveis de ambiente: veja o LEIA-ME-agenda-google.md.
 * --------------------------------------------------------------------------
 */
const crypto = require('crypto');

class Erro extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

/* mesmos perfis que o index.html libera para o módulo Jurídico */
const PERFIS_JURIDICO = ['diretor', 'administrador', 'admin', 'juridico', 'jurídico'];
const SEM_AUDIENCIA_PENDENTE = 'Aguardando realização';

/* ------------------------------------------------------------------ config */
function config() {
  const e = process.env;
  const lemb = e.GCAL_LEMBRETES_MIN === undefined ? '1440,60' : e.GCAL_LEMBRETES_MIN;
  return {
    calendarId: String(e.GOOGLE_CALENDAR_ID || '').trim(),
    saJson: e.GOOGLE_SA_JSON || '',
    saB64: e.GOOGLE_SA_JSON_BASE64 || '',
    tz: e.GCAL_TIMEZONE || 'America/Sao_Paulo',
    duracao: Math.max(15, parseInt(e.GCAL_DURACAO_MIN, 10) || 60),
    incluirReclamante: e.GCAL_INCLUIR_RECLAMANTE === '1',
    lembretes: lemb.split(',').map(s => parseInt(s, 10)).filter(n => n >= 0 && n <= 40320),
    supaUrl: String(e.SUPABASE_URL || '').replace(/\/+$/, ''),
    supaKey: e.SUPABASE_ANON_KEY || e.SUPABASE_KEY || '',
  };
}

function contaServico(c) {
  let raw = c.saJson;
  if (!raw && c.saB64) raw = Buffer.from(c.saB64, 'base64').toString('utf8');
  if (!raw) return null;
  try {
    const j = JSON.parse(raw);
    if (!j.client_email || !j.private_key) return null;
    j.private_key = String(j.private_key).replace(/\\n/g, '\n');
    return j;
  } catch (e) { return null; }
}

/* -------------------------------------------------------------- utilidades */
const limpa = (v, n = 200) =>
  String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);

function dataValida(d) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const [Y, M, D] = d.split('-').map(Number);
  return new Date(Date.UTC(Y, M - 1, D)).toISOString().slice(0, 10) === d;
}
function horaValida(h) { return /^([01]\d|2[0-3]):[0-5]\d$/.test(h); }
function diaSeguinte(d) {
  const [Y, M, D] = d.split('-').map(Number);
  return new Date(Date.UTC(Y, M - 1, D + 1)).toISOString().slice(0, 10);
}
function somaMin(d, h, min) {
  const [Y, M, D] = d.split('-').map(Number), [hh, mm] = h.split(':').map(Number);
  return new Date(Date.UTC(Y, M - 1, D, hh, mm + min)).toISOString().slice(0, 19);
}

/* uma operação por processo de cada vez (evita evento duplicado em cliques rápidos) */
const filas = new Map();
function emFila(chave, fn) {
  const ant = filas.get(chave) || Promise.resolve();
  const p = ant.catch(() => {}).then(fn);
  filas.set(chave, p);
  p.finally(() => { if (filas.get(chave) === p) filas.delete(chave); }).catch(() => {});
  return p;
}

/* -------------------------------------------------------- login e permissão */
async function autenticar(req, c) {
  const m = /^Bearer\s+(.+)$/i.exec(String((req.headers || {}).authorization || ''));
  if (!m) throw new Erro(401, 'Sessão inválida. Entre novamente no sistema.');
  if (!c.supaUrl || !c.supaKey) {
    throw new Erro(503, 'Servidor sem SUPABASE_URL / SUPABASE_ANON_KEY para validar o login.');
  }
  const H = { apikey: c.supaKey, Authorization: 'Bearer ' + m[1] };
  const r = await fetch(c.supaUrl + '/auth/v1/user', { headers: H });
  if (!r.ok) throw new Erro(401, 'Sessão inválida ou expirada. Entre novamente no sistema.');
  const user = await r.json();

  /* mesma busca do index.html: pelo id, depois pelo e-mail, depois pela função axis_meu_usuario() */
  let u = null;
  const r1 = await fetch(`${c.supaUrl}/rest/v1/usuarios?id=eq.${encodeURIComponent(user.id)}&select=*&limit=1`, { headers: H });
  if (r1.ok) { const a = await r1.json(); u = a[0] || null; }
  if (!u && user.email) {
    const r2 = await fetch(`${c.supaUrl}/rest/v1/usuarios?email=eq.${encodeURIComponent(user.email)}&select=*&limit=1`, { headers: H });
    if (r2.ok) { const a = await r2.json(); u = a[0] || null; }
  }
  if (!u) {
    const r3 = await fetch(`${c.supaUrl}/rest/v1/rpc/axis_meu_usuario`, {
      method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, H), body: '{}',
    });
    if (r3.ok) { const a = await r3.json(); u = Array.isArray(a) ? (a[0] || null) : (a || null); }
  }
  if (!u || u.ativo === false) throw new Erro(403, 'Usuário sem cadastro ativo no sistema.');
  if (!PERFIS_JURIDICO.includes(String(u.perfil || '').toLowerCase())) {
    throw new Erro(403, 'Seu perfil não tem acesso ao módulo Jurídico.');
  }
  return { id: user.id, email: user.email, perfil: u.perfil };
}

/* -------------------------------------------------------------- Google API */
const b64u = x => Buffer.from(x).toString('base64url');
let cacheToken = { chave: '', tok: '', exp: 0 };

async function tokenGoogle(sa) {
  if (cacheToken.chave === sa.client_email && cacheToken.exp > Date.now() + 60000) return cacheToken.tok;
  const agora = Math.floor(Date.now() / 1000);
  const cab = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const car = b64u(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/calendar.events',
    aud: 'https://oauth2.googleapis.com/token',
    iat: agora, exp: agora + 3600,
  }));
  let assinatura;
  try {
    assinatura = crypto.createSign('RSA-SHA256').update(cab + '.' + car).sign(sa.private_key).toString('base64url');
  } catch (e) {
    throw new Erro(503, 'A chave da conta de serviço é inválida (confira GOOGLE_SA_JSON_BASE64).');
  }
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: cab + '.' + car + '.' + assinatura,
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    throw new Erro(502, 'Não foi possível entrar no Google com a conta de serviço: ' + (j.error_description || j.error || r.status));
  }
  cacheToken = { chave: sa.client_email, tok: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return cacheToken.tok;
}

function erroGoogle(status, data, sa) {
  const m = (data && data.error && data.error.message) || '';
  if (status === 404) {
    return new Erro(502, `Google Agenda: agenda não encontrada. Confira o GOOGLE_CALENDAR_ID e se a agenda foi compartilhada com ${sa.client_email}.`);
  }
  if (status === 401 || status === 403) {
    return new Erro(502, `Google Agenda: sem permissão. Compartilhe a agenda com ${sa.client_email} usando "Fazer alterações em eventos". ${m}`.trim());
  }
  if (status === 429) return new Erro(503, 'Google Agenda: muitas requisições. Tente de novo em instantes.');
  return new Erro(502, 'Google Agenda: ' + (m || 'erro ' + status));
}

/* chamada à API de eventos; "toleraveis" são status que não contam como erro (ex.: 404 ao apagar) */
async function gcal(c, sa, metodo, caminho, { query, corpo, toleraveis = [] } = {}) {
  const tok = await tokenGoogle(sa);
  const url = 'https://www.googleapis.com/calendar/v3/calendars/' + encodeURIComponent(c.calendarId) + caminho +
    (query ? '?' + new URLSearchParams(query) : '');
  const r = await fetch(url, {
    method: metodo,
    headers: Object.assign({ Authorization: 'Bearer ' + tok }, corpo ? { 'Content-Type': 'application/json' } : {}),
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  if (r.status === 204) return { status: 204, data: null };
  const data = await r.json().catch(() => null);
  if (!r.ok && !toleraveis.includes(r.status)) throw erroGoogle(r.status, data, sa);
  return { status: r.status, data };
}

async function listarEventos(c, sa, procId) {
  const todos = [];
  let pagina;
  do {
    const q = { privateExtendedProperty: 'axisProc=' + procId, maxResults: '250', showDeleted: 'false', singleEvents: 'true' };
    if (pagina) q.pageToken = pagina;
    const { data } = await gcal(c, sa, 'GET', '/events', { query: q });
    (data.items || []).forEach(ev => { if (ev.status !== 'cancelled') todos.push(ev); });
    pagina = data.nextPageToken;
  } while (pagina);
  return todos;
}
const apagarEvento = (c, sa, id) =>
  gcal(c, sa, 'DELETE', '/events/' + encodeURIComponent(id), { toleraveis: [404, 410] });

/* -------------------------------------------------------------- montagem do evento */
const NOME_TIPO = {
  'Conciliação': 'Audiência de conciliação', 'Instrução': 'Audiência de instrução',
  'Una': 'Audiência una', 'Julgamento': 'Audiência de julgamento',
};

function montarEvento(c, proc, a) {
  const realizada = a.r !== SEM_AUDIENCIA_PENDENTE;
  const nome = NOME_TIPO[a.t] || 'Audiência';
  const partes = [];
  if (proc.emp) partes.push('[' + proc.emp + ']');
  partes.push((realizada ? '✔ ' : '') + nome);
  if (proc.num) partes.push('— Proc. ' + proc.num);
  if (c.incluirReclamante && proc.rec) partes.push('— ' + proc.rec);

  const linhas = [];
  if (proc.num) linhas.push('Processo: ' + proc.num);
  if (proc.trib) linhas.push('Vara / tribunal: ' + proc.trib);
  if (proc.emp) linhas.push('Empresa: ' + proc.emp);
  if (a.m) linhas.push('Modalidade: ' + a.m);
  if (proc.adv) linhas.push('Advogado responsável: ' + proc.adv);
  if (c.incluirReclamante && proc.rec) linhas.push('Reclamante: ' + proc.rec);
  if (a.r) linhas.push('Situação da audiência: ' + a.r);
  linhas.push('', 'Evento criado e mantido pelo sistema AXIS. Alterações feitas aqui no Google Agenda são sobrescritas na próxima sincronização.');

  const ev = {
    summary: partes.join(' '),
    description: linhas.join('\n'),
    location: proc.trib ? proc.trib + (a.m === 'Telepresencial' ? ' (telepresencial)' : '') : (a.m === 'Telepresencial' ? 'Telepresencial' : ''),
    reminders: { useDefault: false, overrides: c.lembretes.map(m => ({ method: 'popup', minutes: m })) },
    extendedProperties: { private: { axisProc: proc.id, axisAud: a.k, axisSys: 'axis' } },
    colorId: realizada ? '8' : undefined,
  };
  if (a.h) {
    ev.start = { dateTime: a.d + 'T' + a.h + ':00', timeZone: c.tz };
    ev.end = { dateTime: somaMin(a.d, a.h, c.duracao), timeZone: c.tz };
  } else {
    ev.start = { date: a.d };
    ev.end = { date: diaSeguinte(a.d) };
  }
  return ev;
}

const chaveHora = x => (x && (x.dateTime ? x.dateTime.slice(0, 16) : x.date)) || '';
function mesmoEvento(existente, novo) {
  return existente.summary === novo.summary &&
    (existente.description || '') === novo.description &&
    (existente.location || '') === novo.location &&
    (existente.colorId || '') === (novo.colorId || '') &&
    chaveHora(existente.start) === chaveHora(novo.start) &&
    chaveHora(existente.end) === chaveHora(novo.end);
}

/* ----------------------------------------------------------------- operações */
function validarSincronizar(b) {
  const p = b && b.processo, aud = b && b.audiencias;
  if (!p || typeof p !== 'object' || !/^[\w-]{1,64}$/.test(String(p.id || ''))) throw new Erro(400, 'Processo inválido.');
  if (!Array.isArray(aud) || aud.length > 100) throw new Erro(400, 'Lista de audiências inválida.');
  const proc = {
    id: String(p.id), emp: limpa(p.emp, 60), num: limpa(p.num, 60), trib: limpa(p.trib, 120),
    adv: limpa(p.adv, 80), rec: limpa(p.rec, 100),
  };
  const lista = aud.map((a, i) => {
    if (!a || !/^[\w-]{4,64}$/.test(String(a.k || ''))) throw new Erro(400, 'Audiência ' + (i + 1) + ' sem identificador.');
    const d = limpa(a.d, 10), h = limpa(a.h, 5);
    if (d && !dataValida(d)) throw new Erro(400, 'Audiência ' + (i + 1) + ': data inválida.');
    if (h && !horaValida(h)) throw new Erro(400, 'Audiência ' + (i + 1) + ': horário inválido.');
    return { k: String(a.k), d, h, t: limpa(a.t, 30), m: limpa(a.m, 30), r: limpa(a.r, 60) };
  });
  const ks = new Set(lista.map(a => a.k));
  if (ks.size !== lista.length) throw new Erro(400, 'Há audiências com identificador repetido.');
  return { proc, lista };
}

async function sincronizar(c, sa, body) {
  const { proc, lista } = validarSincronizar(body);
  return emFila('p:' + proc.id, async () => {
    const existentes = await listarEventos(c, sa, proc.id);
    const porK = new Map();
    existentes.forEach(ev => {
      const k = ev.extendedProperties && ev.extendedProperties.private && ev.extendedProperties.private.axisAud;
      if (!k) return;
      if (porK.has(k)) { apagarEvento(c, sa, ev.id).catch(() => {}); return; } /* duplicado antigo */
      porK.set(k, ev);
    });
    const eventos = [];
    for (const a of lista) {
      const ev = porK.get(a.k);
      porK.delete(a.k);
      const queroEvento = a.d && a.r !== 'Adiada';       /* sem data ou adiada: não fica na agenda */
      if (!queroEvento) { if (ev) await apagarEvento(c, sa, ev.id); continue; }
      const corpo = montarEvento(c, proc, a);
      let res;
      if (ev) {
        res = mesmoEvento(ev, corpo) ? ev : (await gcal(c, sa, 'PUT', '/events/' + encodeURIComponent(ev.id), { corpo })).data;
      } else {
        res = (await gcal(c, sa, 'POST', '/events', { corpo })).data;
      }
      eventos.push({ k: a.k, id: res.id, link: res.htmlLink || '' });
    }
    for (const ev of porK.values()) await apagarEvento(c, sa, ev.id);   /* audiência removida do processo */
    return { ok: true, eventos };
  });
}

async function remover(c, sa, body) {
  const id = String((body && body.processo) || '');
  if (!/^[\w-]{1,64}$/.test(id)) throw new Erro(400, 'Processo inválido.');
  return emFila('p:' + id, async () => {
    const existentes = await listarEventos(c, sa, id);
    for (const ev of existentes) await apagarEvento(c, sa, ev.id);
    return { ok: true, removidos: existentes.length };
  });
}

async function testar(c, sa) {
  await gcal(c, sa, 'GET', '/events', { query: { maxResults: '1' } });
  return { ok: true, conta: sa.client_email, agenda: c.calendarId };
}

/* ------------------------------------------------------------------ HTTP */
function cors(res) {
  if (res.getHeader && res.getHeader('Access-Control-Allow-Origin')) return;   /* o CORS do servidor já cuidou */
  res.setHeader('Access-Control-Allow-Origin', process.env.CORS_ORIGIN || '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
}
function responder(res, status, json) {
  cors(res);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(json));
}
async function lerCorpo(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body) { try { return JSON.parse(req.body); } catch (e) { throw new Erro(400, 'Corpo da requisição inválido.'); } }
  const partes = [];
  let tam = 0;
  for await (const p of req) { tam += p.length; if (tam > 200000) throw new Erro(400, 'Requisição grande demais.'); partes.push(p); }
  if (!partes.length) return {};
  try { return JSON.parse(Buffer.concat(partes).toString('utf8')); } catch (e) { throw new Erro(400, 'Corpo da requisição inválido.'); }
}

async function tratar(rota, req, res, opts = {}) {
  try {
    const c = config();
    await (opts.autorizar ? opts.autorizar(req) : autenticar(req, c));
    const sa = contaServico(c);
    if (!sa || !c.calendarId) {
      throw new Erro(503, 'Google Agenda ainda não configurado no servidor: defina GOOGLE_SA_JSON_BASE64 e GOOGLE_CALENDAR_ID.');
    }
    const corpo = await lerCorpo(req);
    const out = rota === 'sincronizar' ? await sincronizar(c, sa, corpo)
      : rota === 'remover' ? await remover(c, sa, corpo)
      : await testar(c, sa);
    responder(res, 200, out);
  } catch (e) {
    if (e instanceof Erro) return responder(res, e.status, { ok: false, erro: e.message });
    console.error('[agenda-google]', e && e.message);
    responder(res, 500, { ok: false, erro: 'Erro inesperado no servidor ao falar com o Google Agenda.' });
  }
}

function registrar(app, opts = {}) {
  const base = opts.prefixo || '/agenda';
  ['sincronizar', 'remover', 'testar'].forEach(rota => {
    app.options(base + '/' + rota, (req, res) => { cors(res); res.statusCode = 204; res.end(); });
    app.post(base + '/' + rota, (req, res) => tratar(rota, req, res, opts));
  });
}
const handler = (rota, opts) => (req, res) => tratar(rota, req, res, opts);

module.exports = { registrar, handler, montarEvento, validarSincronizar, config };
