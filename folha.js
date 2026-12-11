'use strict';
/*
  AXIS — Folha de pagamento: leitura dos relatórios do Domínio e do Datamace, e IA que explica a auditoria.

  Rotas (ligadas no server.js):
    POST /folha/ler  { pdf: '<base64>', nome: 'arquivo.pdf' }  → { ok, sistema, empresa, competencia, funcionarios: [...] }
    POST /folha/ia   { resumo: '<texto>' }                     → { ok, texto }

  A leitura usa o programa pdftotext (pacote poppler-utils) para extrair o texto mantendo as colunas.
  No servidor: apt-get install -y poppler-utils   (ou no Dockerfile/Nixpacks, veja o guia).
*/
const fs = require('fs'), os = require('os'), path = require('path'), { execFile } = require('child_process');

const NUM = '-?[\\d\\.]+,\\d{2}';
const num = s => (s === undefined || s === null || String(s).trim() === '') ? null : parseFloat(String(s).trim().replace(/\./g, '').replace(',', '.'));
const limpa = s => String(s || '').replace(/\s+/g, ' ').trim();

/* ---------------- texto do PDF ---------------- */
function pdfParaTexto(buf) {
  return new Promise((ok, falha) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axis-folha-')), arq = path.join(dir, 'f.pdf');
    fs.writeFileSync(arq, buf);
    execFile('pdftotext', ['-layout', '-enc', 'UTF-8', arq, '-'], { maxBuffer: 200 * 1024 * 1024, timeout: 120000 }, (e, out) => {
      fs.rm(dir, { recursive: true, force: true }, () => {});
      if (e) return falha(e.code === 'ENOENT' ? { status: 500, erro: 'O servidor não tem o pdftotext instalado (pacote poppler-utils). Veja o guia de instalação da folha.' } : { status: 400, erro: 'Não consegui ler o PDF: ' + e.message });
      ok(out);
    });
  });
}

/* ---------------- Domínio: "Extrato Mensal" ---------------- */
function lerDominio(texto) {
  const SITS = ['Licença maternidade', 'Acidente trabalho', 'Trabalhando', 'Demitido', 'Doença', 'Férias', 'Afastado', 'Aviso prévio', 'Licença sem vencimento'];
  const RUB = new RegExp('(\\d{1,4})\\s+(\\S.*?)\\s*(' + NUM + ')\\s+(' + NUM + ')\\s+([PD])\\b', 'g');
  const campo = (rot, ln) => { const m = new RegExp(rot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*(' + NUM + ')').exec(ln); return m ? num(m[1]) : null; };
  const bruto = texto.split(/\r?\n/), linhas = [];
  for (let i = 0; i < bruto.length; i++) {
    const ln = bruto[i];
    if (ln.startsWith('Empr.:') && ln.indexOf('Adm:') < 0 && i + 1 < bruto.length) { linhas.push(ln.replace(/\s+$/, '') + ' ' + bruto[i + 1].trim()); i++; }
    else linhas.push(ln);
  }
  let comp = null, empresa = null, servico = null, depto = null, atual = null, pend = null;
  const funcs = [];
  for (const ln of linhas) {
    if (ln.startsWith('Competência:') && !comp) comp = ln.split(':').slice(1).join(':').trim().split(/\s+/)[0];
    if (ln.startsWith('Empresa:') && !empresa) empresa = ln.split(':').slice(1).join(':').trim().replace(/\s{2,}.*/, '');
    if (ln.startsWith('Serviço:')) { const m = /Serviço:\s*(\d+)\s*-\s*(.*?)\s*-\s*CNPJ:\s*([\d./-]+)/.exec(ln); if (m) servico = { cod: +m[1], nome: m[2].trim(), cnpj: m[3] }; continue; }
    if (ln.startsWith('Departamento:')) { const m = /Departamento:\s*(\d+)\s*-\s*(.*)/.exec(ln); if (m) depto = { cod: +m[1], nome: m[2].trim() }; continue; }
    if (ln.startsWith('Empr.:')) {
      const m = /Empr\.:\s*(\d+)\s+(.*?)\s*Situação:(.*?)CPF:\s*([\d.-]+)\s+Adm:\s*([\d/]+)/.exec(ln);
      if (!m) continue;
      const sit = SITS.find(x => m[3].indexOf(x) >= 0) || m[3].trim();
      const nome = limpa(m[2] + ' ' + m[3].replace(sit, ' '));
      atual = { codigo: +m[1], nome, situacao: sit, cpf: m[4], admissao: m[5], servico, depto, rubricas: [], obs: [] };
      funcs.push(atual); pend = null; continue;
    }
    if (!atual || atual._fechado) continue;
    if (ln.startsWith('Vínculo:')) { const m = /Vínculo:\s*(.*?)\s{2,}/.exec(ln); atual.vinculo = m ? m[1].trim() : ''; atual.horas_mes = campo('Horas Mês:', ln); continue; }
    if (ln.startsWith('Cargo:')) { const m = /Cargo:\s*(\d+)\s+(.*?)\s{2,}C\.B\.O:\s*(\d+)/.exec(ln); if (m) { atual.cargo_cod = +m[1]; atual.cargo = m[2].trim(); atual.cbo = m[3]; } atual.salario = campo('Salário:', ln); continue; }
    if (ln.startsWith('ND:')) { atual.proventos = campo('Proventos:', ln); atual.descontos = campo('Descontos:', ln); atual.liquido = campo('Líquido:', ln); continue; }
    if (ln.startsWith('NF:')) { atual.base_inss = campo('Base INSS:', ln); atual.base_fgts = campo('Base FGTS:', ln); atual.valor_fgts = campo('Valor FGTS:', ln); atual.base_irrf = campo('Base IRRF:', ln); continue; }
    if (/^(DEMITIDO EM|AFASTADO|FÉRIAS)/.test(ln)) {
      atual.obs.push(ln.trim());
      const m = /DEMITIDO EM ([\d/]+) - MOTIVO (.*)/.exec(ln);
      if (m) { atual.demissao = m[1]; atual.motivo_demissao = m[2].trim(); }
      continue;
    }
    if (ln.startsWith('Empresa:') || ln.startsWith('Resumo por')) { if (atual.liquido !== undefined) atual._fechado = true; continue; }
    let resto = ln;
    if (pend) {
      const m = new RegExp('^\\s+(' + NUM + ')\\s+(' + NUM + ')\\s+([PD])\\b').exec(resto);
      if (m) { atual.rubricas.push({ cod: pend[0], desc: pend[1], ref: num(m[1]), valor: num(m[2]), tipo: m[3] }); resto = resto.slice(m[0].length); }
      pend = null;
    }
    RUB.lastIndex = 0; let m;
    while ((m = RUB.exec(resto))) atual.rubricas.push({ cod: +m[1], desc: limpa(m[2]), ref: num(m[3]), valor: num(m[4]), tipo: m[5] });
    const d = /(?:^|\s)(\d{1,4})\s+([A-ZÇÃÕÉÍÓÚÂÊ][A-ZÇÃÕÉÍÓÚÂÊ0-9 .\-/%ºª#]+?)\s*$/.exec(resto);
    if (d && !new RegExp(NUM + '\\s+[PD]\\s*$').test(resto)) pend = [+d[1], limpa(d[2])];
  }
  funcs.forEach(f => { delete f._fechado; });
  return { sistema: 'Domínio', empresa, competencia: comp, funcionarios: funcs };
}

/* ---------------- Datamace GIP: "FOLHA DE PAGAMENTO" ---------------- */
const CARGOS_DM = ['VIGILANTE FOLGUISTA', 'VIGILANTE PARCIAL', 'VIGILANTE VSPP', 'VIGILANTE', 'CONTROLADOR ACESSO', 'INSPETOR SEGURANCA', 'SUPERVISOR', 'AUX ADMINISTRATIVO', 'APRENDIZ EM ADMIN', 'ANAL DE FATURAMENTO'];
function lerDatamace(texto, dePara) {
  dePara = dePara || {};
  const RUB = new RegExp('(\\d{4}) (\\S.*?)\\s+(?:(' + NUM + ')\\s+)?(' + NUM + ')(?=\\s|$)', 'g');
  const linhas = texto.split(/\r?\n/);
  let empresa = null, comp = null, cliente = null, posto = null, atual = null, cols = null, ignorando = false;
  const funcs = [];
  for (let i = 0; i < linhas.length; i++) {
    const ln = linhas[i], s = ln.trim();
    if (!empresa && i > 0 && linhas[i - 1].indexOf('EMPREGADOR') >= 0) {
      const m = /^(\d{3})\s+(.*?)\s{2,}([\d./-]{18})\s+(\d{2}\/\d{4})/.exec(s);
      if (m) { empresa = m[2].trim(); comp = m[4]; }
    }
    if (s.startsWith('TOTAIS CLI/POS') || s.startsWith('T O T A I S')) { ignorando = true; atual = null; continue; }
    if (s.startsWith('Cliente') && s.indexOf('Posto') >= 0 && i + 1 < linhas.length) {
      const m = /(\d{5})\s*-\s*(.*?)\s{2,}(\d{5})\s*-\s*(.*?)(?:\s{2,}CNPJ:\s*([\d./-]+))?$/.exec(linhas[i + 1].trim());
      if (m) { cliente = { cod: +m[1], nome: m[2].trim() }; posto = { cod: +m[3], nome: m[4].trim(), cnpj: m[5] }; }
      continue;
    }
    const mh = /^(\d{8}-\d)\s+(.*?)\s{2,}(.*?)\s{2,}(\d{3}\.\d{3}\.\d{3}-\d{2})/.exec(s) || /^(\d{8}-\d)\s+(.*?)()\s{2,}(\d{3}\.\d{3}\.\d{3}-\d{2})/.exec(s);
    if (mh) {
      ignorando = false;
      if (atual && atual.registro === mh[1]) continue;
      atual = { registro: mh[1], codigo: parseInt(mh[1], 10), nome: limpa(mh[2]), cargo: limpa(mh[3]), cpf: mh[4],
        servico: { cod: cliente && cliente.cod, nome: cliente ? cliente.nome : '' }, depto: { cod: posto && posto.cod, nome: posto ? posto.nome : '' },
        situacao: 'Trabalhando', vinculo: 'Celetista', rubricas: [], totais: {}, obs: [] };
      if (!atual.cargo) { const c = CARGOS_DM.find(c => atual.nome.endsWith(c)); if (c) { atual.nome = atual.nome.slice(0, -c.length).trim(); atual.cargo = c; } }
      funcs.push(atual); continue;
    }
    if (!atual || ignorando) { if (s.startsWith('Nº Descr')) cols = colunas(ln); continue; }
    if (s.startsWith('Grupo:')) {
      let m = /Admissão:\s*([\d/]+)/.exec(s); atual.admissao = m ? m[1] : null;
      m = new RegExp('Salário Base:\\s*(' + NUM + ')\\s*(\\S+)').exec(s); atual.salario = m ? num(m[1]) : null; atual.tipo_salario = m ? m[2] : null;
      m = /Dep\.IR:\s*(\d+)/.exec(s); atual.dep_ir = m ? +m[1] : 0;
      continue;
    }
    if (s.indexOf('DEMITIDO') >= 0 && s.indexOf('EM:') >= 0) {
      const m = /COD:\s*(\d+)\s+EM:\s*([\d/]+)/.exec(s);
      atual.situacao = 'Demitido'; if (m) { atual.demissao = m[2]; atual.cod_demissao = m[1]; } atual.obs.push(s); continue;
    }
    if (/EM:\s*[\d/]+\s+RETORNO:/.test(s)) {
      const m = /^(.*?)\s+EM:\s*([\d/]+)\s+RETORNO:\s*([\d/]+)/.exec(s);
      atual.obs.push(s);
      if (m) { atual.afastamento = { motivo: m[1].trim(), inicio: m[2], retorno: m[3] }; if (m[3] === '00/00/0000') atual.situacao = /Doença/.test(m[1]) ? 'Doença' : 'Afastado'; }
      continue;
    }
    if (s.startsWith('Nº Descr')) { cols = colunas(ln); continue; }
    if (s.startsWith('Total de')) { const t = s.match(new RegExp(NUM, 'g')) || []; if (t.length >= 3) { atual.proventos = num(t[0]); atual.descontos = num(t[1]); atual.liquido = num(t[2]); } continue; }
    if (!cols || !/\d{4} /.test(s)) continue;
    RUB.lastIndex = 0; let m;
    while ((m = RUB.exec(ln))) {
      const x = m.index; let col = 0, melhor = Infinity;
      cols.forEach((c, k) => { if (Math.abs(c - x) < melhor) { melhor = Math.abs(c - x); col = k; } });
      if (col === 2) { atual.totais[m[1]] = { desc: limpa(m[2]), valor: num(m[4]) }; continue; }
      const can = dePara[m[1]] && dePara[m[1]].canonico;
      atual.rubricas.push({ cod: can !== undefined && can !== null ? can : 100000 + parseInt(m[1], 10), cod_origem: m[1], desc: limpa(m[2]), ref: m[3] ? num(m[3]) : null, valor: num(m[4]), tipo: col === 0 ? 'P' : 'D' });
    }
  }
  funcs.forEach(f => {
    const g = c => f.totais[c] ? f.totais[c].valor : null;
    f.base_inss = g('0821') || 0; f.base_fgts = g('0847') !== null ? g('0847') : 0; f.base_fgts_total = g('0844'); f.valor_fgts = g('0845'); f.base_irrf = g('0806');
    f.horas_mes = null;
    if (/APRENDIZ/.test(f.cargo)) f.vinculo = 'Aprendiz';
    if (f.situacao === 'Demitido') f.motivo_demissao = g('0072') ? 'Demitido SEM justa causa' : 'Outro motivo (cód. ' + f.cod_demissao + ')';
  });
  return { sistema: 'Datamace', empresa, competencia: comp, funcionarios: funcs };
}
function colunas(header) { const r = [], re = /Nº Descr/g; let m; while ((m = re.exec(header))) r.push(m.index); return r; }

/* confere se as rubricas lidas somam os totais de cada funcionário */
function conferir(folha) {
  const div = [];
  folha.funcionarios.forEach(f => {
    const s = t => Math.round(f.rubricas.filter(r => r.tipo === t).reduce((a, r) => a + r.valor, 0) * 100) / 100;
    if (f.proventos == null || Math.abs(s('P') - f.proventos) > 0.02 || Math.abs(s('D') - f.descontos) > 0.02) div.push(f.nome);
  });
  return div;
}

function ler(texto, dePara) {
  if (/Datamace/.test(texto) && /FOLHA DE PAGAMENTO/.test(texto)) return lerDatamace(texto, dePara);
  if (/EXTRATO MENSAL/.test(texto)) return lerDominio(texto);
  throw { status: 400, erro: 'Formato não reconhecido. Use o "Extrato Mensal" do Domínio ou a "Folha de Pagamento" do Datamace.' };
}

async function rotaLer(d, dePara) {
  if (!d || !d.pdf) throw { status: 400, erro: 'Envie o PDF da folha.' };
  const texto = d.texto || await pdfParaTexto(Buffer.from(String(d.pdf), 'base64'));
  const folha = ler(texto, dePara);
  if (!folha.funcionarios.length) throw { status: 400, erro: 'Nenhum funcionário encontrado no arquivo.' };
  const divergentes = conferir(folha);
  return { ok: true, folha, divergentes };
}

/* ---------------- IA: explica e prioriza o resultado da auditoria ---------------- */
const SISTEMA = 'Você é um auditor sênior de departamento pessoal no Brasil, especialista em folha de empresas de vigilância e terceirização (CLT, CCTs SESVESP e SINDEEPRES, eSocial, FGTS Digital). ' +
  'Recebe o resultado de uma auditoria automática feita por regras fixas e escreve, em português claro e direto, para o dono da empresa: ' +
  '1) um resumo do mês em 3 a 5 frases; 2) as prioridades, em ordem de risco e dinheiro, dizendo o que fazer, quem faz e até quando; ' +
  '3) o que parece configuração errada do sistema de folha (corrige uma vez para todos) e o que é caso individual. ' +
  'Não recalcule valores nem invente números: use só os que vierem no texto. Divergências marcadas como ACEITAS pela empresa: cite apenas que existem e o risco que continua, sem tratá-las como erro. ' +
  'Se algo depender de confirmação (ponto, cadastro, contador, jurídico), diga isso.';
async function rotaIA(d) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw { status: 500, erro: 'ANTHROPIC_API_KEY não está configurada no servidor.' };
  const r0 = d && d.resumo;
  const resumo = typeof r0 === 'string' ? r0.trim() : r0 ? 'Resultado da auditoria automática da folha (JSON). Itens em "aceitas" são divergências ACEITAS pela empresa.\n\n' + JSON.stringify(r0, null, 1) : '';
  if (resumo.length < 50) throw { status: 400, erro: 'Rode a auditoria antes de pedir a análise.' };
  let r;
  try {
    r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', signal: AbortSignal.timeout(150000),
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5', max_tokens: 4000, system: SISTEMA, messages: [{ role: 'user', content: resumo.slice(0, 120000) }] }) });
  } catch (e) { throw { status: 502, erro: 'A IA não respondeu a tempo. Tente de novo.' }; }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw { status: 502, erro: 'Erro da IA: ' + ((j.error && j.error.message) || r.status) };
  return { ok: true, texto: (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n').trim() };
}

module.exports = { rotaLer, rotaIA, ler, lerDominio, lerDatamace, conferir, pdfParaTexto };
