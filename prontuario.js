'use strict';
/*
  AXIS — prontuário do funcionário (rotas /prontuario/*).

  1) Página do funcionário (meus-documentos.html), sem login no AXIS:
       /prontuario/entrar   {cpf, nasc}                       -> confere CPF + data de nascimento no cadastro e devolve um passe de 40 min
       /prontuario/enviar   {passe, tipo, nome, mime, arquivo}  -> guarda o arquivo no bucket "prontuario" e cria o registro no prontuário
  2) Robô da rede (agente-rede.ps1, no computador da empresa), com o cabeçalho X-Agente-Token:
       /prontuario/agente/pendentes                            -> documentos que ainda não foram copiados para a rede, com link de 15 min
       /prontuario/agente/marcar    {id, ok, caminho, erro}    -> grava se a cópia deu certo

  Variáveis no servidor: SUPABASE_URL, SUPABASE_SERVICE_KEY (as mesmas dos usuários) e
  PRONT_AGENTE_TOKEN (senha longa do robô; a mesma do config.json do robô).
  O arquivo nunca passa pelo HTML do AXIS com a chave de serviço: só o servidor grava em nome do funcionário.
*/
const crypto = require('crypto');
const BUCKET = 'prontuario';
const MAX_ARQ = 10 * 1024 * 1024;
const PASTA_FUNC = 'Documentos Admissionais';
const TIPOS_FUNC = ['RG', 'CPF', 'CNH', 'Comprovante de residência', 'Certidão de nascimento ou casamento', 'Título de eleitor', 'Certificado de reservista',
  'Carteira de trabalho', 'PIS / NIS', 'Carteira de vacinação', 'CNV (vigilante)', 'Certificado de curso', 'Documento de dependente', 'Foto 3x4', 'Outro documento pessoal'];
const MIME = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };

module.exports = function ({ E }) {
  const URL = String(E.SUPABASE_URL || '').replace(/\/$/, ''), SK = E.SUPABASE_SERVICE_KEY;
  const SEG = E.PRONT_SEGREDO || crypto.createHash('sha256').update('axis-prontuario|' + (SK || '')).digest('hex');
  const dg = s => String(s == null ? '' : s).replace(/\D/g, '');
  const limpa = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n || 200);

  async function api(path, opt) {
    if (!SK) throw { status: 500, erro: 'SUPABASE_SERVICE_KEY não está configurada no servidor.' };
    const r = await fetch(URL + path, Object.assign({}, opt, { headers: Object.assign({ apikey: SK, Authorization: 'Bearer ' + SK, 'Content-Type': 'application/json', Prefer: 'return=representation' }, (opt && opt.headers) || {}) }));
    const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch (e) { j = t; }
    if (!r.ok) { console.error('[prontuário]', path.split('?')[0], r.status, t.slice(0, 300)); throw { status: 502, erro: 'Falha ao falar com o banco do AXIS.' }; }
    return j;
  }
  /* chave da empresa para o robô escolher a pasta da rede */
  function chaveEmp(x) { x = String(x || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase(); return /D\s*&\s*F/.test(x) ? 'DF' : /PROSPERUS/.test(x) ? 'PROSPERUS' : x.replace(/[^A-Z0-9]+/g, ' ').trim(); }
  function isoData(v) { v = String(v || '').trim(); let m = v.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return m[0]; m = v.match(/^(\d{2})\/(\d{2})\/(\d{4})$/); return m ? m[3] + '-' + m[2] + '-' + m[1] : ''; }
  function nascDe(f) { return isoData(f.dtNasc || f.nasc || f.dataNasc || f.nascimento || ''); }

  /* freio contra quem tenta adivinhar CPF e data: 8 erros em 15 min bloqueia o IP e o CPF */
  const TENT = {};
  function ipDe(req) { return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(); }
  function freio(k) { const x = TENT[k]; if (x && x.ate > Date.now() && x.n >= 8) throw { status: 429, erro: 'Muitas tentativas. Espere 15 minutos e tente de novo.' }; }
  function errou(k) { const t = Date.now(), x = TENT[k] && TENT[k].ate > t ? TENT[k] : { n: 0, ate: t + 15 * 60e3 }; x.n++; TENT[k] = x; }
  setInterval(() => { const t = Date.now(); Object.keys(TENT).forEach(k => { if (TENT[k].ate < t) delete TENT[k]; }); }, 10 * 60e3).unref();

  function passe(fid) { const b = fid + '.' + (Date.now() + 40 * 60e3); return b + '.' + crypto.createHmac('sha256', SEG).update(b).digest('base64url'); }
  function confere(tk) {
    const p = String(tk || '').split('.'), sai = { status: 401, erro: 'Sua sessão expirou. Entre de novo com CPF e data de nascimento.' };
    if (p.length !== 3) throw sai;
    const h = crypto.createHmac('sha256', SEG).update(p[0] + '.' + p[1]).digest('base64url');
    if (h.length !== p[2].length || !crypto.timingSafeEqual(Buffer.from(h), Buffer.from(p[2])) || +p[1] < Date.now()) throw sai;
    return p[0];
  }
  async function funcPorId(id) { const r = await api('/rest/v1/registros?colecao=eq.func&id=eq.' + encodeURIComponent(id) + '&select=id,dados'); return r && r[0] ? Object.assign({ id: r[0].id }, r[0].dados) : null; }
  async function funcPorCpf(cpf) {
    const c = dg(cpf).padStart(11, '0'), s = c.replace(/^0+/, '');
    const r = await api('/rest/v1/registros?colecao=eq.func&select=id,dados&or=(dados->>cpf.eq.' + c + ',dados->>cpf.eq.' + s + ')');
    const l = (r || []).map(x => Object.assign({ id: x.id }, x.dados));
    return l.sort((a, b) => (a.dtDesl ? 1 : 0) - (b.dtDesl ? 1 : 0) || String(b.dtAdm || '').localeCompare(String(a.dtAdm || '')))[0] || null;
  }
  function primeiro(n) { const p = String(n || '').trim().split(/\s+/)[0] || ''; return p.charAt(0).toUpperCase() + p.slice(1).toLowerCase(); }

  async function entrar(req, d) {
    const ip = ipDe(req), cpf = dg(d.cpf), nasc = isoData(d.nasc);
    if (cpf.length !== 11 || !nasc) throw { status: 400, erro: 'Informe o CPF e a data de nascimento.' };
    freio('ip:' + ip); freio('cpf:' + cpf);
    const f = await funcPorCpf(cpf);
    if (!f || nascDe(f) !== nasc) { errou('ip:' + ip); errou('cpf:' + cpf); throw { status: 401, erro: 'Não encontramos um funcionário com esse CPF e essa data de nascimento. Confira os dados ou fale com o RH.' }; }
    const env = await api('/rest/v1/registros?colecao=eq.prontuario&dados->>fid=eq.' + encodeURIComponent(f.id) + '&dados->>origem=eq.funcionario&select=dados&order=atualizado_em.desc&limit=30');
    return { ok: true, nome: primeiro(f.nome), passe: passe(f.id), tipos: TIPOS_FUNC,
      enviados: (env || []).map(x => ({ tipo: x.dados.tipo, em: x.dados.em, arquivo: (x.dados.arquivo || {}).nome })) };
  }

  function confereConteudo(buf, mime) {
    const h = buf.slice(0, 12);
    const ok = mime === 'application/pdf' ? h.slice(0, 4).toString() === '%PDF'
      : mime === 'image/jpeg' ? h[0] === 0xff && h[1] === 0xd8
      : mime === 'image/png' ? h.slice(0, 4).toString('hex') === '89504e47'
      : mime === 'image/webp' ? h.slice(0, 4).toString() === 'RIFF' && h.slice(8, 12).toString() === 'WEBP' : false;
    if (!ok) throw { status: 400, erro: 'O arquivo não é uma foto (JPG ou PNG) nem um PDF válido.' };
  }
  async function guardaArquivo(path, buf, mime) {
    const r = await fetch(URL + '/storage/v1/object/' + BUCKET + '/' + path.split('/').map(encodeURIComponent).join('/'), { method: 'POST',
      headers: { apikey: SK, Authorization: 'Bearer ' + SK, 'Content-Type': mime, 'x-upsert': 'false' }, body: buf });
    if (!r.ok) { console.error('[prontuário] upload', r.status, (await r.text()).slice(0, 300)); throw { status: 502, erro: 'Não foi possível guardar o arquivo. Tente de novo.' }; }
  }
  function nomeArq(s) { return String(s || 'documento').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w.\- ]+/g, '').replace(/\s+/g, '_').slice(0, 80) || 'documento'; }

  async function enviar(req, d) {
    const fid = confere(d.passe), mime = String(d.mime || '').toLowerCase(), ext = MIME[mime];
    if (!ext) throw { status: 400, erro: 'Envie foto (JPG ou PNG) ou PDF.' };
    const tipo = TIPOS_FUNC.indexOf(d.tipo) >= 0 ? d.tipo : 'Outro documento pessoal';
    const buf = Buffer.from(String(d.arquivo || ''), 'base64');
    if (!buf.length) throw { status: 400, erro: 'Arquivo vazio.' };
    if (buf.length > MAX_ARQ) throw { status: 413, erro: 'Arquivo maior que 10 MB. Tire a foto de novo ou envie um PDF menor.' };
    confereConteudo(buf, mime);
    const f = await funcPorId(fid);
    if (!f) throw { status: 404, erro: 'Cadastro não encontrado. Fale com o RH.' };
    const path = fid + '/' + crypto.randomUUID() + '.' + ext, agora = new Date().toISOString();
    await guardaArquivo(path, buf, mime);
    const obs = limpa(d.obs, 300), parte = limpa(d.parte, 20);
    await api('/rest/v1/registros', { method: 'POST', body: JSON.stringify({ colecao: 'prontuario', dados: {
      fid: fid, func_nome: f.nome || '', re: f.matricula || '', emp: f.emp || '', pasta: PASTA_FUNC, tipo: tipo,
      descricao: tipo + (parte ? ' (' + parte + ')' : '') + (obs ? ' · ' + obs : ''), data_doc: agora.slice(0, 10), origem: 'funcionario', por: 'O próprio funcionário (envio pelo celular)', em: agora,
      arquivo: { path: path, nome: nomeArq(tipo + (parte ? ' ' + parte : '')) + '.' + ext, mime: mime, tamanho: buf.length },
      rede: { status: 'pendente', tentativas: 0 } } }) });
    return { ok: true };
  }

  /* ---------- robô da rede ---------- */
  function agenteOk(req) {
    const tk = String(req.headers['x-agente-token'] || ''), certo = String(E.PRONT_AGENTE_TOKEN || '');
    if (certo.length < 24) throw { status: 500, erro: 'PRONT_AGENTE_TOKEN não está configurado no servidor (mínimo 24 caracteres).' };
    const a = crypto.createHash('sha256').update(tk).digest(), b = crypto.createHash('sha256').update(certo).digest();
    if (!crypto.timingSafeEqual(a, b)) throw { status: 401, erro: 'Token do robô inválido.' };
  }
  async function pendentes(req, d) {
    agenteOk(req);
    const agora = new Date().toISOString();
    await api('/rest/v1/registros?on_conflict=colecao,id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({ colecao: 'prontcfg', id: 'agente', dados: { visto_em: agora, maquina: limpa(d.maquina, 60), versao: limpa(d.versao, 20), raiz: limpa(d.raiz, 200) }, atualizado_em: agora }) });
    const l = (await api('/rest/v1/registros?colecao=eq.prontuario&select=id,dados&or=(dados->rede->>status.eq.pendente,dados->rede->>status.eq.erro)&order=atualizado_em.asc&limit=60') || [])
      .filter(x => { const g = x.dados || {}, rd = g.rede || {}; return !!(g.arquivo && g.arquivo.path) && (rd.status === 'pendente' || (rd.status === 'erro' && (+rd.tentativas || 0) < 10)); })
      .slice(0, 20);
    if (!l.length) return { ok: true, itens: [] };
    const fids = Array.from(new Set(l.map(x => x.dados.fid))).filter(Boolean);
    const fs = fids.length ? await api('/rest/v1/registros?colecao=eq.func&select=id,dados&id=in.(' + fids.map(encodeURIComponent).join(',') + ')') : [];
    const F = {}; (fs || []).forEach(x => { F[x.id] = x.dados || {}; });
    const itens = [];
    for (const x of l) {
      const g = x.dados, f = F[g.fid] || {};
      const s = await fetch(URL + '/storage/v1/object/sign/' + BUCKET + '/' + g.arquivo.path.split('/').map(encodeURIComponent).join('/'), { method: 'POST',
        headers: { apikey: SK, Authorization: 'Bearer ' + SK, 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: 900 }) });
      const sj = await s.json().catch(() => ({}));
      if (!s.ok || !(sj.signedURL || sj.signedUrl)) { console.error('[prontuário] link', s.status, JSON.stringify(sj).slice(0, 200)); continue; }
      itens.push({ id: x.id, fid: g.fid, nome: f.nome || g.func_nome || '', re: dg(f.matricula || g.re), emp: chaveEmp(f.emp || g.emp), desligado: !!f.dtDesl,
        pasta: g.pasta || 'Diversos', tipo: g.tipo || '', descricao: g.descricao || '', data: g.data_doc || String(g.em || '').slice(0, 10),
        ext: ((String(g.arquivo.nome || '').match(/\.([a-z0-9]{2,5})$/i) || [])[1] || MIME[g.arquivo.mime] || 'pdf').toLowerCase(),
        url: URL + '/storage/v1' + (sj.signedURL || sj.signedUrl) });
    }
    return { ok: true, itens: itens };
  }
  async function marcar(req, d) {
    agenteOk(req);
    const id = String(d.id || '');
    const r = await api('/rest/v1/registros?colecao=eq.prontuario&id=eq.' + encodeURIComponent(id) + '&select=id,dados');
    if (!r || !r[0]) throw { status: 404, erro: 'Documento não encontrado.' };
    const g = r[0].dados || {}, ant = g.rede || {}, agora = new Date().toISOString();
    g.rede = d.ok ? { status: 'copiado', caminho: limpa(d.caminho, 400), em: agora, tentativas: +ant.tentativas || 0 }
      : { status: 'erro', erro: limpa(d.erro, 400), em: agora, tentativas: (+ant.tentativas || 0) + 1 };
    await api('/rest/v1/registros?colecao=eq.prontuario&id=eq.' + encodeURIComponent(id), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ dados: g, atualizado_em: agora }) });
    return { ok: true };
  }

  async function rota(req, url, corpo) {
    let d = {}; try { d = JSON.parse(corpo || '{}'); } catch (e) { throw { status: 400, erro: 'Corpo da requisição inválido.' }; }
    if (url === '/prontuario/entrar') return entrar(req, d);
    if (url === '/prontuario/enviar') return enviar(req, d);
    if (url === '/prontuario/agente/pendentes') return pendentes(req, d);
    if (url === '/prontuario/agente/marcar') return marcar(req, d);
    throw { status: 404, erro: 'Rota não encontrada.' };
  }
  return { rota: rota, TIPOS_FUNC: TIPOS_FUNC };
};
