'use strict';
/*
  AXIS — cadastro de usuários e permissões (rotas /usuarios/*).
  Cria o login no Supabase Auth e a linha em public.usuarios. Só diretor, administrador e admin usam.
  Precisa no servidor: SUPABASE_URL e SUPABASE_SERVICE_KEY (chave service_role; nunca no HTML).
  permissoes: {"pessoas":"editar", ..., "_telas":{"pessoas":{"crach":"editar","sup":"editar"}}}
  foto: imagem em data URL (JPEG/PNG/WebP, até ~300 KB), gravada em usuarios.foto.
*/
const crypto = require('crypto');
const ADMIN = ['diretor', 'administrador', 'admin'];
const NIVEIS = ['nenhum', 'ver', 'editar'];
const MODULOS = ['inteligencia', 'cadastros', 'comercial', 'licitacoes', 'contratos', 'pessoas', 'recrutamento', 'operacional', 'financeiro', 'fiscal', 'suprimentos', 'veiculos', 'juridico', 'administracao'];
const PERFIS = ['diretor', 'administrador', 'financeiro', 'rh', 'operacional', 'supervisor', 'comercial', 'juridico', 'conselho', 'personalizado'];
const FOTO_MAX = 300000;

module.exports = function ({ E }) {
  const URL = String(E.SUPABASE_URL || '').replace(/\/$/, ''), SK = E.SUPABASE_SERVICE_KEY;
  async function api(path, opt) {
    if (!SK) throw { status: 500, erro: 'SUPABASE_SERVICE_KEY não está configurada no servidor (Supabase > Settings > API > service_role).' };
    const r = await fetch(URL + path, Object.assign({}, opt, { headers: Object.assign({ apikey: SK, Authorization: 'Bearer ' + SK, 'Content-Type': 'application/json', Prefer: 'return=representation' }, (opt && opt.headers) || {}) }));
    const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch (e) { j = t; }
    return { ok: r.ok, status: r.status, j };
  }
  async function chamador(req) {
    const tk = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!tk) throw { status: 401, erro: 'Faça login no sistema.' };
    const u = await fetch(URL + '/auth/v1/user', { headers: { apikey: E.SUPABASE_ANON_KEY || SK, Authorization: 'Bearer ' + tk } });
    if (!u.ok) throw { status: 401, erro: 'Sessão inválida. Entre novamente.' };
    const au = await u.json();
    const q = await api('/rest/v1/usuarios?select=*&or=(id.eq.' + encodeURIComponent(au.id) + ',email.ilike.' + encodeURIComponent(au.email || '-') + ')');
    const me = (q.j || [])[0];
    if (!me || me.ativo === false || ADMIN.indexOf(String(me.perfil || '').toLowerCase()) < 0) throw { status: 403, erro: 'Só diretoria e administradores gerenciam usuários.' };
    return { id: au.id, email: au.email, nome: me.nome || au.email };
  }
  function senha() { const a = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'; let s = ''; const b = crypto.randomBytes(10); for (let i = 0; i < 10; i++) s += a[b[i] % a.length]; return s + '#' + (10 + crypto.randomBytes(1)[0] % 90); }
  /* módulos + telas; o nível de um módulo com telas escolhidas é o maior nível entre elas */
  function limpaPerm(p) {
    const o = {}; p = p || {};
    Object.keys(p).forEach(k => { if (MODULOS.indexOf(k) >= 0 && NIVEIS.indexOf(p[k]) >= 0) o[k] = p[k]; });
    const t = p._telas, tl = {};
    if (t && typeof t === 'object' && !Array.isArray(t)) Object.keys(t).forEach(m => {
      if (MODULOS.indexOf(m) < 0 || !t[m] || typeof t[m] !== 'object') return;
      const s = {}; let mx = 0;
      Object.keys(t[m]).slice(0, 60).forEach(v => { const n = t[m][v]; if (/^[a-z0-9_]{1,30}$/.test(v) && NIVEIS.indexOf(n) >= 0) { s[v] = n; mx = Math.max(mx, NIVEIS.indexOf(n)); } });
      if (Object.keys(s).length && mx > 0) { tl[m] = s; o[m] = NIVEIS[mx]; }
    });
    if (Object.keys(tl).length) o._telas = tl;
    return o;
  }
  function limpaEmp(a) { return Array.isArray(a) ? a.filter(x => typeof x === 'string' && x.length < 60).slice(0, 10) : []; }
  function limpaFoto(f) {
    if (f == null || f === '') return null;
    if (typeof f !== 'string' || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(f)) throw { status: 400, erro: 'Foto inválida. Use uma imagem JPG ou PNG.' };
    if (f.length > FOTO_MAX) throw { status: 400, erro: 'A foto ficou grande demais. Use uma imagem menor.' };
    return f;
  }
  async function todosAuth() {
    const out = []; for (let pg = 1; pg < 20; pg++) { const r = await api('/auth/v1/admin/users?per_page=200&page=' + pg); const l = (r.j && r.j.users) || []; out.push.apply(out, l); if (l.length < 200) break; } return out;
  }
  function semColunaFoto(r) { return !r.ok && /foto/.test(JSON.stringify(r.j || '')); }

  async function listar() {
    const q = await api('/rest/v1/usuarios?select=*&order=nome.asc');
    if (!q.ok) throw { status: 500, erro: 'Não consegui ler a tabela usuarios: ' + JSON.stringify(q.j).slice(0, 200) };
    const au = await todosAuth(), porId = {}, porEmail = {};
    au.forEach(a => { porId[a.id] = a; if (a.email) porEmail[a.email.toLowerCase()] = a; });
    return { ok: true, usuarios: (q.j || []).map(u => { const a = porId[u.id] || porEmail[String(u.email || '').toLowerCase()] || {};
      return { id: u.id, nome: u.nome, email: u.email, perfil: u.perfil, ativo: u.ativo !== false, permissoes: u.permissoes || {}, empresas: u.empresas || [], foto: u.foto || null, ultimo_acesso: a.last_sign_in_at || null, criado_em: u.criado_em || a.created_at || null, login: !!a.id, trocar_senha: !!(a.user_metadata && a.user_metadata.trocar_senha) }; }) };
  }
  async function criar(d, eu) {
    const email = String(d.email || '').trim().toLowerCase(), nome = String(d.nome || '').trim(), perfil = String(d.perfil || '').toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw { status: 400, erro: 'E-mail inválido.' };
    if (nome.length < 3) throw { status: 400, erro: 'Informe o nome.' };
    if (PERFIS.indexOf(perfil) < 0) throw { status: 400, erro: 'Perfil inválido.' };
    const foto = limpaFoto(d.foto);
    const ja = await api('/rest/v1/usuarios?select=id&email=ilike.' + encodeURIComponent(email));
    if ((ja.j || []).length) throw { status: 400, erro: 'Já existe um usuário com este e-mail.' };
    const pw = senha();
    let r = await api('/auth/v1/admin/users', { method: 'POST', body: JSON.stringify({ email, password: pw, email_confirm: true, user_metadata: { nome, trocar_senha: true } }) });
    let id = r.j && (r.j.id || (r.j.user && r.j.user.id));
    if (!r.ok) {
      const a = (await todosAuth()).find(x => String(x.email || '').toLowerCase() === email);   /* login já existia (ex.: criado à mão): reaproveita */
      if (!a) throw { status: 400, erro: 'O Supabase recusou o login: ' + ((r.j && (r.j.msg || r.j.message || r.j.error_description)) || r.status) };
      id = a.id; await api('/auth/v1/admin/users/' + id, { method: 'PUT', body: JSON.stringify({ password: pw, ban_duration: 'none', user_metadata: { nome, trocar_senha: true } }) });
    }
    const linha = { id, nome, email, perfil, ativo: true, permissoes: limpaPerm(d.permissoes), empresas: limpaEmp(d.empresas), atualizado_por: eu.nome };
    if (foto) linha.foto = foto;
    const ins = await api('/rest/v1/usuarios', { method: 'POST', body: JSON.stringify(linha) });
    if (semColunaFoto(ins)) throw { status: 500, erro: 'Login criado, mas a tabela usuarios ainda não tem a coluna da foto. Rode o axis-supabase-usuarios.sql novo e salve de novo.' };
    if (!ins.ok) throw { status: 500, erro: 'Login criado, mas não consegui gravar em usuarios: ' + JSON.stringify(ins.j).slice(0, 200) + '. Rode o arquivo axis-supabase-usuarios.sql.' };
    return { ok: true, id, senha: pw };
  }
  async function atualizar(d, eu) {
    if (!d.id) throw { status: 400, erro: 'Usuário não informado.' };
    const perfil = String(d.perfil || '').toLowerCase();
    if (d.perfil != null && PERFIS.indexOf(perfil) < 0) throw { status: 400, erro: 'Perfil inválido.' };
    if (d.id === eu.id && (d.ativo === false || (d.perfil != null && ADMIN.indexOf(perfil) < 0))) throw { status: 400, erro: 'Você não pode tirar o seu próprio acesso de administrador nem se desativar.' };
    const up = { atualizado_em: new Date().toISOString(), atualizado_por: eu.nome };
    if (d.nome != null) up.nome = String(d.nome).trim();
    if (d.perfil != null) up.perfil = perfil;
    if (d.ativo != null) up.ativo = !!d.ativo;
    if (d.permissoes != null) up.permissoes = limpaPerm(d.permissoes);
    if (d.empresas != null) up.empresas = limpaEmp(d.empresas);
    if (d.foto !== undefined) up.foto = limpaFoto(d.foto);
    const r = await api('/rest/v1/usuarios?id=eq.' + encodeURIComponent(d.id), { method: 'PATCH', body: JSON.stringify(up) });
    if (semColunaFoto(r)) throw { status: 500, erro: 'A tabela usuarios ainda não tem a coluna da foto. Rode o axis-supabase-usuarios.sql novo no Supabase.' };
    if (!r.ok) throw { status: 500, erro: 'Não consegui salvar: ' + JSON.stringify(r.j).slice(0, 200) };
    if (d.ativo != null) await api('/auth/v1/admin/users/' + d.id, { method: 'PUT', body: JSON.stringify({ ban_duration: d.ativo ? 'none' : '876000h' }) });
    return { ok: true };
  }
  async function novaSenha(d) {
    if (!d.id) throw { status: 400, erro: 'Usuário não informado.' };
    const pw = senha(), r = await api('/auth/v1/admin/users/' + d.id, { method: 'PUT', body: JSON.stringify({ password: pw, user_metadata: { trocar_senha: true } }) });
    if (!r.ok) throw { status: 400, erro: 'Não consegui trocar a senha: ' + ((r.j && (r.j.msg || r.j.message)) || r.status) };
    return { ok: true, senha: pw };
  }
  async function rota(req, url, corpo) {
    const eu = await chamador(req), d = JSON.parse(corpo || '{}');
    if (url === '/usuarios/listar') return listar();
    if (url === '/usuarios/criar') return criar(d, eu);
    if (url === '/usuarios/atualizar') return atualizar(d, eu);
    if (url === '/usuarios/senha') return novaSenha(d);
    throw { status: 404, erro: 'Rota não encontrada.' };
  }
  return { rota, MODULOS, PERFIS };
};
