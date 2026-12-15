'use strict';
/*
  AXIS — Resumo da licitação por IA (rota POST /licitacoes/resumo).

  Entrada (JSON):
    { link: 'https://pncp.gov.br/app/editais/<cnpj>/<ano>/<seq>' }      edital publicado no PNCP
    ou { cnpj, ano, seq }
    arquivos: [{ nome: 'edital.pdf', b64: '<base64>' }]   (opcional) PDF, ZIP, DOCX ou XLSX enviados pelo usuário,
                                                          para editais fora do PNCP ou anexos que o PNCP não tem
    contexto: 'texto livre'                               (opcional) o que a IA deve considerar (ex.: "temos atestado de 60 postos")
    refazer: true                                         ignora o resumo guardado em memória

  O que o servidor faz:
    1. lê no PNCP os dados da contratação, os itens e a lista de documentos;
    2. baixa os documentos (edital, termo de referência, planilhas, anexos em ZIP) e extrai o texto
       (PDF pelo pdftotext — pacote poppler-utils, o mesmo da folha; DOCX/XLSX/ZIP sem programa extra;
       RAR pela biblioteca node-unrar-js, que vai no package.json);
       PDF escaneado (sem texto) vai como documento para a IA ler a imagem;
    3. levanta os contratos do mesmo órgão para serviços parecidos (quem presta hoje, valor, vencimento);
    4. junta os pisos da CCT que a empresa usa (parametros-folha.json, se existir);
    5. pede à IA um resumo estruturado (JSON) e confere as contas de postos e homens.

  Variáveis de ambiente: ANTHROPIC_API_KEY (já usada), ANTHROPIC_MODEL_RESUMO (opcional),
  LIC_RESUMO_MAX_CHARS (opcional, padrão 380000 caracteres de texto enviados à IA).
*/
const zlib = require('zlib');

const API = 'https://pncp.gov.br/api/pncp/v1';
const CONSULTA = process.env.PNCP_BASE || 'https://pncp.gov.br/api/consulta/v1';
const MAX_ARQ = 40 * 1024 * 1024, MAX_DOCS = 10, MAX_UNZIP = 150 * 1024 * 1024;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const dig = s => String(s == null ? '' : s).replace(/\D/g, '');
const norm = s => String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const iso = s => (s ? String(s).slice(0, 10) : '');
const ymd = d => d.toISOString().slice(0, 10).replace(/-/g, '');

module.exports = function ({ E, FOLHA }) {
  const cache = new Map();
  let ultima = 0;
  async function pausa() { const e = 350 - (Date.now() - ultima); if (e > 0) await sleep(e); ultima = Date.now(); }

  async function getJSON(url) {
    await pausa();
    let r;
    try { r = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30000) }); }
    catch (e) { throw new Error('sem resposta do PNCP'); }
    if (r.status === 204 || r.status === 404) return null;
    if (!r.ok) throw new Error('PNCP HTTP ' + r.status);
    const t = await r.text();
    try { return JSON.parse(t); } catch (e) { return null; }
  }
  async function baixar(url) {
    await pausa();
    const r = await fetch(url, { signal: AbortSignal.timeout(90000), redirect: 'follow' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const tam = +r.headers.get('content-length') || 0;
    if (tam > MAX_ARQ) throw new Error('arquivo grande demais (' + Math.round(tam / 1048576) + ' MB)');
    const b = Buffer.from(await r.arrayBuffer());
    if (b.length > MAX_ARQ) throw new Error('arquivo grande demais');
    let nome = '';
    const cd = r.headers.get('content-disposition') || '';
    const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd);
    if (m) { try { nome = decodeURIComponent(m[1]); } catch (e) { nome = m[1]; } }
    return { buf: b, nome: nome };
  }

  /* ---------------- identificação do edital ---------------- */
  function ids(d) {
    let cnpj = dig(d.cnpj), ano = parseInt(d.ano, 10), seq = parseInt(d.seq, 10);
    const l = String(d.link || d.id || '').trim();
    let m = /editais\/(\d{14})\/(\d{4})\/(\d+)/.exec(l);
    if (m) { cnpj = m[1]; ano = +m[2]; seq = +m[3]; }
    m = /^(\d{14})-\d-(\d+)\/(\d{4})$/.exec(l);                 /* número de controle PNCP: 00000000000000-1-000123/2026 */
    if (m) { cnpj = m[1]; seq = +m[2]; ano = +m[3]; }
    m = /compras\/(\d{14})\/(\d{4})\/(\d+)/.exec(l);
    if (m) { cnpj = m[1]; ano = +m[2]; seq = +m[3]; }
    return cnpj.length === 14 && ano > 2000 && seq > 0 ? { cnpj, ano, seq } : null;
  }

  /* ---------------- extração de texto ---------------- */
  const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  const decod = s => String(s).replace(/&(#x?[0-9a-f]+|\w+);/gi, (a, c) => c[0] === '#' ? String.fromCodePoint(c[1] === 'x' || c[1] === 'X' ? parseInt(c.slice(2), 16) : +c.slice(1)) : (ENT[c] !== undefined ? ENT[c] : a));
  const enxuga = t => String(t || '').replace(/\r/g, '').replace(/[ \t ]{3,}/g, '  ').replace(/\n[ \t]+\n/g, '\n\n').replace(/\n{3,}/g, '\n\n').trim();

  /* ZIP mínimo (sem ZIP64): lê o diretório central e descompacta com zlib */
  function unzip(buf) {
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('ZIP inválido');
    const n = buf.readUInt16LE(eocd + 10); let p = buf.readUInt32LE(eocd + 16), total = 0;
    const out = [];
    for (let k = 0; k < n && p + 46 <= buf.length; k++) {
      if (buf.readUInt32LE(p) !== 0x02014b50) break;
      const flag = buf.readUInt16LE(p + 8), met = buf.readUInt16LE(p + 10), csz = buf.readUInt32LE(p + 20), usz = buf.readUInt32LE(p + 24);
      const nl = buf.readUInt16LE(p + 28), el = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), lo = buf.readUInt32LE(p + 42);
      const nome = buf.slice(p + 46, p + 46 + nl).toString(flag & 0x800 ? 'utf8' : 'latin1');
      p += 46 + nl + el + cl;
      if (nome.endsWith('/') || buf.readUInt32LE(lo) !== 0x04034b50) continue;
      total += usz; if (total > MAX_UNZIP) throw new Error('ZIP grande demais depois de descompactado');
      const ini = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28), dado = buf.slice(ini, ini + csz);
      try {
        out.push({ nome, buf: met === 0 ? dado : met === 8 ? zlib.inflateRawSync(dado, { maxOutputLength: Math.max(usz, 1) + 1024 }) : null, met });
      } catch (e) { out.push({ nome, buf: null, erro: e.message }); }
    }
    return out;
  }
  /* RAR (versões 4 e 5, inclusive "sólido") pela biblioteca node-unrar-js: o descompactador oficial do RAR em WebAssembly, sem programa extra no servidor */
  const LEGIVEL = /\.(pdf|docx|xlsx|odt|ods|zip|rar|txt|csv|htm|html)$/i;
  async function unrar(buf) {
    let lib;
    try { lib = require('node-unrar-js'); } catch (e) { throw new Error('RAR: falta instalar a biblioteca node-unrar-js no servidor (rode npm install e publique de novo)'); }
    let ex;
    try { ex = await lib.createExtractorFromData({ data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) }); }
    catch (e) { throw new Error('RAR inválido ou corrompido'); }
    const SENHA = 'RAR protegido por senha: extraia no computador e envie os PDFs pela tela';
    let cab;
    try { cab = [...ex.getFileList().fileHeaders]; } catch (e) { throw new Error(/password|encrypt/i.test(e.reason || e.message || '') ? SENHA : 'RAR inválido ou corrompido'); }
    const lista = cab.filter(h => !h.flags.directory && LEGIVEL.test(h.name) && !/(^|\/)(__MACOSX|\.)/.test(h.name));
    if (lista.some(h => h.flags.encrypted)) throw new Error(SENHA);
    const total = lista.reduce((s, h) => s + (h.unpSize || 0), 0);
    if (total > MAX_UNZIP) throw new Error('RAR grande demais depois de descompactado (' + Math.round(total / 1048576) + ' MB)');
    const nomes = new Set(lista.map(h => h.name));
    const out = [];
    try {
      for (const f of ex.extract({ files: h => nomes.has(h.name) }).files) if (f.extraction) out.push({ nome: f.fileHeader.name, buf: Buffer.from(f.extraction) });
    } catch (e) { throw new Error(/password|encrypt/i.test(e.reason || e.message || '') ? SENHA : 'não consegui descompactar o RAR (' + (e.reason || e.message) + ')'); }
    return out;
  }
  const mapa = l => { const o = {}; l.forEach(x => { o[x.nome] = x.buf; }); return o; };

  function docxTexto(z) {
    const x = z['word/document.xml']; if (!x) return '';
    return decod(x.toString('utf8').replace(/<\/w:p>(\s*<w:p[ >][\s\S]*?)?(?=<\/w:tc>)/g, m => m.replace(/<\/w:p>/g, ' ')).replace(/<w:tab\/>/g, '\t').replace(/<w:br[^>]*\/>/g, '\n').replace(/<\/w:tc>/g, ' | ').replace(/<\/w:tr>/g, '\n').replace(/<\/w:p>/g, '\n').replace(/<[^>]+>/g, ''));
  }
  function odtTexto(z) {
    const x = z['content.xml']; if (!x) return '';
    return decod(x.toString('utf8').replace(/<\/table:table-cell>/g, ' | ').replace(/<\/table:table-row>/g, '\n').replace(/<\/text:(p|h)>/g, '\n').replace(/<[^>]+>/g, ''));
  }
  function xlsxTexto(z) {
    const ss = [], sx = z['xl/sharedStrings.xml'];
    if (sx) sx.toString('utf8').replace(/<si>([\s\S]*?)<\/si>/g, (a, s) => { ss.push(decod((s.match(/<t[^>]*>([\s\S]*?)<\/t>/g) || []).map(t => t.replace(/<[^>]+>/g, '')).join(''))); return ''; });
    const nomes = []; const wb = z['xl/workbook.xml'];
    if (wb) wb.toString('utf8').replace(/<sheet [^>]*name="([^"]+)"/g, (a, n) => { nomes.push(decod(n)); return ''; });
    const abas = Object.keys(z).filter(k => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
    return abas.map((k, i) => {
      const linhas = [];
      z[k].toString('utf8').replace(/<row[^>]*>([\s\S]*?)<\/row>/g, (a, r) => {
        const cel = [];
        r.replace(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g, (b, at, c) => {
          if (!c) return '';
          const t = (/t="(\w+)"/.exec(at) || [])[1], v = (/<v>([\s\S]*?)<\/v>/.exec(c) || [])[1], is = (/<is>([\s\S]*?)<\/is>/.exec(c) || [])[1];
          let s = t === 's' ? ss[+v] : t === 'inlineStr' ? (is || '').replace(/<[^>]+>/g, '') : v;
          if (s == null || s === '') return '';
          s = decod(String(s)); if (/^-?\d+\.\d{3,}$/.test(s)) s = String(Math.round(parseFloat(s) * 100) / 100);
          cel.push(s.replace(/\s+/g, ' ').trim()); return '';
        });
        if (cel.length) linhas.push(cel.join(' | ')); return '';
      });
      return '### Planilha "' + (nomes[i] || k) + '"\n' + linhas.join('\n');
    }).join('\n\n');
  }

  /* devolve [{nome, texto, pdf (Buffer do PDF escaneado), obs}] */
  async function extrair(buf, nome, prof) {
    const n = norm(nome), mag = buf.slice(0, 4).toString('latin1');
    if (mag === '%PDF' || /\.pdf$/.test(n)) {
      let t = '';
      try { t = await FOLHA.pdfParaTexto(buf); } catch (e) { return [{ nome, texto: '', obs: e.erro || e.message || 'não consegui ler o PDF' }]; }
      t = enxuga(t);
      if (t.replace(/\s/g, '').length < 800) return [{ nome, texto: t, pdf: buf, obs: 'PDF escaneado (sem texto)' }];
      return [{ nome, texto: t }];
    }
    if (mag === 'PK\u0003\u0004') {
      let z; try { z = unzip(buf); } catch (e) { return [{ nome, texto: '', obs: e.message }]; }
      const m = mapa(z);
      if (m['word/document.xml']) return [{ nome, texto: enxuga(docxTexto(m)) }];
      if (m['xl/workbook.xml']) return [{ nome, texto: enxuga(xlsxTexto(m)) }];
      if (m['content.xml'] && m['mimetype']) return [{ nome, texto: enxuga(odtTexto(m)) }];
      if (prof > 1) return [{ nome, texto: '', obs: 'ZIP dentro de ZIP (não aberto)' }];
      let out = [];
      for (const e of z) {
        if (!e.buf || /(^|\/)(__MACOSX|\.)/.test(e.nome)) continue;
        if (!/\.(pdf|docx|xlsx|odt|ods|zip|rar|7z|doc|xls|txt|csv|htm|html)$/i.test(e.nome)) { out.push({ nome: nome + ' › ' + e.nome, texto: '', obs: 'formato não lido' }); continue; }
        out = out.concat(await extrair(e.buf, nome + ' › ' + e.nome, (prof || 0) + 1));
      }
      return out;
    }
    if (mag === 'Rar!' || /\.rar$/.test(n)) {
      if ((prof || 0) > 1) return [{ nome, texto: '', obs: 'RAR dentro de outro arquivo compactado (não aberto)' }];
      let ents;
      try { ents = await unrar(buf); } catch (e) { return [{ nome, texto: '', obs: e.message }]; }
      let out = [];
      for (const e of ents) out = out.concat(await extrair(e.buf, nome + ' › ' + e.nome, (prof || 0) + 1));
      if (!out.length) out.push({ nome, texto: '', obs: 'RAR sem PDF, Word ou planilha dentro' });
      return out;
    }
    if (/\.7z$/.test(n) || mag === '7z¼¯') return [{ nome, texto: '', obs: 'arquivo 7z: extraia e envie os PDFs pela tela.' }];
    if (buf.slice(0, 8).toString('hex') === 'd0cf11e0a1b11ae1') return [{ nome, texto: '', obs: 'Word/Excel antigo (.doc/.xls): salve como PDF ou DOCX e envie pela tela.' }];
    const s = buf.toString('utf8');
    if (/\.(txt|csv)$/.test(n) || /^[\x09\x0a\x0d\x20-\x7e -ɏ]{200}/.test(s.slice(0, 200))) {
      return [{ nome, texto: enxuga(/<html|<body|<div|<p[ >]/i.test(s) ? decod(s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n').replace(/<[^>]+>/g, ' ')) : s) }];
    }
    return [{ nome, texto: '', obs: 'formato não reconhecido' }];
  }

  /* prioridade de leitura: edital e termo de referência primeiro */
  function peso(t) {
    t = norm(t);
    if (/termo de referencia|\btr\b|projeto basico/.test(t)) return 0;
    if (/edital/.test(t)) return 1;
    if (/planilha|custo|formacao de preco|orcamento|estimativa/.test(t)) return 2;
    if (/estudo tecnico|\betp\b/.test(t)) return 3;
    if (/esclarecimento|impugna|resposta|retifica|errata|adendo/.test(t)) return 4;
    if (/minuta|contrato|anexo/.test(t)) return 5;
    if (/aviso|ata|publica/.test(t)) return 8;
    return 6;
  }

  /* ---------------- contratos do mesmo órgão para serviços parecidos ---------------- */
  const RE_SERV = /vigilan|vigilant|seguranca|portaria|porteir|recepc|controle de acesso|monitoramento|brigad|zeladoria|limpeza|conservacao|apoio administrativo|terceiriz|mao de obra/;
  async function contratosOrgao(cnpj, objeto) {
    const chave = norm(objeto).match(RE_SERV);
    const alvo = chave ? new RegExp(chave[0]) : RE_SERV, out = [], hoje = new Date();
    for (let jan = 0; jan < 2; jan++) {
      const fim = new Date(hoje.getTime() - jan * 365 * 864e5), ini = new Date(fim.getTime() - 364 * 864e5);
      for (let pg = 1; pg <= 3; pg++) {
        let j;
        try { j = await getJSON(CONSULTA + '/contratos?' + new URLSearchParams({ dataInicial: ymd(ini), dataFinal: ymd(fim), cnpjOrgao: cnpj, pagina: pg, tamanhoPagina: 100 })); }
        catch (e) { break; }
        const l = (j && j.data) || [];
        l.forEach(x => {
          const ob = String(x.objetoContrato || '').replace(/\s+/g, ' ').trim(), ni = dig(x.niFornecedor);
          if (ni.length === 11 || !alvo.test(norm(ob))) return;   /* pessoa física fica de fora (LGPD) */
          out.push({ fornecedor: x.nomeRazaoSocialFornecedor || '', cnpj: ni, objeto: ob.slice(0, 260), valorGlobal: Number(x.valorGlobal || x.valorInicial) || 0,
            parcela: Number(x.valorParcela) || 0, inicio: iso(x.dataVigenciaInicio), fim: iso(x.dataVigenciaFim), numero: x.numeroContratoEmpenho || '' });
        });
        if (!l.length || pg >= (j.totalPaginas || 1)) break;
      }
    }
    const vis = {};
    return out.filter(c => { const k = c.cnpj + c.numero; if (vis[k]) return false; vis[k] = 1; return true; }).sort((a, b) => (b.inicio || '').localeCompare(a.inicio || '')).slice(0, 15);
  }

  /* ---------------- pisos da CCT que a empresa usa ---------------- */
  function pisosCCT() {
    let p = null;
    for (const c of ['./parametros-folha.json', './folha/parametros-folha.json', '../folha/parametros-folha.json']) { try { p = require(c); break; } catch (e) { /* tenta o próximo */ } }
    if (!p || !p.ccts) return '';
    const sel = /^(VIGILANTE|VIGILANTE LIDER|VIGILANTE SEGURANCA PESSOAL|VIGILANTE BRIGADISTA|VIGILANTE TEMPO PARCIAL|INSPETOR DE SEGURANCA|SUPERVISOR DE SEGURANCA|PORTEIRO|CONTROLADOR DE ACESSO|RECEPCIONISTA|RECEPCIONISTA DE PORTARIA|ZELADOR|AUXILIAR DE SERVICOS GERAIS|VIGILANTE OPERADOR DE MONITORAMENTO)$/;
    return p.ccts.map(c => {
      const pis = Object.keys(c.pisos || {}).filter(k => sel.test(k)).map(k => k.toLowerCase() + ' R$ ' + c.pisos[k].piso.toFixed(2) + (c.pisos[k].gratificacao ? ' + gratificação ' + Math.round(c.pisos[k].gratificacao * 100) + '%' : '')).join('; ');
      const ext = [];
      if (c.regras && c.regras.periculosidade) ext.push('periculosidade 30%');
      if (c.vale_refeicao) ext.push('VR R$ ' + Number(c.vale_refeicao.valor_dia).toFixed(2) + '/dia');
      if (c.cesta_basica) ext.push('cesta básica R$ ' + Number(c.cesta_basica.valor_minimo).toFixed(2));
      if (c.cesta_cartao_alimentacao) ext.push('cartão alimentação R$ ' + Number(c.cesta_cartao_alimentacao.valor).toFixed(2));
      return '- ' + c.nome + ' (' + (c.empresas || []).join(', ') + ', vigência ' + (c.vigencia || []).join(' a ') + '): ' + pis + (ext.length ? '. ' + ext.join(', ') : '') + '.';
    }).join('\n');
  }

  /* ---------------- IA ---------------- */
  const SISTEMA = [
    'Você é consultor sênior de licitações públicas para empresas de vigilância, segurança patrimonial, portaria, recepção e controle de acesso no Brasil (Lei 14.133/2021, LC 123/2006, Lei 7.102/1983 e Estatuto da Segurança Privada, IN SEGES 5/2017, CCTs do setor).',
    'Você lê o edital e os anexos e escreve, para o dono da empresa, um resumo de decisão: o que é, quantos postos e homens, quanto vale, prazos, como ganhar e o que vai dar trabalho.',
    'Regras:',
    '1. Use só o que está nos documentos e dados recebidos. Não invente números, datas, acórdãos ou nomes. Se não achar, use null e cite em "lacunas".',
    '2. Para cada número importante diga de onde veio no campo "fonte" (ex.: "TR, item 4.2", "planilha estimativa", "dados do PNCP").',
    '3. Efetivo por posto: 12x36 diurno = 2 homens; 12x36 noturno = 2; posto 24 horas em 12x36 = 4 (2 diurnos + 2 noturnos); 44 horas semanais (segunda a sexta ou segunda a sábado) = 1; posto 24h em 6x1/5x2 de 8h = cerca de 4,2 a 5 com folguistas. Se o edital já trouxer o número de pessoas, use o do edital e diga se discorda da conta.',
    '4. Valor mensal: se só houver o total, divida pelos meses de vigência e diga que é cálculo.',
    '5. Estratégia para ganhar: concreta e prática (formação de preço, pontos da planilha que derrubam concorrente, documentos de habilitação que costumam eliminar, lances, exequibilidade, margem mínima). Nada genérico como "prepare-se bem".',
    '6. Dificuldades: riscos reais de operação e de habilitação (armamento, colete, reciclagem, distância, CCT de outra base territorial, repactuação, garantia, atestados, visita técnica, prazo de início, pagamento, quantidade de postos frente a um contrato atual com outra empresa).',
    '7. Pontos impugnáveis: só cite com fundamento legal que você tenha certeza; caso contrário escreva "[conferir citação]".',
    '8. Português do Brasil, frases curtas, sem jargão desnecessário.',
    '9. Seja enxuto para caber: no máximo 12 linhas de postos (agrupe postos iguais), 6 itens em "como_ganhar", 8 em "dificuldades", 6 em "pontos_impugnaveis", 10 em "checklist_proposta", 6 por lista de habilitação; cada detalhe com até 2 frases.',
    'Datas no formato AAAA-MM-DD; valores em reais como número (sem "R$", ponto como separador decimal); use null quando não encontrar.',
    'Responda SOMENTE com um objeto JSON válido, sem texto antes ou depois e sem crases de código, exatamente com estas chaves (o modelo abaixo mostra o formato de cada campo):'
  ].join('\n');

  /* formato do resumo: vira o modelo de JSON que a IA copia (ver SISTEMA_JSON) */
  const T = t => ({ type: t }), TN = t => ({ type: [t, 'null'] }), L = (it, max) => ({ type: 'array', items: it, maxItems: max });
  const OBJ = (p, req) => ({ type: 'object', properties: p, required: req || [] });
  const FERRAMENTA = {
    name: 'registrar_resumo',
    description: 'Registra o resumo de decisão da licitação.',
    input_schema: OBJ({
      resumo_executivo: T('string'),
      decisao: OBJ({ recomendacao: { type: 'string', enum: ['participar', 'avaliar', 'nao_participar'] }, nota: TN('number'), motivo: T('string') }, ['recomendacao', 'motivo']),
      identificacao: OBJ({ orgao: TN('string'), unidade: TN('string'), numero: TN('string'), processo: TN('string'), modalidade: TN('string'), criterio_julgamento: TN('string'), modo_disputa: TN('string'), local_execucao: TN('string'), objeto: TN('string'), exclusiva_me_epp: TN('string'), srp: TN('boolean') }),
      datas: OBJ({ publicacao: TN('string'), esclarecimentos_ate: TN('string'), impugnacao_ate: TN('string'), sessao: TN('string'), hora_sessao: TN('string'), visita_tecnica: TN('string'), inicio_servicos: TN('string') }),
      valores: OBJ({ estimado_total: TN('number'), estimado_mensal: TN('number'), sigiloso: TN('boolean'), valor_por_posto_mensal: TN('number'), valor_por_homem_mensal: TN('number'), fonte: TN('string') }),
      vigencia: OBJ({ meses: TN('number'), prorrogavel_ate_meses: TN('number'), observacao: TN('string') }),
      postos: L(OBJ({ descricao: T('string'), local: TN('string'), funcao: TN('string'), armado: TN('boolean'), escala: TN('string'), horario: TN('string'), dias: TN('string'), quantidade: TN('number'), homens_por_posto: TN('number'), homens_total: TN('number'), fonte: TN('string') }, ['descricao']), 12),
      totais: OBJ({ postos: TN('number'), homens: TN('number'), observacao: TN('string') }),
      cct: OBJ({ indicada_no_edital: TN('string'), base_territorial: TN('string'), observacao: TN('string') }),
      habilitacao: OBJ({ juridica_fiscal: L(T('string'), 6), tecnica: L(T('string'), 6), economico_financeira: L(T('string'), 6), especificas_seguranca: L(T('string'), 6) }),
      exigencias_operacionais: L(T('string'), 10),
      concorrencia: OBJ({ prestador_atual: TN('string'), valor_atual_mensal: TN('number'), vencimento_atual: TN('string'), comentario: TN('string') }),
      como_ganhar: L(OBJ({ titulo: T('string'), detalhe: T('string') }, ['titulo']), 6),
      dificuldades: L(OBJ({ titulo: T('string'), detalhe: T('string'), gravidade: { type: 'string', enum: ['alta', 'media', 'baixa'] } }, ['titulo', 'gravidade']), 8),
      pontos_impugnaveis: L(OBJ({ ponto: T('string'), fundamento: T('string') }, ['ponto']), 6),
      checklist_proposta: L(T('string'), 10),
      lacunas: L(T('string'), 10)
    }, ['resumo_executivo', 'decisao', 'postos', 'totais', 'valores', 'como_ganhar', 'dificuldades'])
  };

  /* modelo do JSON, gerado a partir do formato acima, para a IA copiar a estrutura */
  function exemplo(sc) {
    if (!sc) return null;
    if (sc.enum) return sc.enum.join(' | ');
    const t = Array.isArray(sc.type) ? sc.type[0] : sc.type;
    if (t === 'object') { const o = {}; Object.keys(sc.properties || {}).forEach(k => { o[k] = exemplo(sc.properties[k]); }); return o; }
    if (t === 'array') return [exemplo(sc.items)];
    return t === 'number' ? 0 : t === 'boolean' ? false : '';
  }
  const SISTEMA_JSON = SISTEMA + '\n' + JSON.stringify(exemplo(FERRAMENTA.input_schema));

  function jsonDe(t) {
    const a = t.indexOf('{'), b = t.lastIndexOf('}');
    if (a < 0 || b <= a) throw new Error('sem JSON');
    const x = t.slice(a, b + 1);
    try { return JSON.parse(x); } catch (e) { return JSON.parse(x.replace(/,\s*([}\]])/g, '$1')); }
  }

  /* lê a resposta da IA em streaming (aos poucos): permite respostas grandes sem estourar o tempo da conexão */
  async function lerStream(r) {
    const blocos = [], dec = new TextDecoder(); let buf = '', stop = '', uso = {};
    const trata = ev => {
      if (ev.type === 'content_block_start') blocos[ev.index] = { type: ev.content_block.type, name: ev.content_block.name, text: '', json: '' };
      else if (ev.type === 'content_block_delta') { const b = blocos[ev.index] || (blocos[ev.index] = { type: '?', text: '', json: '' }); if (ev.delta.type === 'text_delta') b.text += ev.delta.text; else if (ev.delta.type === 'input_json_delta') b.json += ev.delta.partial_json; }
      else if (ev.type === 'message_delta') { if (ev.delta && ev.delta.stop_reason) stop = ev.delta.stop_reason; if (ev.usage) uso = ev.usage; }
      else if (ev.type === 'error') throw { status: 502, erro: 'Erro da IA: ' + ((ev.error && ev.error.message) || 'falha no streaming') };
    };
    for await (const pedaco of r.body) {
      buf += dec.decode(pedaco, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const ev = buf.slice(0, i); buf = buf.slice(i + 2);
        const d = ev.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('');
        if (d) { let o = null; try { o = JSON.parse(d); } catch (e) { /* pedaço incompleto */ } if (o) trata(o); }
      }
    }
    return { blocos: blocos.filter(Boolean), stop, uso };
  }

  /* arruma o que a IA devolveu: partes que vieram como texto com JSON dentro, resumo embrulhado em outra chave, campos faltando */
  const CHAVES = ['resumo_executivo', 'decisao', 'postos', 'totais', 'valores', 'identificacao', 'datas', 'como_ganhar', 'dificuldades'];
  /* se a IA misturar o formato interno dela (<parameter name="x">valor) num texto, transforma em campos */
  function xmlParams(t) {
    const o = {}, re = /<parameter name="([^"]+)">([\s\S]*?)(?=<\/parameter>|<parameter name=|<\/invoke>|$)/g; let m, n = 0;
    while ((m = re.exec(t))) { let v = m[2].trim(); if (/^-?\d+(\.\d+)?$/.test(v)) v = +v; else if (v === 'true' || v === 'false') v = v === 'true'; else if (v === 'null') v = null; o[m[1]] = v; n++; }
    return n ? o : null;
  }
  function desembrulha(v, prof) {
    if (typeof v === 'string' && v.indexOf('<parameter name=') >= 0) { const o = xmlParams(v); if (o) return desembrulha(o, prof); }
    if (typeof v === 'string') {
      const t = v.trim();
      if ((t[0] === '{' && t[t.length - 1] === '}') || (t[0] === '[' && t[t.length - 1] === ']')) { try { return desembrulha(JSON.parse(t), prof); } catch (e) { try { return desembrulha(jsonDe(t), prof); } catch (x) { return v; } } }
      return v;
    }
    if ((prof || 0) > 6 || !v || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(x => desembrulha(x, (prof || 0) + 1));
    const o = {}; Object.keys(v).forEach(k => { o[k] = desembrulha(v[k], (prof || 0) + 1); }); return o;
  }
  function normaliza(d) {
    d = desembrulha(d);
    if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
    if (!CHAVES.some(k => k in d)) { const dentro = Object.values(d).find(v => v && typeof v === 'object' && !Array.isArray(v) && CHAVES.some(k => k in v)); if (dentro) d = dentro; }
    if (!CHAVES.some(k => k in d)) return null;
    if (!d.decisao || typeof d.decisao !== 'object') d.decisao = { recomendacao: typeof d.decisao === 'string' ? d.decisao : 'avaliar', motivo: '' };
    ['postos', 'como_ganhar', 'dificuldades', 'pontos_impugnaveis', 'checklist_proposta', 'lacunas', 'exigencias_operacionais'].forEach(k => {
      if (d[k] == null) d[k] = []; else if (!Array.isArray(d[k])) d[k] = typeof d[k] === 'object' ? Object.values(d[k]) : [d[k]];
    });
    d.postos = d.postos.map(p => typeof p === 'string' ? { descricao: p } : p).filter(p => p && typeof p === 'object');
    ['totais', 'valores', 'vigencia', 'identificacao', 'datas', 'habilitacao', 'concorrencia', 'cct'].forEach(k => { if (!d[k] || typeof d[k] !== 'object' || Array.isArray(d[k])) d[k] = {}; });
    return d;
  }

  let semThinking = true;   /* desliga o "pensar antes de responder" (gasta o limite de tamanho); se o modelo não aceitar, tira o parâmetro */
  async function umaChamada(conteudo, extra) {
    for (let tent = 0; tent < 2; tent++) {
      const corpo = { model: E.ANTHROPIC_MODEL_RESUMO || E.ANTHROPIC_MODEL || 'claude-sonnet-5-5', max_tokens: parseInt(E.LIC_RESUMO_MAX_TOKENS, 10) || 32000, stream: true,
        system: SISTEMA_JSON + (extra || ''), messages: [{ role: 'user', content: conteudo }] };
      if (semThinking) corpo.thinking = { type: 'disabled' };
      let r;
      try {
        r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', signal: AbortSignal.timeout(420000),
          headers: { 'content-type': 'application/json', 'x-api-key': String(E.ANTHROPIC_API_KEY).trim(), 'anthropic-version': '2023-06-01' }, body: JSON.stringify(corpo) });
      } catch (e) { throw { status: 502, erro: 'A IA não respondeu a tempo. Tente de novo (editais muito grandes demoram mais).' }; }
      if (!r.ok) {
        const j = await r.json().catch(() => ({})), msg = (j.error && j.error.message) || String(r.status);
        if (semThinking && r.status === 400 && /thinking/i.test(msg)) { semThinking = false; continue; }
        throw { status: 502, erro: 'Erro da IA: ' + msg };
      }
      let s;
      try { s = await lerStream(r); } catch (e) { if (e && e.erro) throw e; throw { status: 502, erro: 'A conexão com a IA caiu no meio da resposta. Tente de novo.' }; }
      const uso = s.blocos.find(b => b.type === 'tool_use' && b.name === 'registrar_resumo');
      let dados = null;
      let bruto = uso && uso.json ? uso.json : '';
      if (bruto) { try { dados = JSON.parse(bruto); } catch (e) { try { dados = jsonDe(bruto); } catch (x) { dados = null; } } }
      if (!dados) { const txt = s.blocos.filter(b => b.type === 'text').map(b => b.text).join('\n'); if (txt) bruto = bruto || txt; try { dados = jsonDe(txt); } catch (e) { dados = null; } }
      const recebido = dados && typeof dados === 'object' ? Object.keys(dados).slice(0, 8).join(', ') : (bruto ? 'texto' : 'nada');
      dados = normaliza(dados);
      if (!dados) console.warn('[resumo] não reconheci o resumo da IA. Blocos: ' + s.blocos.map(b => b.type + (b.name ? ':' + b.name : '')).join(', ') + ' · início: ' + String(bruto).slice(0, 600));
      console.log('[resumo] IA terminou: ' + s.stop + ', ' + (s.uso.output_tokens || '?') + ' tokens de saída, thinking ' + (semThinking ? 'desligado' : 'padrão do modelo'));
      return { recebido: recebido, dados: dados, cortado: s.stop === 'max_tokens', motivo: s.stop, tokens: s.uso.output_tokens };
    }
  }

  async function chamarIA(conteudo, prog) {
    if (!E.ANTHROPIC_API_KEY) throw { status: 500, erro: 'ANTHROPIC_API_KEY não está configurada no servidor.' };
    let r = await umaChamada(conteudo);
    if (!r.dados) {   /* veio cortado ou fora do formato: pede de novo, mais curto */
      console.warn('[resumo] resposta da IA incompleta (' + r.motivo + '); tentando versão curta');
      if (prog) prog('A resposta veio longa demais; a IA está refazendo uma versão mais curta');
      const r2 = await umaChamada(conteudo, '\n\nIMPORTANTE: a tentativa anterior ficou longa demais. Seja muito mais curto: no máximo 8 linhas de postos (agrupe), 4 itens por lista e 1 frase por detalhe.');
      if (r2.dados) r = r2;
    }
    if (!r.dados) throw { status: 502, erro: 'A IA não conseguiu montar o resumo deste edital (resposta ' + (r.cortado ? 'longa demais' : 'incompleta') + (r.tokens ? ', ' + r.tokens + ' tokens' : '') + ', parada: ' + r.motivo + (r.recebido ? ', recebi: ' + r.recebido : '') + '). Clique em "Gerar de novo"; se repetir, envie só o edital e o termo de referência em PDF.' };
    return r;
  }

  /* confere as contas que a IA fez */
  function conferir(s) {
    const n = v => { const x = typeof v === 'string' ? parseFloat(v.replace(/\./g, '').replace(',', '.')) : +v; return isFinite(x) ? x : 0; };
    const P = Array.isArray(s.postos) ? s.postos : [];
    P.forEach(p => { if (!n(p.homens_total) && n(p.quantidade) && n(p.homens_por_posto)) p.homens_total = n(p.quantidade) * n(p.homens_por_posto); });
    const sp = P.reduce((a, p) => a + (n(p.quantidade) || 0), 0), sh = P.reduce((a, p) => a + (n(p.homens_total) || 0), 0);
    s.totais = s.totais || {};
    const avisos = [];
    if (sp && n(s.totais.postos) && Math.abs(sp - n(s.totais.postos)) > 0.01) avisos.push('A soma da tabela dá ' + sp + ' postos; a IA informou ' + s.totais.postos + '. Confira no edital.');
    if (sh && n(s.totais.homens) && Math.abs(sh - n(s.totais.homens)) > 0.01) avisos.push('A soma da tabela dá ' + sh + ' homens; a IA informou ' + s.totais.homens + '. Confira no edital.');
    if (!n(s.totais.postos) && sp) s.totais.postos = sp;
    if (!n(s.totais.homens) && sh) s.totais.homens = sh;
    const v = s.valores = s.valores || {}, meses = n((s.vigencia || {}).meses);
    if (!n(v.estimado_mensal) && n(v.estimado_total) && meses) { v.estimado_mensal = Math.round(n(v.estimado_total) / meses * 100) / 100; v.mensal_calculado = true; }
    if (!n(v.valor_por_posto_mensal) && n(v.estimado_mensal) && n(s.totais.postos)) v.valor_por_posto_mensal = Math.round(n(v.estimado_mensal) / n(s.totais.postos) * 100) / 100;
    if (!n(v.valor_por_homem_mensal) && n(v.estimado_mensal) && n(s.totais.homens)) v.valor_por_homem_mensal = Math.round(n(v.estimado_mensal) / n(s.totais.homens) * 100) / 100;
    s.avisos = avisos;
    return s;
  }

  /* ---------------- rota ---------------- */
  async function executar(d, prog) {
    prog = prog || function () {};
    d = d || {};
    const id = ids(d), envios = Array.isArray(d.arquivos) ? d.arquivos.slice(0, 8) : [];
    if (!id && !envios.length) throw { status: 400, erro: 'Cole o link do edital no PNCP ou envie o PDF do edital.' };
    const chave = id ? id.cnpj + '/' + id.ano + '/' + id.seq : '';
    const ctx = String(d.contexto || '').trim().slice(0, 3000);

    const fontes = [], docs = [];
    let compra = null, itens = [], contratos = [];
    if (id) {
      prog('Lendo os dados do edital no PNCP');
      const base = API + '/orgaos/' + id.cnpj + '/compras/' + id.ano + '/' + id.seq;
      /* os dados da contratação saem da API de consulta (o endereço antigo em /api/pncp responde 301 "mudou de lugar") */
      for (const u of [CONSULTA + '/orgaos/' + id.cnpj + '/compras/' + id.ano + '/' + id.seq, base]) {
        try { const j = await getJSON(u); if (j && (j.objetoCompra || j.orgaoEntidade)) { compra = j; break; } } catch (e) { /* tenta o outro endereço */ }
      }
      if (!compra) fontes.push({ nome: 'Dados da contratação (PNCP)', obs: 'não consegui ler os dados; usei só os documentos' });
      try { const j = await getJSON(base + '/itens?pagina=1&tamanhoPagina=500'); itens = Array.isArray(j) ? j : (j && j.data) || []; } catch (e) { fontes.push({ nome: 'Itens (PNCP)', obs: e.message }); }
      let arqs = [];
      try { const j = await getJSON(base + '/arquivos'); arqs = (Array.isArray(j) ? j : (j && (j.documentos || j.data)) || []).filter(a => a.statusAtivo !== false); }
      catch (e) { fontes.push({ nome: 'Lista de documentos (PNCP)', obs: e.message }); }
      arqs.sort((a, b) => peso((a.tipoDocumentoNome || '') + ' ' + (a.titulo || '')) - peso((b.tipoDocumentoNome || '') + ' ' + (b.titulo || '')));
      let k = 0;
      for (const a of arqs.slice(0, MAX_DOCS)) {
        prog('Baixando e lendo o documento ' + (++k) + ' de ' + Math.min(arqs.length, MAX_DOCS) + ': ' + String(a.titulo || a.tipoDocumentoNome || '').slice(0, 60));
        const url = a.url || a.uri || (base + '/arquivos/' + a.sequencialDocumento), tit = [a.tipoDocumentoNome, a.titulo].filter(Boolean).join(' · ') || ('Documento ' + a.sequencialDocumento);
        try { const b = await baixar(url); (await extrair(b.buf, tit + (b.nome ? ' (' + b.nome + ')' : ''), 0)).forEach(x => docs.push(x)); }
        catch (e) { fontes.push({ nome: tit, obs: 'não baixou: ' + e.message }); }
      }
      if (!compra && !arqs.length && !envios.length) throw { status: 404, erro: 'Não encontrei este edital no PNCP (nem dados nem arquivos). Confira o link ou envie o PDF.' };
      if (arqs.length > MAX_DOCS) fontes.push({ nome: (arqs.length - MAX_DOCS) + ' documento(s) a mais no PNCP', obs: 'não lidos (limite de ' + MAX_DOCS + ')' });
      const cnpjOrg = dig((compra && compra.orgaoEntidade && compra.orgaoEntidade.cnpj) || id.cnpj);
      prog('Procurando contratos parecidos do mesmo órgão');
      try { contratos = await contratosOrgao(cnpjOrg, (compra && compra.objetoCompra) || ''); } catch (e) { /* sem histórico */ }
    }
    let soma = 0;
    if (envios.length) prog('Lendo os arquivos enviados');
    for (const a of envios) {
      const b = Buffer.from(String(a.b64 || '').replace(/^data:[^,]*,/, ''), 'base64');
      if (!b.length) continue; soma += b.length;
      if (soma > 30 * 1024 * 1024) { fontes.push({ nome: a.nome || 'arquivo', obs: 'passou de 30 MB no total; não lido' }); continue; }
      (await extrair(b, 'Enviado pelo usuário: ' + (a.nome || 'arquivo'), 0)).forEach(x => docs.push(x));
    }

    /* monta o pedido para a IA, cabendo no limite de texto */
    const LIM = parseInt(E.LIC_RESUMO_MAX_CHARS, 10) || 320000;
    const partes = [];
    if (compra) {
      const u = compra.unidadeOrgao || {}, o = compra.orgaoEntidade || {};
      partes.push('## Dados oficiais do PNCP\n' + JSON.stringify({
        orgao: o.razaoSocial, cnpj_orgao: o.cnpj, unidade: u.nomeUnidade, municipio: u.municipioNome, uf: u.ufSigla, numero: compra.numeroCompra, ano: compra.anoCompra, processo: compra.processo,
        modalidade: compra.modalidadeNome, modo_disputa: compra.modoDisputaNome, amparo_legal: compra.amparoLegal && compra.amparoLegal.nome, srp: compra.srp, situacao: compra.situacaoCompraNome,
        objeto: compra.objetoCompra, informacao_complementar: compra.informacaoComplementar, valor_total_estimado: compra.valorTotalEstimado, orcamento_sigiloso: compra.orcamentoSigilosoDescricao,
        publicacao: compra.dataPublicacaoPncp, abertura_propostas: compra.dataAberturaProposta, encerramento_propostas: compra.dataEncerramentoProposta, sistema_origem: compra.linkSistemaOrigem
      }, null, 1));
    }
    if (itens.length) partes.push('## Itens cadastrados no PNCP\n' + itens.slice(0, 80).map(i => '- item ' + i.numeroItem + ': ' + String(i.descricao || '').replace(/\s+/g, ' ').slice(0, 400) + ' | qtd ' + i.quantidade + ' ' + (i.unidadeMedida || '') + ' | unitário R$ ' + (i.valorUnitarioEstimado || 0) + ' | total R$ ' + (i.valorTotal || 0) + ' | ' + [i.criterioJulgamentoNome, i.tipoBeneficioNome, i.orcamentoSigiloso ? 'orçamento sigiloso' : ''].filter(Boolean).join(' | ')).join('\n'));
    if (contratos.length) partes.push('## Contratos do mesmo órgão para serviços parecidos (PNCP, últimos 24 meses)\n' + contratos.map(c => '- ' + c.fornecedor + ' (CNPJ ' + c.cnpj + '): ' + c.objeto + ' | valor global R$ ' + c.valorGlobal + (c.parcela ? ' | parcela R$ ' + c.parcela : '') + ' | vigência ' + c.inicio + ' a ' + c.fim).join('\n'));
    const cct = pisosCCT();
    if (cct) partes.push('## CCTs e pisos que a nossa empresa já usa (referência para comparar custos; podem não valer na base territorial do edital)\n' + cct);
    if (ctx) partes.push('## Observações da nossa empresa (considere na estratégia)\n' + ctx);
    let usado = partes.join('\n\n').length;
    const pdfs = [];
    /* divide o limite de leitura entre os documentos: os curtos entram inteiros, os longos dividem o que sobra (assim o edital não fica de fora por causa de um TR enorme) */
    const comTexto = [];
    for (const x of docs) {
      if (x.pdf && pdfs.length < 2 && pdfs.reduce((a, p) => a + p.length, 0) + x.pdf.length < 20 * 1024 * 1024) { pdfs.push(x.pdf); fontes.push({ nome: x.nome, obs: 'PDF escaneado: enviado como imagem para a IA ler' }); continue; }
      if (!x.texto) { fontes.push({ nome: x.nome, obs: x.obs || 'sem texto' }); continue; }
      comTexto.push(x);
    }
    let sobra = Math.max(0, LIM - usado - comTexto.length * 200);
    const cota = new Map();
    comTexto.slice().sort((a, b) => a.texto.length - b.texto.length).forEach((x, i, arr) => { const c = Math.min(x.texto.length, Math.floor(sobra / (arr.length - i))); cota.set(x, c); sobra -= c; });
    for (const x of comTexto) {
      const c = cota.get(x);
      if (c < 2000) { fontes.push({ nome: x.nome, obs: 'não coube no limite de leitura' }); continue; }
      const t = x.texto.length > c ? x.texto.slice(0, c) : x.texto;
      partes.push('## Documento: ' + x.nome + (t.length < x.texto.length ? ' (lido em parte: primeiros ' + Math.round(t.length / x.texto.length * 100) + '%)' : '') + '\n' + t);
      fontes.push({ nome: x.nome, chars: t.length, obs: t.length < x.texto.length ? 'lido em parte (' + Math.round(t.length / x.texto.length * 100) + '%)' : (x.obs || '') });
    }
    if (!docs.some(x => x.texto || x.pdf) && !compra) throw { status: 400, erro: 'Não consegui ler nenhum dos arquivos enviados.' };
    if (!docs.some(x => x.texto || x.pdf)) partes.push('## Aviso\nNenhum documento do edital pôde ser lido. Faça o resumo só com os dados do PNCP e deixe claro em "lacunas" o que falta.');

    const conteudo = pdfs.map(b => ({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b.toString('base64') } }));
    conteudo.push({ type: 'text', text: 'Hoje é ' + new Date().toISOString().slice(0, 10) + '. Faça o resumo de decisão desta licitação.\n\n' + partes.join('\n\n') });
    prog('A IA está analisando o edital (costuma levar de 1 a 4 minutos)');
    const ia = await chamarIA(conteudo, prog);
    const s = conferir(ia.dados);
    if (ia.cortado) s.avisos.push('O resumo ficou longo e pode ter sido cortado no fim.');

    const r = {
      ok: true, gerado: new Date().toISOString(), resumo: s, fontes: fontes, contratos: contratos,
      pncp: id ? { link: 'https://pncp.gov.br/app/editais/' + id.cnpj + '/' + id.ano + '/' + id.seq, orgao: (compra && compra.orgaoEntidade || {}).razaoSocial || '', objeto: compra && compra.objetoCompra || '', valor: compra && compra.valorTotalEstimado || null,
        encerramento: (compra || {}).dataEncerramentoProposta || '', uf: ((compra || {}).unidadeOrgao || {}).ufSigla || '', cidade: ((compra || {}).unidadeOrgao || {}).municipioNome || '', numero: compra && compra.numeroCompra ? compra.numeroCompra + '/' + compra.anoCompra : '', modalidade: (compra || {}).modalidadeNome || '' } : null
    };
    if (chave && !envios.length && !ctx) { cache.set(chave, { t: Date.now(), r: r }); if (cache.size > 100) cache.delete(cache.keys().next().value); }
    return r;
  }

  /* trabalho em segundo plano: a tela recebe um número de pedido e pergunta o andamento a cada poucos segundos
     (assim não depende de uma conexão aberta por vários minutos, que proxies e navegadores costumam derrubar) */
  const jobs = new Map();
  function limpaJobs() { const lim = Date.now() - 3600e3; for (const [k, v] of jobs) if (v.t < lim) jobs.delete(k); }
  async function resumo(d) {
    d = d || {};
    if (d.job) {
      const j = jobs.get(String(d.job));
      if (!j) throw { status: 404, erro: 'Este pedido de resumo não existe mais (o servidor reiniciou?). Clique em "Gerar resumo" de novo.' };
      if (j.estado === 'pronto') { jobs.delete(String(d.job)); return j.r; }
      if (j.estado === 'erro') { jobs.delete(String(d.job)); throw { status: j.status || 502, erro: j.erro }; }
      return { ok: true, job: d.job, rodando: true, etapa: j.etapa, segundos: Math.round((Date.now() - j.t) / 1000) };
    }
    const id = ids(d), envios = Array.isArray(d.arquivos) ? d.arquivos : [], ctx = String(d.contexto || '').trim();
    const chave = id ? id.cnpj + '/' + id.ano + '/' + id.seq : '';
    if (chave && !envios.length && !ctx && !d.refazer) { const c = cache.get(chave); if (c && Date.now() - c.t < 12 * 3600e3) return Object.assign({ cache: true }, c.r); }
    if (!id && !envios.length) throw { status: 400, erro: 'Cole o link do edital no PNCP ou envie o PDF do edital.' };
    limpaJobs();
    const nj = Date.now().toString(36) + Math.random().toString(36).slice(2, 8), j = { estado: 'rodando', etapa: 'Começando', t: Date.now() };
    jobs.set(nj, j);
    executar(d, e => { j.etapa = e; }).then(r => { j.estado = 'pronto'; j.r = r; }, e => { console.error('[resumo]', e && e.erro || e); j.estado = 'erro'; j.status = e && e.status; j.erro = (e && e.erro) || 'Falha ao gerar o resumo: ' + ((e && e.message) || 'erro desconhecido'); });
    return { ok: true, job: nj, rodando: true, etapa: j.etapa, segundos: 0 };
  }

  return { resumo, executar, ids, extrair, unzip, conferir };
};
