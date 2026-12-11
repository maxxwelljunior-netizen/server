/* AXIS — rotas públicas e administrativas do Portal de Pré-Admissão (Trabalhe Conosco).
 *
 * Por que existe um servidor no meio: a chave de serviço do Supabase (service_role / sb_secret_...) nunca pode ir ao navegador.
 * Só este arquivo a usa, para três coisas:
 *   POST /api/recrutamento/ticket   -> confere o anti-robô (Cloudflare Turnstile) e emite o "ticket" de inscrição
 *   POST /api/recrutamento/otp      -> gera o código de 6 dígitos da etapa 2 e envia por WhatsApp ou e-mail
 *   POST /api/recrutamento/codigo   -> (RH) gera o código da etapa 2 e devolve o link wa.me para enviar pelo WhatsApp comum (sem provedor)
 *   POST /api/recrutamento/expurgo  -> (diretoria/admin) apaga arquivos e anonimiza candidatos com prazo de guarda vencido
 *
 * Variáveis de ambiente (as duas primeiras o servidor AXIS já usa):
 *   SUPABASE_URL, SUPABASE_SERVICE_KEY
 *   TURNSTILE_SECRET            chave secreta do Cloudflare Turnstile (sem ela o anti-robô é pulado — só aceitável em teste)
 *   WHATSAPP_WEBHOOK_URL        URL do seu provedor de WhatsApp (recebe POST {"to":"5592999990000","text":"..."})
 *   WHATSAPP_WEBHOOK_TOKEN      (opcional) enviado como "Authorization: Bearer ..."
 *   RESEND_API_KEY, EMAIL_FROM  envio de e-mail pelo Resend (ex.: "AXIS RH <rh@seudominio.com.br>")
 *   PORTAL_URL                  endereço do portal (entra na mensagem do WhatsApp do RH)
 *   EMPRESA_NOME                nome que aparece na mensagem (padrão: AXIS)
 *   OTP_DEBUG=1                 só em teste: imprime o código no log do servidor quando não há provedor configurado
 *
 * Integração no server.js (ver README-recrutamento.md):
 *   const REC = require('./recrutamento')({ E, autorizar });
 *   ... dentro do roteamento:  rota.indexOf('/api/recrutamento/') === 0 ? REC.rota(req, rota, t) : ...
 */
module.exports = function (o) {
  const E = o.E, autorizar = o.autorizar;
  const EMPRESA = E.EMPRESA_NOME || 'AXIS';
  const SB = () => String(E.SUPABASE_URL || '').replace(/\/$/, '');
  const chave = () => String(E.SUPABASE_SERVICE_KEY || '').trim();
  const authH = () => { const k = chave(), h = { apikey: k }; if (k.startsWith('eyJ')) h.Authorization = 'Bearer ' + k; return h; };

  async function rpc(nome, args) {
    const r = await fetch(SB() + '/rest/v1/rpc/' + nome, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, authH()), body: JSON.stringify(args || {}) });
    const t = await r.text();
    if (!r.ok) throw new Error('Supabase ' + r.status + ': ' + t.slice(0, 200));
    try { return JSON.parse(t); } catch (e) { return t; }
  }

  /* limite simples por IP (memória do processo). O banco também limita; isto protege o próprio servidor e o custo de envio. */
  const baldes = new Map();
  function limite(chaveIp, max, janelaMs) {
    const agora = Date.now(); let b = baldes.get(chaveIp);
    if (!b || agora - b.t > janelaMs) b = { t: agora, n: 0 };
    b.n++; baldes.set(chaveIp, b);
    if (baldes.size > 5000) for (const [k, v] of baldes) if (agora - v.t > janelaMs) baldes.delete(k);
    return b.n <= max;
  }
  const ipDe = req => String((req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')).split(',')[0].trim();

  async function turnstileOk(token, ip) {
    if (!E.TURNSTILE_SECRET) { console.warn('[recrutamento] TURNSTILE_SECRET não configurada: anti-robô desligado.'); return true; }
    if (!token) return false;
    try {
      const f = new URLSearchParams({ secret: E.TURNSTILE_SECRET, response: String(token), remoteip: ip });
      const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: f });
      return !!(await r.json()).success;
    } catch (e) { console.error('[recrutamento] falha ao validar Turnstile', e.message); return false; }
  }

  const soDigitos = s => String(s || '').replace(/\D/g, '');
  async function enviarCodigo(canal, destino, codigo) {
    const texto = EMPRESA + ': seu código para enviar documentos é ' + codigo + '. Vale por 10 minutos. Não compartilhe com ninguém.';
    if (canal === 'email') {
      if (!E.RESEND_API_KEY || !E.EMAIL_FROM) return false;
      const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + E.RESEND_API_KEY },
        body: JSON.stringify({ from: E.EMAIL_FROM, to: [destino], subject: 'Seu código de verificação — ' + EMPRESA, text: texto }) });
      return r.ok;
    }
    if (!E.WHATSAPP_WEBHOOK_URL) return false;
    let to = soDigitos(destino); if (to.length <= 11) to = '55' + to;
    const h = { 'Content-Type': 'application/json' }; if (E.WHATSAPP_WEBHOOK_TOKEN) h.Authorization = 'Bearer ' + E.WHATSAPP_WEBHOOK_TOKEN;
    const r = await fetch(E.WHATSAPP_WEBHOOK_URL, { method: 'POST', headers: h, body: JSON.stringify({ to: to, text: texto }) });
    return r.ok;
  }

  async function ticket(req, d) {
    const ip = ipDe(req);
    if (!limite('t:' + ip, 20, 3600e3)) throw { status: 429, erro: 'Muitas tentativas. Tente novamente mais tarde.' };
    if (!(await turnstileOk(d.turnstile, ip))) throw { status: 400, erro: 'Não foi possível confirmar que você não é um robô. Tente de novo.' };
    return { ok: true, ticket: await rpc('rec_ticket_novo') };
  }

  async function otp(req, d) {
    const ip = ipDe(req), generico = { ok: true, generico: true };   /* a resposta é sempre a mesma: não revela se o protocolo existe */
    if (!limite('o:' + ip, 10, 3600e3)) throw { status: 429, erro: 'Muitas tentativas. Tente novamente mais tarde.' };
    if (!(await turnstileOk(d.turnstile, ip))) throw { status: 400, erro: 'Não foi possível confirmar que você não é um robô. Tente de novo.' };
    const prot = String(d.protocolo || '').trim().toUpperCase();
    if (!/^PA\d{2}-[A-Z0-9]{6}$/.test(prot)) return generico;
    const canal = d.canal === 'email' ? 'email' : 'whatsapp';
    try {
      const g = await rpc('rec_otp_gerar', { p_protocolo: prot, p_canal: canal });
      if (!g || !g.ok) return generico;
      const enviado = await enviarCodigo(g.canal, g.destino, g.codigo);
      if (!enviado && E.OTP_DEBUG === '1') console.log('[recrutamento][TESTE] código para ' + prot + ' (' + g.canal + '): ' + g.codigo);
      else if (!enviado) console.error('[recrutamento] provedor de ' + g.canal + ' não configurado ou falhou; código não entregue.');
    } catch (e) { console.error('[recrutamento] otp:', e.message); }
    return generico;
  }

  async function expurgo(req, d) {
    await autorizar(req, ['diretor', 'administrador', 'admin']);
    const lista = await rpc('rec_expurgo_listar');
    const candidatos = (lista && lista.candidatos) || [], arquivos = (lista && lista.arquivos) || [];
    if (d && d.simular) return { ok: true, simulacao: true, candidatos: candidatos.length, arquivos: arquivos.length };
    if (!candidatos.length) return { ok: true, candidatos: 0, arquivos: 0 };
    for (const bucket of ['rec-fotos', 'rec-docs']) {   /* apaga os arquivos ANTES de anonimizar o banco; se falhar, nada é anonimizado */
      for (let i = 0; i < arquivos.length; i += 100) {
        const r = await fetch(SB() + '/storage/v1/object/' + bucket, { method: 'DELETE', headers: Object.assign({ 'Content-Type': 'application/json' }, authH()), body: JSON.stringify({ prefixes: arquivos.slice(i, i + 100) }) });
        if (!r.ok) throw { status: 502, erro: 'Falha ao apagar arquivos (' + bucket + '). Nada foi anonimizado.' };
      }
    }
    const n = await rpc('rec_expurgar', { p_ids: candidatos });
    return { ok: true, candidatos: n, arquivos: arquivos.length };
  }

  /* Sem provedor de WhatsApp: o RH gera o código aqui e envia pelo WhatsApp comum (link wa.me). Vale 2 horas. */
  async function codigo(req, d) {
    await autorizar(req, ['rh', 'diretor', 'administrador', 'admin']);
    const prot = String(d.protocolo || '').trim().toUpperCase();
    if (!/^PA\d{2}-[A-Z0-9]{6}$/.test(prot)) throw { status: 400, erro: 'Protocolo inválido.' };
    const g = await rpc('rec_otp_gerar', { p_protocolo: prot, p_canal: 'whatsapp', p_validade_min: 120 });
    if (!g || !g.ok) throw { status: 409, erro: 'Não foi possível gerar o código: a candidatura precisa estar liberada para documentos (ou o limite de códigos foi atingido; aguarde 15 minutos).' };
    let to = soDigitos(g.destino); if (to.length && to.length <= 11) to = '55' + to;
    const link = E.PORTAL_URL ? String(E.PORTAL_URL).replace(/\/$/, '') + '/#/documentos' : '';
    const texto = 'Olá! Aqui é o RH da ' + EMPRESA + '. Para enviar seus documentos' + (link ? ' acesse ' + link : ' no portal Trabalhe Conosco') + ' e informe o protocolo ' + prot + ' e o código ' + g.codigo + '. O código vale por 2 horas. Não compartilhe com ninguém.';
    return { ok: true, codigo: g.codigo, telefone: to, texto: texto, wa: to ? 'https://wa.me/' + to + '?text=' + encodeURIComponent(texto) : '' };
  }

  async function rota(req, url, corpo) {
    let d = {}; try { d = JSON.parse(corpo || '{}'); } catch (e) { throw { status: 400, erro: 'Corpo da requisição inválido.' }; }
    if (!E.SUPABASE_URL || !chave()) throw { status: 500, erro: 'Servidor sem SUPABASE_URL/SUPABASE_SERVICE_KEY.' };
    if (url === '/api/recrutamento/ticket') return ticket(req, d);
    if (url === '/api/recrutamento/otp') return otp(req, d);
    if (url === '/api/recrutamento/expurgo') return expurgo(req, d);
    if (url === '/api/recrutamento/codigo') return codigo(req, d);
    throw { status: 404, erro: 'Rota não encontrada.' };
  }
  /* estado para o GET de saúde do servidor (nunca devolve segredos, só se estão configurados) */
  function config() {
    return { supabase: !!(E.SUPABASE_URL && chave()), turnstile: !!E.TURNSTILE_SECRET, whatsapp: !!E.WHATSAPP_WEBHOOK_URL, email: !!(E.RESEND_API_KEY && E.EMAIL_FROM), otp_debug: E.OTP_DEBUG === '1' };
  }
  return { rota: rota, config: config, _t: { limite: limite, turnstileOk: turnstileOk } };
};