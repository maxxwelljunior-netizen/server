'use strict';
/*
  AXIS — texto da divulgação de vagas por IA (rota /divulgacao/texto).
  Recebe os dados da vaga (cargo, turno, horário, escala, região, requisitos, benefícios e o link do portal)
  e devolve uma chamada curta para a arte e a legenda pronta para o status do WhatsApp.
  Usa a mesma ANTHROPIC_API_KEY do Radar de licitações e da folha. Só RH, diretoria e administradores chamam.

  Integração no server.js (2 linhas):
    const DIV = require('./divulgacao')({ E: E, autorizar: autorizar });
    ... no roteamento:  rota.indexOf('/divulgacao/') === 0 ? DIV.rota(req, rota, t) : ...
*/
const PERFIS = ['rh', 'diretor', 'administrador', 'admin'];
const SISTEMA = 'Você escreve anúncios de vagas de emprego para o status do WhatsApp de uma empresa de terceirização de serviços (vigilância, portaria, recepção, limpeza). ' +
  'Escreva em português do Brasil, frases curtas, linguagem simples e respeitosa, que um candidato entenda pelo celular. ' +
  'Regras obrigatórias: use SOMENTE os dados informados; não invente salário, benefícios, requisitos, endereço nem nome de cliente. ' +
  'Nunca inclua critérios discriminatórios (idade, sexo, gênero, aparência, cor, estado civil, gravidez, religião, deficiência, origem) e não os sugira. ' +
  'Não cite o nome do cliente nem o endereço exato do posto: fale só da região. ' +
  'Responda APENAS com um JSON válido, sem texto antes ou depois, no formato {"chamada": "...", "legenda": "..."}. ' +
  '"chamada": no máximo 70 caracteres, convidativa, sem emoji, sem repetir o nome do cargo. ' +
  '"legenda": texto para o WhatsApp com no máximo 650 caracteres, pode usar *negrito* e alguns emojis, nesta ordem: título com o cargo; turno, horário e escala; ' +
  'região (para quem mora perto); requisitos em tópicos com •; benefícios se houver; e no fim a linha "👉 Candidate-se: LINK" usando o link exatamente como recebido.';

module.exports = function ({ E, autorizar }) {
  const limpa = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n || 200);
  const lista = (a, n) => (Array.isArray(a) ? a : []).map(x => limpa(x, 120)).filter(Boolean).slice(0, n || 10);

  function jsonDe(t) {
    const s = String(t || ''), i = s.indexOf('{'), f = s.lastIndexOf('}');
    if (i < 0 || f <= i) return null;
    try { return JSON.parse(s.slice(i, f + 1)); } catch (e) { return null; }
  }

  async function texto(d) {
    const key = E.ANTHROPIC_API_KEY;
    if (!key) throw { status: 500, erro: 'ANTHROPIC_API_KEY não está configurada no servidor.' };
    const v = {
      cargo: limpa(d.cargo, 80), quantidade: parseInt(d.quantidade, 10) || 1, turno: limpa(d.turno, 30), horario: limpa(d.horario, 40),
      escala: limpa(d.escala, 30), regiao: limpa(d.regiao, 80), cidade: limpa(d.cidade, 60), uf: limpa(d.uf, 2),
      requisitos: lista(d.requisitos, 10), beneficios: lista(d.beneficios, 8), salario: limpa(d.salario, 60), link: limpa(d.link, 300)
    };
    if (v.cargo.length < 3) throw { status: 400, erro: 'Informe o cargo da vaga.' };
    let r;
    try {
      r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', signal: AbortSignal.timeout(60000),
        headers: { 'content-type': 'application/json', 'x-api-key': String(key).trim(), 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: E.ANTHROPIC_MODEL || 'claude-sonnet-5-5', max_tokens: 1200, system: SISTEMA,
          messages: [{ role: 'user', content: 'Dados da vaga (JSON):\n' + JSON.stringify(v, null, 1) }] }) });
    } catch (e) { throw { status: 502, erro: 'A IA não respondeu a tempo. Tente de novo.' }; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw { status: 502, erro: 'Erro da IA: ' + ((j.error && j.error.message) || r.status) };
    const out = jsonDe((j.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n'));
    if (!out || !out.legenda) throw { status: 502, erro: 'A IA respondeu fora do formato. Tente de novo.' };
    let chamada = limpa(out.chamada, 90), legenda = String(out.legenda).trim().slice(0, 1200);
    if (v.link && legenda.indexOf(v.link) < 0) legenda += '\n\n👉 Candidate-se: ' + v.link;   /* o link nunca pode faltar */
    return { ok: true, chamada: chamada, legenda: legenda };
  }

  async function rota(req, url, corpo) {
    await autorizar(req, PERFIS);
    let d = {}; try { d = JSON.parse(corpo || '{}'); } catch (e) { throw { status: 400, erro: 'Corpo da requisição inválido.' }; }
    if (url === '/divulgacao/texto') return texto(d);
    throw { status: 404, erro: 'Rota não encontrada.' };
  }
  return { rota, _t: { jsonDe } };
};
