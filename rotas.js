'use strict';
/*
  AXIS — roteirização do vale-transporte (rota /rotas/vt).
  Consulta a Routes API do Google (transporte público) entre a casa do funcionário e o posto:
  ida chegando no horário de entrada e volta saindo no horário de saída, com rotas alternativas
  (todas as conduções, só ônibus e só metrô/trem) e a distância a pé.
  Quem calcula o custo é a tela do AXIS, com a tabela de tarifas do VT da empresa.
  Precisa no servidor UMA destas chaves (nunca no HTML):
    HERE_API_KEY     HERE Technologies, plano gratuito "Limited" (sem cartão de crédito) — usada se estiver configurada
    GOOGLE_MAPS_KEY  Google Cloud com a "Routes API" ativada (exige conta de faturamento)
*/
const URLR = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const MASK = ['routes.duration', 'routes.distanceMeters', 'routes.travelAdvisory.transitFare', 'routes.legs.steps.travelMode', 'routes.legs.steps.distanceMeters',
  'routes.legs.steps.staticDuration', 'routes.legs.steps.transitDetails'].join(',');
const RAIL = ['SUBWAY', 'TRAIN', 'LIGHT_RAIL', 'RAIL', 'HEAVY_RAIL', 'COMMUTER_TRAIN', 'METRO_RAIL', 'MONORAIL', 'TRAM', 'HIGH_SPEED_TRAIN', 'LONG_DISTANCE_TRAIN'];

module.exports = function ({ E }) {
  const seg = s => Math.round(parseFloat(String(s || '0').replace('s', '')) || 0);
  const hhmm = h => { const m = /(\d{1,2})\s*[:hH]\s*(\d{2})?/.exec(String(h || '')); return m ? [Math.min(23, +m[1]), +(m[2] || 0)] : null; };
  /* próxima terça/quarta/quinta (evita horários de fim de semana e feriado de segunda/sexta), no fuso de Brasília */
  function dia(h, mais) {
    const d = new Date(Date.now() - 3 * 3600e3); d.setUTCDate(d.getUTCDate() + 1);
    while ([2, 3, 4].indexOf(d.getUTCDay()) < 0) d.setUTCDate(d.getUTCDate() + 1);
    d.setUTCDate(d.getUTCDate() + (mais || 0));
    const p = n => String(n).padStart(2, '0');
    return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + 'T' + p(h[0]) + ':' + p(h[1]) + ':00-03:00';
  }
  async function chama(corpo) {
    const r = await fetch(URLR, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': E.GOOGLE_MAPS_KEY, 'X-Goog-FieldMask': corpo.travelMode === 'WALK' ? 'routes.duration,routes.distanceMeters' : MASK }, body: JSON.stringify(corpo) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const m = (j.error && j.error.message) || ('HTTP ' + r.status); throw { status: 502, erro: 'Google Rotas: ' + m }; }
    return j.routes || [];
  }
  function simplifica(rt) {
    const st = [];
    (rt.legs || []).forEach(l => (l.steps || []).forEach(s => {
      if (s.travelMode === 'TRANSIT' && s.transitDetails) {
        const t = s.transitDetails, ln = t.transitLine || {}, v = (ln.vehicle || {}).type || 'BUS', sd = t.stopDetails || {};
        st.push({ tipo: RAIL.indexOf(v) >= 0 ? 'trilho' : 'onibus', veiculo: v, linha: ln.nameShort || ln.name || '', nome: ln.name || '', agencia: ((ln.agencies || [])[0] || {}).name || '',
          de: (sd.departureStop || {}).name || '', para: (sd.arrivalStop || {}).name || '', partida: sd.departureTime || '', chegada: sd.arrivalTime || '', paradas: t.stopCount || 0, sentido: t.headsign || '', dur: seg(s.staticDuration) });
      } else {
        const u = st[st.length - 1];
        if (u && u.tipo === 'pe') { u.m += s.distanceMeters || 0; u.dur += seg(s.staticDuration); } else st.push({ tipo: 'pe', m: s.distanceMeters || 0, dur: seg(s.staticDuration) });
      }
    }));
    const f = (rt.travelAdvisory || {}).transitFare;
    return { dur: seg(rt.duration), m: rt.distanceMeters || 0, pe: st.filter(x => x.tipo === 'pe').reduce((a, x) => a + x.m, 0), google: f && f.units != null ? (+f.units || 0) + (+f.nanos || 0) / 1e9 : null, passos: st };
  }
  async function trajetos(origem, destino, quando) {
    const base = { origin: { address: origem }, destination: { address: destino }, travelMode: 'TRANSIT', computeAlternativeRoutes: true, languageCode: 'pt-BR', regionCode: 'BR', units: 'METRIC' };
    Object.assign(base, quando);
    const modos = [null, ['BUS'], ['SUBWAY', 'TRAIN', 'LIGHT_RAIL', 'RAIL']];
    const res = await Promise.all(modos.map(m => chama(m ? Object.assign({}, base, { transitPreferences: { allowedTravelModes: m } }) : base).catch(e => { if (!m) throw e; return []; })));
    const vis = {}, out = [];
    res.forEach(l => l.forEach(r => { const s = simplifica(r), k = s.passos.filter(x => x.tipo !== 'pe').map(x => x.agencia + ':' + x.linha).join('>');
      if (!s.passos.some(x => x.tipo !== 'pe') || vis[k]) return; vis[k] = 1; out.push(s); }));
    return out.sort((a, b) => a.dur - b.dur).slice(0, 8);
  }
  /* ---------- HERE (plano gratuito, sem cartão) ---------- */
  const TRILHO_HERE = ['subway', 'cityTrain', 'regionalTrain', 'intercityTrain', 'highSpeedTrain', 'lightRail', 'monorail', 'inclined', 'aerial', 'ferry'];
  async function hereGet(url) {
    const r = await fetch(url + (url.indexOf('?') >= 0 ? '&' : '?') + 'apiKey=' + encodeURIComponent(E.HERE_API_KEY));
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw { status: 502, erro: 'HERE: ' + (j.title || j.error_description || j.error || ('HTTP ' + r.status)) + (j.cause ? ' (' + j.cause + ')' : '') };
    return j;
  }
  async function geocode(end) {
    const j = await hereGet('https://geocode.search.hereapi.com/v1/geocode?lang=pt-BR&in=countryCode:BRA&q=' + encodeURIComponent(end));
    const it = (j.items || [])[0];
    if (!it || !it.position) throw { status: 404, erro: 'Não encontrei no mapa o endereço: ' + end + '. Confira número, cidade e CEP.' };
    return it.position.lat + ',' + it.position.lng;
  }
  function simplificaHere(rt) {
    const st = [];
    (rt.sections || []).forEach(s => {
      const ts = s.travelSummary || s.summary || {}, dur = ts.duration || 0;
      if (s.type === 'transit' && s.transport) {
        const t = s.transport, mo = t.mode || 'bus', tri = TRILHO_HERE.indexOf(mo) >= 0;
        st.push({ tipo: tri ? 'trilho' : 'onibus', veiculo: mo === 'subway' ? 'SUBWAY' : tri ? 'TRAIN' : 'BUS', linha: t.shortName || t.name || '', nome: t.longName || t.name || '', agencia: (s.agency || {}).name || '',
          de: ((s.departure || {}).place || {}).name || '', para: ((s.arrival || {}).place || {}).name || '', partida: (s.departure || {}).time || '', chegada: (s.arrival || {}).time || '', paradas: (s.intermediateStops || []).length + 1, sentido: t.headsign || '', dur: dur });
      } else {
        const u = st[st.length - 1], m = ts.length || 0;
        if (u && u.tipo === 'pe') { u.m += m; u.dur += dur; } else st.push({ tipo: 'pe', m: m, dur: dur });
      }
    });
    const secs = rt.sections || [], ini = secs[0] && secs[0].departure && secs[0].departure.time, fim = secs.length && secs[secs.length - 1].arrival && secs[secs.length - 1].arrival.time;
    const total = ini && fim ? Math.round((new Date(fim) - new Date(ini)) / 1000) : st.reduce((a, x) => a + x.dur, 0);
    let pre = 0, todos = true;
    secs.filter(s => s.type === 'transit').forEach(s => { const f = (s.fares || [])[0]; if (f && f.price && f.price.value != null) pre += +f.price.value; else todos = false; });
    return { dur: total, m: st.reduce((a, x) => a + (x.m || 0), 0), pe: st.filter(x => x.tipo === 'pe').reduce((a, x) => a + x.m, 0), google: todos && pre ? pre : null, passos: st };
  }
  async function trajetosHere(o, dd, q) {
    const base = 'https://transit.router.hereapi.com/v8/routes?origin=' + o + '&destination=' + dd + '&alternatives=5&lang=pt-BR&return=travelSummary,fares,intermediate&' + q;
    const modos = ['', '&modes=bus', '&modes=-bus'];
    const res = await Promise.all(modos.map(m => hereGet(base + m).catch(e => { if (!m) throw e; return {}; })));
    const vis = {}, out = [];
    res.forEach(j => {
      if (!m0(j) && (j.notices || []).some(n => /coverage/i.test(n.code || n.title || ''))) throw { status: 404, erro: 'A HERE não tem transporte público mapeado nessa região.' };
      (j.routes || []).forEach(r => { const s = simplificaHere(r), k = s.passos.filter(x => x.tipo !== 'pe').map(x => x.agencia + ':' + x.linha).join('>');
        if (!s.passos.some(x => x.tipo !== 'pe') || vis[k]) return; vis[k] = 1; out.push(s); });
    });
    return out.sort((a, b) => a.dur - b.dur).slice(0, 8);
  }
  function m0(j) { return (j.routes || []).length; }
  async function vtHere(origem, destino, chegar, sair, vira) {
    const [o, dd] = await Promise.all([geocode(origem), geocode(destino)]);
    const [ida, volta, pe] = await Promise.all([
      trajetosHere(o, dd, 'arrivalTime=' + encodeURIComponent(dia(chegar))),
      trajetosHere(dd, o, 'departureTime=' + encodeURIComponent(dia(sair, vira ? 1 : 0))),
      hereGet('https://router.hereapi.com/v8/routes?transportMode=pedestrian&origin=' + o + '&destination=' + dd + '&return=summary').then(j => { const s = ((j.routes || [])[0] || {}).sections || []; return s.length ? { m: s.reduce((a, x) => a + ((x.summary || {}).length || 0), 0), dur: s.reduce((a, x) => a + ((x.summary || {}).duration || 0), 0) } : null; }).catch(() => null)
    ]);
    return { ida, volta, pe, fonte: 'HERE' };
  }

  async function vt(d) {
    if (!E.HERE_API_KEY && !E.GOOGLE_MAPS_KEY) throw { status: 500, erro: 'Falta a chave de mapas no servidor do AXIS: configure HERE_API_KEY (gratuita, sem cartão) ou GOOGLE_MAPS_KEY.' };
    const origem = String(d.origem || '').trim(), destino = String(d.destino || '').trim();
    if (origem.length < 8 || destino.length < 8) throw { status: 400, erro: 'Informe o endereço do funcionário e o do posto.' };
    const ent = hhmm(d.entrada) || [8, 0], sai = hhmm(d.saida) || [17, 0];
    /* chega 10 min antes da entrada; sai 10 min depois do fim do turno (turno que vira a noite volta no dia seguinte) */
    const chegar = ent[1] >= 10 ? [ent[0], ent[1] - 10] : [(ent[0] + 23) % 24, ent[1] + 50];
    const sair = sai[1] <= 49 ? [sai[0], sai[1] + 10] : [(sai[0] + 1) % 24, sai[1] - 50];
    const vira = sai[0] * 60 + sai[1] <= ent[0] * 60 + ent[1];
    if (E.HERE_API_KEY) {
      const h = await vtHere(origem, destino, chegar, sair, vira);
      if (!h.ida.length && !h.volta.length) throw { status: 404, erro: 'Não encontrei transporte público entre esses endereços. Confira os endereços (número, cidade e CEP).' };
      return Object.assign({ ok: true, consultado: new Date().toISOString() }, h);
    }
    const [ida, volta, pe] = await Promise.all([
      trajetos(origem, destino, { arrivalTime: dia(chegar) }),
      trajetos(destino, origem, { departureTime: dia(sair, vira ? 1 : 0) }),
      chama({ origin: { address: origem }, destination: { address: destino }, travelMode: 'WALK', languageCode: 'pt-BR' }).then(l => l[0] ? { m: l[0].distanceMeters || 0, dur: seg(l[0].duration) } : null).catch(() => null)
    ]);
    if (!ida.length && !volta.length) throw { status: 404, erro: 'O Google não encontrou transporte público entre esses endereços. Confira os endereços (número, cidade e CEP).' };
    return { ok: true, ida, volta, pe, fonte: 'Google', consultado: new Date().toISOString() };
  }
  async function rota(url, corpo) {
    const d = JSON.parse(corpo || '{}');
    if (url === '/rotas/vt') return vt(d);
    throw { status: 404, erro: 'Rota não encontrada.' };
  }
  return { rota, simplifica, simplificaHere };
};
