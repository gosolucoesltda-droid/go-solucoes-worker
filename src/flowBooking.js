// ═══════════════════════════════════════════════════════════
// Endpoint do Flow de agendamento (POST /flows/booking)
// Meta → Railway (aqui) → publicBooking / formPageApi (Base44) → Supabase
//
// - Descriptografa (RSA-OAEP-SHA256 + AES-128-GCM) e responde cifrado (IV invertido)
// - Responde ao ping de saúde da Meta
// - Ações: INIT, data_exchange e BACK
// - Disponibilidade SEMPRE pelas mesmas funções da página pública (publicBooking);
//   cache curto por token (60s) só das respostas de availability/get_slots.
//   A conferência final (slotStillFree) e a criação são sempre ao vivo.
// ═══════════════════════════════════════════════════════════
const crypto = require('crypto');
const { privateKey } = require('./bookingFlowSetup');
const { DATA_API_VERSION, bookingFields } = require('./bookingFlowJson');

const APP_URL = process.env.APP_URL || 'https://gocrm.base44.app';
const CACHE_TTL_MS = 60 * 1000;
const CACHE_KEEP_MS = 10 * 60 * 1000;
const MSG_ERRO = 'Não consegui carregar os horários. Tente novamente em instantes.';
const SCREENS = ['DATA', 'HORARIO', 'DADOS'];
// Telas do modelo antigo: quem chega com estes ids é atendido pelo fluxo de baixo.
// Qualquer outro id vem do Flow gerado pelo formulário (CALENDARIO/HORARIOS/CONFIRMACAO).
const LEGACY_SCREENS = new Set(['TIPO', 'DURACAO', 'DATA', 'HORARIO', 'DADOS', 'SUCCESS']);
// Telas do agendamento geradas pelo formulário (o resto é tela do formulário)
const BOOKING_SCREENS = new Set(['CALENDARIO', 'HORARIOS', 'CONFIRMACAO', 'SUCESSO']);
const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const WEEKDAYS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

// ── criptografia ──
function decryptRequest(body) {
  const { encrypted_aes_key, encrypted_flow_data, initial_vector } = body || {};
  if (!encrypted_aes_key || !encrypted_flow_data || !initial_vector) throw new Error('payload incompleto');
  const aesKey = crypto.privateDecrypt(
    { key: privateKey(), padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from(encrypted_aes_key, 'base64'),
  );
  const buf = Buffer.from(encrypted_flow_data, 'base64');
  const iv = Buffer.from(initial_vector, 'base64');
  const decipher = crypto.createDecipheriv('aes-128-gcm', aesKey, iv);
  decipher.setAuthTag(buf.subarray(-16));
  const json = Buffer.concat([decipher.update(buf.subarray(0, -16)), decipher.final()]).toString('utf8');
  return { body: JSON.parse(json), aesKey, iv };
}

function encryptResponse(obj, aesKey, iv) {
  const flipped = Buffer.from(Array.from(iv).map((b) => ~b & 0xff));
  const cipher = crypto.createCipheriv('aes-128-gcm', aesKey, flipped);
  return Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

// ── métricas por tela (p50/p90 ao vivo vs cache) ──
const timings = { DATA: { live: [], cache: [] }, HORARIO: { live: [], cache: [] }, DADOS: { live: [], cache: [] } };
const cap = (list) => { while (list.length > 500) list.shift(); };

function record(screen, source, ms, meta = {}) {
  const bucket = timings[screen]?.[source];
  if (bucket) { bucket.push(ms); cap(bucket); }
  if (meta.pool) {
    meta.pool.query(
      `insert into whatsapp_flow_timings (connection_id, screen, action, source, ms) values ($1,$2,$3,$4,$5)`,
      [(meta.connectionId || '').slice(0, 40), screen, String(meta.action || '').slice(0, 24), source, ms],
    ).catch(() => {});
  }
}

function percentile(list, p) {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

function bookingMetrics() {
  const out = { ok: true, since_boot_ms: Date.now() - bootedAt, screens: {} };
  for (const screen of SCREENS) {
    out.screens[screen] = {};
    for (const source of ['live', 'cache']) {
      const list = timings[screen][source];
      out.screens[screen][source] = { n: list.length, p50: percentile(list, 50), p90: percentile(list, 90) };
    }
  }
  return out;
}
const bootedAt = Date.now();

// ── cache curto por token + tipo/duração (nunca usado para confirmar/criar) ──
const linkCache = new Map(); // chave -> { at, value }
const cacheKey = (token, kind, extra = '') => `${token}|${kind}|${extra}`;
function cacheGet(key) {
  const hit = linkCache.get(key);
  return hit && Date.now() - hit.at < CACHE_TTL_MS ? hit.value : null;
}
function cacheSet(key, value) {
  const now = Date.now();
  if (linkCache.size > 500) {
    for (const [k, entry] of linkCache) if (now - entry.at > CACHE_KEEP_MS) linkCache.delete(k);
  }
  linkCache.set(key, { at: now, value });
}
function readAvailability(token, tipoId, duracao) {
  return cacheGet(cacheKey(token, 'avail', `${tipoId || ''}:${duracao || ''}`));
}
function writeAvailability(token, tipoId, duracao, days) {
  cacheSet(cacheKey(token, 'avail', `${tipoId || ''}:${duracao || ''}`), days);
}
// Janela de datas permitida pelo tipo (antecedência mín./máx.), vinda do publicBooking.
function writeWindow(token, kind, extra, win) {
  cacheSet(cacheKey(token, kind, extra), win);
}
function readWindow(token, kind, extra) {
  return cacheGet(cacheKey(token, kind, extra)) || null;
}
/** Horário: janela do tipo + duração escolhida. */
const winFor = (link, sel = {}) =>
  readWindow(link?.token, 'win', `${sel?.tipo || ''}:${sel?.duracao || ''}`) || {};
/** Período: janela do tipo (entrada/saída). */
const winPeriodoFor = (link, tipoId) => readWindow(link?.token, 'pwin', tipoId || '') || {};
function readSlots(token, date, tipoId, duracao) {
  return cacheGet(cacheKey(token, 'slots', `${date}:${tipoId || ''}:${duracao || ''}`));
}
function writeSlots(token, date, tipoId, duracao, slots) {
  cacheSet(cacheKey(token, 'slots', `${date}:${tipoId || ''}:${duracao || ''}`), slots);
}
function readPage(token) {
  return cacheGet(cacheKey(token, 'page'));
}
function writePage(token, page) {
  cacheSet(cacheKey(token, 'page'), page);
}

// ── chamadas ao Base44 (mesmas funções da página pública) ──
async function bookingApi(body, timeout = 4500) {
  const res = await fetch(`${APP_URL}/functions/publicBooking`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const data = await res.json().catch(() => null);
  if (!data?.ok) throw new Error(data?.error || `publicBooking HTTP ${res.status}`);
  return data;
}

// Confirmação: cria o agendamento e retoma o fluxo na mesma hora (sem esperar o nfm_reply).
async function submitAnswers(link, blockId, { date, time, note, tipoId, duracao, fields, contactName, contactEmail }) {
  const res = await fetch(`${APP_URL}/functions/formPageApi`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'submit', token: link.token,
      answers: {
        [blockId]: {
          date, time, note: note || '', confirmed: true,
          tipo_id: tipoId || '', duracao: duracao ? Number(duracao) : null,
          // Respostas dos campos configurados no bloco (nome, e-mail, observação…)
          fields: fields || {},
          // Nome e e-mail respondidos no formulário: vão para o agendamento
          ...(contactName ? { contact_name: contactName } : {}),
          ...(contactEmail ? { contact_email: contactEmail } : {}),
        },
      },
    }),
    signal: AbortSignal.timeout(9000),
  });
  return (await res.json().catch(() => null)) || { ok: false, error: 'submit_failed' };
}

// ── dados do link ──
async function getLink(pool, token) {
  const { rows } = await pool.query(`select * from form_links where token = $1 limit 1`, [token]);
  return rows[0] || null;
}

const mask = (token) => `${String(token || '').slice(0, 6)}…`;
const brtToday = () => new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
const longLabel = (date) => {
  const [, m, d] = String(date).split('-').map(Number);
  return `${d} de ${MONTHS[m - 1] || ''}`;
};
const shortLabel = (date) => {
  const dt = new Date(`${date}T12:00:00-03:00`);
  return `${WEEKDAYS[dt.getUTCDay()]}, ${String(date).slice(8, 10)}/${String(date).slice(5, 7)}`;
};
const slotsLabel = (n) => `${n} ${n === 1 ? 'horário livre' : 'horários livres'}`;

function bookingBlockOf(link) {
  for (const screen of link?.form_snapshot?.screens || []) {
    for (const block of screen.blocks || []) if (block.kind === 'agendamento') return block;
  }
  return null;
}

// ── tipo e duração (resolvidos no envio do bloco e congelados no link) ──
const bookingCfg = (link) => bookingBlockOf(link)?.booking || {};

function tipoDoBloco(cfg) {
  if (!cfg?.tipo_id) return null;
  return {
    id: String(cfg.tipo_id),
    nome: String(cfg.tipo_nome || ''),
    modo: cfg.tipo_modo === 'cliente_escolhe' ? 'cliente_escolhe' : 'fixa',
    opcoes_duracao: cfg.opcoes_duracao || [],
    duracao_minutos: Number(cfg.duracao) || 0,
  };
}

const opcoesDe = (tipo) => (tipo?.opcoes_duracao || [])
  .map((o) => Number(o?.minutos)).filter((n) => n > 0);

function duracaoTexto(min) {
  const n = Number(min) || 0;
  if (!n) return '';
  const h = Math.floor(n / 60);
  const m = n % 60;
  if (!h) return `${m}min`;
  return m ? `${h}h${String(m).padStart(2, '0')}` : `${h}h`;
}

function tipoScreenData(tipos, error) {
  return {
    tipos: (tipos || []).map((t) => ({ id: String(t.id), title: String(t.nome || ''), description: String(t.descricao || '') })),
    has_error: !!error,
    error: error || '',
  };
}

function duracaoScreenData(tipo, error) {
  return {
    tipo: String(tipo?.id || ''),
    tipo_label: tipo?.nome ? `Duração — ${tipo.nome}` : 'Escolha a duração',
    duracoes: opcoesDe(tipo).map((m) => ({ id: String(m), title: duracaoTexto(m) })),
    has_error: !!error,
    error: error || '',
  };
}

/** Tipo escolhido na tela (lista pública do calendário). */
async function tipoDaTela(link, ctx, id) {
  const page = await pageFor(link, ctx);
  const hit = (page?.tipos || []).find((t) => String(t.id) === String(id || ''));
  if (!hit) return null;
  return {
    id: String(hit.id), nome: String(hit.nome || ''),
    modo: hit.modo === 'cliente_escolhe' ? 'cliente_escolhe' : 'fixa',
    opcoes_duracao: hit.opcoes_duracao || [],
  };
}

/** Tipos ativos do calendário (só quando o bloco não define o tipo). */
async function pageFor(link, ctx) {
  const cached = readPage(link.token);
  if (cached) return cached;
  const started = Date.now();
  const res = await bookingApi({ action: 'get_page', slug: bookingCfg(link).slug || '' });
  writePage(link.token, res);
  record('TIPO', 'live', Date.now() - started, ctx.meta);
  return res;
}

function errorScreen(message, screen = 'DATA') {
  if (screen === 'HORARIO') {
    return { screen: 'HORARIO', data: { date: brtToday(), date_label: 'Escolha um horário', times: [], has_error: true, error: message } };
  }
  return {
    screen: 'DATA',
    data: {
      mode_calendar: false, mode_list: false, min_date: brtToday(), max_date: brtToday(),
      unavailable: [], days: [], has_error: true, error: message,
    },
  };
}

function dataScreenData(link, days, error, sel = {}) {
  const block = bookingBlockOf(link) || {};
  const listMode = block?.booking?.date_format === 'list';
  const open = (days || []).filter((d) => (d.slots || []).length);
  let msg = error || '';
  if (!open.length && !msg) msg = 'Sem horários livres nos próximos dias.';
  // Tipo e duração viajam com a tela para o passo seguinte
  const carry = { tipo: sel?.tipo || '', duracao: sel?.duracao || '', tipo_label: sel?.label || '' };
  // Calendário: a janela vem da antecedência do tipo, não do tamanho da lista carregada
  const win = winFor(link, sel);
  const minDate = win.min_date || brtToday();
  const maxDate = win.max_date || ((days || []).length ? days[days.length - 1].date : brtToday());

  if (listMode) {
    return {
      ...carry,
      mode_calendar: false, mode_list: true,
      min_date: minDate, max_date: maxDate,
      unavailable: [],
      days: open.slice(0, 10).map((d) => ({ id: d.date, title: shortLabel(d.date), description: slotsLabel(d.slots.length) })),
      has_error: !!msg, error: msg,
    };
  }
  return {
    ...carry,
    mode_calendar: true, mode_list: false,
    min_date: minDate,
    max_date: maxDate,
    unavailable: (days || []).filter((d) => !(d.slots || []).length).map((d) => d.date),
    days: [],
    has_error: !!msg, error: msg,
  };
}

async function availabilityFor(link, ctx, sel = {}) {
  const tipoId = sel.tipo || '';
  const duracao = sel.duracao || '';
  const cached = readAvailability(link.token, tipoId, duracao);
  if (cached) {
    record('DATA', 'cache', Date.now() - ctx.t0, ctx.meta);
    return cached;
  }
  const started = Date.now();
  const res = await bookingApi({
    action: 'availability', slug: bookingBlockOf(link)?.booking?.slug || '', days: 60,
    tipo_agendamento_id: tipoId || null,
    duracao_substituta: duracao ? Number(duracao) : null,
  });
  const days = res.days || [];
  writeAvailability(link.token, tipoId, duracao, days);
  if (res.min_date || res.max_date) {
    writeWindow(link.token, 'win', `${tipoId || ''}:${duracao || ''}`, {
      min_date: res.min_date || null, max_date: res.max_date || null,
    });
  }
  record('DATA', 'live', Date.now() - started, ctx.meta);
  return days;
}

async function slotsFor(link, date, ctx, sel = {}) {
  const tipoId = sel.tipo || '';
  const duracao = sel.duracao || '';
  const fromAvailability = (readAvailability(link.token, tipoId, duracao) || []).find((d) => d.date === date);
  if (fromAvailability) {
    record('HORARIO', 'cache', Date.now() - ctx.t0, ctx.meta);
    return fromAvailability.slots || [];
  }
  const cached = readSlots(link.token, date, tipoId, duracao);
  if (cached) {
    record('HORARIO', 'cache', Date.now() - ctx.t0, ctx.meta);
    return cached;
  }
  const started = Date.now();
  const res = await bookingApi({
    action: 'get_slots', slug: bookingBlockOf(link)?.booking?.slug || '', date,
    tipo_agendamento_id: tipoId || null,
    duracao_substituta: duracao ? Number(duracao) : null,
  });
  const slots = res.slots || [];
  writeSlots(link.token, date, tipoId, duracao, slots);
  record('HORARIO', 'live', Date.now() - started, ctx.meta);
  return slots;
}

function horarioData(link, date, slots, error, sel = {}) {
  return {
    date,
    date_label: `${longLabel(date)} — escolha um horário`,
    times: (slots || []).map((t) => ({ id: t, title: t })),
    tipo: sel?.tipo || '',
    duracao: sel?.duracao || '',
    tipo_label: sel?.label || '',
    has_error: !!error,
    error: error || '',
  };
}

function dadosData(link, { date, time, values, sel }, error) {
  const block = bookingBlockOf(link) || {};
  const contact = link?.form_snapshot?.contact || {};
  const fields = bookingFields(block);
  const who = String(values?.nome || contact?.nome || 'seu contato');
  const resumo = [sel?.label || '', sel?.duracao ? duracaoTexto(Number(sel.duracao)) : ''].filter(Boolean).join(' · ');
  const data = {
    date,
    time,
    tipo: sel?.tipo || '',
    duracao: sel?.duracao || '',
    resumo_tipo: resumo,
    has_resumo: !!resumo,
    summary: `${longLabel(date)}, às ${time}`,
    who: `Agendando como ${who}`,
    has_error: !!error,
    error: error || '',
  };
  // Valor inicial de cada campo configurado (o que o contato já digitou volta ao erro)
  const known = { nome: contact?.nome || '', email: contact?.email || '', telefone: contact?.telefone || '' };
  for (const f of fields) {
    data[`init_${f.name}`] = String(values?.[f.name] ?? known[f.name] ?? '');
  }
  return data;
}

// ═══ Flow do formulário: calendário e horário na MESMA tela do usuário ═══
// Mesma disponibilidade, mesma chave e mesmo endpoint do modelo antigo.
// O endpoint só devolve dados: INIT (dias), troca de data (horários) e erro.
// A conclusão do formulário NÃO passa por aqui — as respostas chegam pelo
// webhook (nfm_reply) e é ele quem cria o agendamento.
// O modelo antigo continua atendido: os dois convivem pelo id da tela.

/** Duração quando o bloco não fixa uma (usa a padrão do tipo). */
function duracaoPadrao(tipo, cfg) {
  if (cfg?.duracao) return String(cfg.duracao);
  const opts = opcoesDe(tipo);
  if (!opts.length) return String(tipo?.duracao_minutos || '');
  const padrao = (tipo?.opcoes_duracao || []).find((o) => o?.padrao && Number(o.minutos) > 0);
  const escolhida = padrao ? Number(padrao.minutos) : opts[0];
  if (opts.length > 1) console.warn(`[FLOW-BOOKING] duração não fixada no bloco — usando ${escolhida}min`);
  return String(escolhida);
}

/** Tipo: o do bloco ou, na falta, o único/reserva do calendário (com aviso no log). */
async function resolverTipo(link, cfg) {
  const doBloco = tipoDoBloco(cfg);
  if (doBloco) return doBloco;
  const page = await pageFor(link, { meta: {} }).catch(() => null);
  const tipos = page?.tipos || [];
  const escolhido = (tipos.length === 1 ? tipos[0] : null)
    || tipos.find((t) => String(t.id) === String(cfg?.tipo_reserva_id || ''))
    || tipos[0] || null;
  if (!escolhido) return null;
  if (tipos.length > 1) {
    console.warn(`[FLOW-BOOKING] tipo do bloco não definido — usando ${escolhido.nome} (${escolhido.id})`);
  }
  return {
    id: String(escolhido.id), nome: String(escolhido.nome || ''),
    modo: escolhido.modo === 'cliente_escolhe' ? 'cliente_escolhe' : 'fixa',
    opcoes_duracao: escolhido.opcoes_duracao || [],
    duracao_minutos: Number(escolhido.duracao_minutos) || 0,
  };
}

/** Opções do Dropdown de horário: nenhuma quando o dia não tem vaga. */
function slotOptions(slots) {
  return (slots || []).map((t) => ({ id: String(t), title: String(t) }));
}

/**
 * Dados da tela do calendário — TODOS os campos do data model:
 * dias livres/bloqueados, horários do dia escolhido e o estado do Dropdown.
 * Sem vaga, a mensagem vai no próprio campo (horario_erro), nunca como opção falsa.
 */
function bookingScreenData(days, slots, erro = '', win = {}) {
  const list = days || [];
  const abertos = list.filter((d) => (d.slots || []).length);
  const horarios = slotOptions(slots);
  return {
    // Datas do calendário: antecedência mínima e máxima do tipo (não o fim da lista)
    data_min: win?.min_date || brtToday(),
    data_max: win?.max_date || ((abertos.length ? abertos[abertos.length - 1].date : list[list.length - 1]?.date) || brtToday()),
    dias_indisponiveis: list.filter((d) => !(d.slots || []).length).map((d) => d.date),
    horarios,
    horario_ativo: horarios.length > 0,
    horario_erro: erro || '',
  };
}

/** Data ISO (2026-12-15) → brasileira (15/12/2026). */
function brDate(value) {
  const s = String(value || '').trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  return iso ? `${iso[3]}/${iso[2]}/${iso[1]}` : s;
}

/**
 * Tela de resumo: o texto vai PRONTO, com os dados já preenchidos.
 * O WhatsApp não junta texto fixo com variável na mesma linha, por isso a
 * composição é feita aqui. A observação só aparece quando foi escrita.
 */
function resumoData(data, screens, resumoIdx) {
  const nome = String(data.nome || '').trim();
  const email = String(data.email || '').trim();
  const dia = String(data.data_agendamento || data.date || '');
  // Período: a saída também volta preenchida no resumo (voltar e reabrir a tela)
  const saida = String(data.data_saida || data.saida || '');
  const hora = String(data.horario || data.time || '');
  const obs = String(data.note || data.observacao || '').trim();
  const linhas = [];
  if (nome) linhas.push(`Nome: ${nome}`);
  if (email) linhas.push(`E-mail: ${email}`);
  if (dia) linhas.push(`Data: ${brDate(dia)}`);
  if (saida) linhas.push(`Saída: ${brDate(saida)}`);
  if (hora) linhas.push(`Horário: ${hora}`);
  if (obs) linhas.push(`Observação: ${obs}`);

  // Campos declarados no data model da tela voltam preenchidos (dia e hora em ISO)
  const campos = new Set(['data_agendamento', 'data_saida', 'horario']);
  (screens || []).slice(0, resumoIdx).forEach((s) => {
    (s.blocks || []).forEach((b) => { if (b.name) campos.add(b.name); });
  });
  const valores = { nome, email, data_agendamento: dia, data_saida: saida, horario: hora, note: obs };
  const out = { resumo: linhas.join('\n') };
  for (const k of campos) out[k] = valores[k] ?? '';
  return out;
}

// ═══ Modo período (entrada e saída) ═══
// A disponibilidade continua vindo SÓ de publicBooking (periodo_dias / periodo_check):
// nenhuma regra de agenda é reescrita aqui.

/** Dias em que o cliente pode iniciar a locação (cache curto por token). */
async function periodoDiasFor(link, ctx, tipoId) {
  const key = cacheKey(link.token, 'pdias', tipoId || '');
  const cached = cacheGet(key);
  if (cached) return cached;
  const started = Date.now();
  const res = await bookingApi({
    action: 'periodo_dias', slug: bookingCfg(link).slug || '', days: 60,
    tipo_agendamento_id: tipoId || null,
  });
  const days = res.days || [];
  cacheSet(key, days);
  if (res.min_date || res.max_date) {
    writeWindow(link.token, 'pwin', tipoId || '', {
      min_date: res.min_date || null, max_date: res.max_date || null,
    });
  }
  record('DATA', 'live', Date.now() - started, ctx.meta);
  return days;
}

/** O período escolhido está livre e cumpre o mínimo de diárias? */
function periodoCheckFor(link, { entrada, saida, hora, tipoId }) {
  return bookingApi({
    action: 'periodo_check', slug: bookingCfg(link).slug || '',
    entrada, saida, hora_entrada: hora || null,
    tipo_agendamento_id: tipoId || null,
  });
}

const addDays = (date, n) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/**
 * Mínimo de diárias da data de entrada — mesma regra do agendaPeriodo.ts
 * (regra geral, fim de semana e datas especiais). Serve só para a data mínima
 * de saída no calendário: a conferência oficial é sempre o periodo_check.
 */
function minimoDaEntrada(periodo, entrada) {
  const p = periodo || {};
  let min = Math.max(1, Number(p.minimo) || 1);
  if (!entrada) return min;
  const [y, mo, d] = String(entrada).split('-').map(Number);
  const wd = new Date(Date.UTC(y, (mo || 1) - 1, d || 1, 12)).getUTCDay();
  const fimSemana = [5, 6, 0].includes(wd);
  if (fimSemana && Number(p.minimoFimSemana) > 0) min = Number(p.minimoFimSemana);
  for (const r of p.regras || []) {
    if (r.inicio && entrada < r.inicio) continue;
    if (r.fim && entrada > r.fim) continue;
    if (r.apenasFimSemana && !fimSemana) continue;
    if (Number(r.minimo) > min) min = Number(r.minimo);
  }
  return min;
}

/**
 * Dados da tela do calendário no modo período (TODOS os campos do data model).
 * Sem horários até a data de entrada ser escolhida: a lista sai do servidor,
 * já filtrada pela ocupação do período (ver periodoScreenLive).
 */
function periodoScreenData({ days, periodo, entrada, erroPeriodo, win }) {
  const list = days || [];
  return {
    // Datas do calendário: antecedência mínima e máxima do tipo (não o fim da lista)
    data_min: win?.min_date || brtToday(),
    data_max: win?.max_date || (list.length ? list[list.length - 1].date : brtToday()),
    dias_indisponiveis: list.filter((d) => d.livre !== true).map((d) => d.date),
    // A saída nunca fica antes da entrada: mínimo de diárias daquela entrada
    data_saida_min: entrada ? addDays(entrada, minimoDaEntrada(periodo, entrada)) : brtToday(),
    saida_ativa: !!entrada,
    periodo_erro: erroPeriodo || '',
    horarios: [],
    horario_ativo: false,
    horario_erro: '',
  };
}

/** Horários de entrada livres para a entrada/saída escolhidas (regra no servidor). */
async function periodoHorariosFor(link, { entrada, saida, tipoId }) {
  if (!entrada) return [];
  const res = await bookingApi({
    action: 'periodo_horarios', slug: bookingCfg(link).slug || '',
    entrada, saida: saida || null, tipo_agendamento_id: tipoId || null,
  }).catch(() => null);
  return (res?.horarios || []).filter((h) => h.livre !== false);
}

/**
 * Tela do período com os horários de entrada já filtrados: só aparecem os que
 * estão livres para o período escolhido (reserva existente, limpeza e bloqueio).
 */
async function periodoScreenLive({ link, tipoId, days, periodo, entrada, saida, erroPeriodo }) {
  const livres = await periodoHorariosFor(link, { entrada, saida, tipoId });
  const horarios = livres.map((h) => ({ id: String(h.hora), title: String(h.hora) }));
  return {
    ...periodoScreenData({ days, periodo, entrada, erroPeriodo, win: winPeriodoFor(link, tipoId) }),
    horarios,
    horario_ativo: horarios.length > 0,
    horario_erro: entrada && !horarios.length ? 'Nenhum horário de entrada livre nesse dia' : '',
  };
}

/**
 * Tela do calendário no modo período: entrada e saída na MESMA tela do formulário.
 * - abertura/voltar: dias livres e bloqueados
 * - escolha da entrada: libera a saída a partir do mínimo de diárias
 * - escolha da saída: confere o período (ocupação + mínimo) e devolve o aviso
 */
async function periodStep({ action, screen, data, link, cfg, periodo, ctx, t0, ids, calIdx, calScreen, onCalendar, respostas }) {
  const tipoId = String(cfg?.tipo_id || '');
  const entrada = String(data.data_agendamento || data.entrada || '');
  const saida = String(data.data_saida || data.saida || '');
  const days = await periodoDiasFor(link, ctx, tipoId);
  const win = winPeriodoFor(link, tipoId);

  // Tela anterior ao calendário: entrega a tela do calendário já pronta
  if (!onCalendar) {
    if (action === 'init' || action === 'back') return { screen, data: {} };
    const alvo = ids[ids.indexOf(screen) + 1] || calScreen || screen;
    return { screen: alvo, data: { ...respostas, ...periodoScreenData({ days, periodo, entrada: '', win }) } };
  }

  // Abertura (INIT) e voltar: dias disponíveis, saída ainda desativada
  if (action === 'init' || action === 'back') {
    return { screen, data: { ...respostas, ...periodoScreenData({ days, periodo, entrada: '', win }) } };
  }

  if (action === 'data_exchange') {
    // Botão "Continuar" do calendário: confere o período (com o horário escolhido)
    // e só então mostra o resumo. Datas ocupadas ou abaixo do mínimo voltam na
    // mesma tela, com o aviso no campo da saída.
    if (data.__resumo) {
      const hora = String(data.horario || '') || (periodo?.horarios || [])[0] || '';
      const chk = await periodoCheckFor(link, { entrada, saida, hora, tipoId }).catch(() => null);
      if (chk && chk.livre === false) {
        const erro = chk.erro || 'Essas datas já estão reservadas. Escolha outras datas.';
        console.log(`[FLOW-BOOKING] período recusado entrada=${entrada} saída=${saida} ${hora} token=${mask(link.token)}`);
        return { screen, data: { ...respostas, ...(await periodoScreenLive({ link, tipoId, days, periodo, entrada, saida, erroPeriodo: erro })) } };
      }
      const resumoScreen = ids[calIdx + 1] || null;
      if (resumoScreen) {
        console.log(`[FLOW-BOOKING] período ${entrada} → ${saida} ${hora} → resumo ${resumoScreen} token=${mask(link.token)} ${Date.now() - t0}ms`);
        return {
          screen: resumoScreen,
          data: {
            ...respostas,
            nome: String(data.nome || ''),
            email: String(data.email || ''),
            data_agendamento: entrada,
            data_saida: saida,
            horario: hora,
          },
        };
      }
    }
    // Escolha de entrada/saída: recalcula a data mínima de saída, limpa o aviso e
    // devolve só os horários de entrada livres para o período escolhido
    return { screen, data: { ...respostas, ...(await periodoScreenLive({ link, tipoId, days, periodo, entrada, saida })) } };
  }

  // Conclusão: o agendamento é criado pelo webhook (nfm_reply), não aqui
  if (action === 'complete') return { screen, data: periodoScreenData({ days, periodo, entrada, win }) };

  return { screen, data: {} };
}

/**
 * Flow gerado pelo formulário: calendário e horário NA MESMA TELA do usuário.
 * - INIT/abertura e voltar: dias disponíveis (horário desativado, sem opções)
 * - troca de data (on-select-action): horários livres do dia, na mesma tela
 * - complete: NÃO cria nada aqui — as respostas chegam pelo webhook (nfm_reply)
 */
/** Id da tela na posição i (TELA_A, TELA_B…) — igual ao gerado pelo formulário. */
const letterFor = (i) => {
  let n = i + 1;
  let out = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
};

async function formFlowStep({ action, screen, data, link, cfg, ctx, t0 }) {
  const tipo = await resolverTipo(link, cfg);
  // Duração escolhida na tela do formulário (tipo com opções) ou a padrão do tipo
  const sel = { tipo: tipo?.id || '', duracao: String(data.duracao || '') || duracaoPadrao(tipo, cfg), label: tipo?.nome || '' };
  const date = String(data.data_agendamento || data.date || data.date_cal || data.date_list || '');

  // Telas do formulário na ordem do editor: o calendário pode estar em qualquer uma.
  const screens = link.form_snapshot?.screens || [];
  const ids = screens.map((_, i) => `TELA_${letterFor(i)}`);
  const calIdx = screens.findIndex((s) => (s.blocks || []).some((b) => b.kind === 'agendamento'));
  const calScreen = ids[calIdx] || null;
  const onCalendar = !calScreen || screen === calScreen;
  // Tela de resumo: a que vem depois do calendário (nunca as telas do modelo antigo).
  const resumoIdx = calIdx + 1;
  const proxima = ids[resumoIdx] || null;
  const resumoScreen = proxima && !BOOKING_SCREENS.has(proxima) && !LEGACY_SCREENS.has(proxima) ? proxima : null;
  // Reabertura/volta na tela de resumo: devolve o texto pronto de novo
  if (resumoScreen && screen === resumoScreen) {
    console.log(`[FLOW-BOOKING] resumo ${screen} token=${mask(link.token)}`);
    return { screen, data: resumoData(data, screens, resumoIdx) };
  }
  // Respostas das telas anteriores (o data model do calendário as declara)
  const anteriores = new Set();
  screens.slice(0, Math.max(0, calIdx))
    .forEach((s) => (s.blocks || []).forEach((b) => { if (b.name) anteriores.add(b.name); }));
  const respostas = {};
  for (const k of anteriores) if (data[k] !== undefined) respostas[k] = data[k];

  // ── Modo período (entrada e saída): tela própria, sem tocar no fluxo por horário ──
  // O tipo por período foi congelado no link (cfg.modo) na hora do envio.
  if (cfg?.modo === 'periodo') {
    return await periodStep({
      action, screen, data, link, cfg, periodo: cfg.periodo || {}, ctx, t0, ids, calIdx, calScreen, onCalendar, respostas,
    });
  }

  // ── Tela anterior ao calendário: devolve a tela do calendário já pronta ──
  // O botão dessa tela usa data_exchange; a resposta traz os dias disponíveis,
  // os horários (vazios até escolher o dia) e as respostas já preenchidas.
  if (!onCalendar) {
    if (action === 'init' || action === 'back') return { screen, data: {} };
    const alvo = ids[ids.indexOf(screen) + 1] || calScreen || screen;
    const days = await availabilityFor(link, ctx, sel);
    record('DATA', 'live', Date.now() - t0, ctx.meta);
    console.log(`[FLOW-BOOKING] ${screen} → ${alvo} dias=${(days || []).length} token=${mask(link.token)} ${Date.now() - t0}ms`);
    return { screen: alvo, data: { ...respostas, ...bookingScreenData(days, [], '', winFor(link, sel)) } };
  }

  // ── Abertura (INIT) e voltar: dias disponíveis, horário ainda desativado ──
  if (action === 'init' || action === 'back') {
    const days = await availabilityFor(link, ctx, sel);
    record('DATA', 'live', Date.now() - t0, ctx.meta);
    return { screen, data: { ...respostas, ...bookingScreenData(days, [], '', winFor(link, sel)) } };
  }

  // ── Troca de data: horários livres do dia, na mesma tela ──
  if (action === 'data_exchange') {
    // Botão "Continuar" do calendário: devolve o resumo já com os dados preenchidos
    if (data.__resumo && resumoScreen) {
      console.log(`[FLOW-BOOKING] ${screen} → ${resumoScreen} resumo token=${mask(link.token)}`);
      return { screen: resumoScreen, data: resumoData(data, screens, resumoIdx) };
    }
    const days = await availabilityFor(link, ctx, sel);
    const slots = date ? await slotsFor(link, date, ctx, sel) : [];
    record('HORARIO', 'live', Date.now() - t0, ctx.meta);
    console.log(`[FLOW-BOOKING] data=${date || '-'} horários=${slots.length} token=${mask(link.token)} ${Date.now() - t0}ms`);
    // Dia sem vaga: a mensagem vai no próprio campo de horário (sem opção falsa)
    const erro = date && !slots.length ? 'Sem horários neste dia' : '';
    return { screen, data: { ...respostas, ...bookingScreenData(days, slots, erro, winFor(link, sel)) } };
  }

  // ── Conclusão: o agendamento é criado pelo webhook, não pelo endpoint ──
  if (action === 'complete') {
    console.log(`[FLOW-BOOKING] complete token=${mask(link.token)} — criação pelo webhook`);
    return { screen, data: bookingScreenData([], []) };
  }

  // Tela sem calendário: nada a carregar
  return { screen, data: {} };
}

// ── rota ──
async function handleBookingFlow(req, res, url, pool) {
  const connectionId = url.searchParams.get('c') || '';
  let raw = '';
  for await (const chunk of req) raw += chunk;

  let payload;
  try { payload = JSON.parse(raw || '{}'); } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    return res.end('bad json');
  }

  let dec;
  try { dec = decryptRequest(payload); } catch (e) {
    console.warn('[FLOW-BOOKING] falha ao descriptografar:', e.message);
    res.writeHead(421, { 'Content-Type': 'text/plain' });
    return res.end();
  }

  const reply = (obj) => {
    const out = encryptResponse(obj, dec.aesKey, dec.iv);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(out);
  };

  const incoming = dec.body || {};
  const action = String(incoming.action || '').toLowerCase();
  if (action === 'ping') return reply({ version: DATA_API_VERSION, data: { status: 'active' } });

  const token = String(incoming.flow_token || '');
  const screen = String(incoming.screen || '').toUpperCase();
  const data = incoming.data || {};
  const t0 = Date.now();
  const ctx = { t0, meta: { pool, connectionId, action: incoming.action } };

  // Fica fora do try para a resposta de erro saber o modo do agendamento (período)
  let link = null;
  try {
    if (!pool) throw new Error('banco indisponível');
    // Falha: o modelo antigo continua na tela DATA; o Flow gerado pelo formulário
    // mostra a mensagem no próprio campo, na mesma tela (no período, no campo da saída).
    const failScreen = (message) => {
      if (LEGACY_SCREENS.has(screen)) return errorScreen(message);
      const block = bookingBlockOf(link);
      if (block?.booking?.modo === 'periodo') {
        return { screen, data: periodoScreenData({ days: [], periodo: block.booking.periodo || {}, erroPeriodo: message }) };
      }
      return { screen, data: bookingScreenData([], [], message) };
    };
    link = await getLink(pool, token);
    if (!link) {
      console.warn(`[FLOW-BOOKING] token ${mask(token)} não encontrado`);
      return reply(failScreen(MSG_ERRO));
    }
    if (link.status === 'submitted') {
      console.warn(`[FLOW-BOOKING] token ${mask(token)} já respondido`);
      return reply(failScreen('Este agendamento já foi concluído.'));
    }
    if (link.expires_at && new Date(link.expires_at).getTime() < Date.now()) {
      console.warn(`[FLOW-BOOKING] token ${mask(token)} expirado`);
      return reply(failScreen('Este link expirou. Peça um novo agendamento no WhatsApp.'));
    }
    if (!connectionId) {
      console.warn(`[FLOW-BOOKING] requisição sem conexão na URL (token ${mask(token)})`);
      return reply(failScreen(MSG_ERRO));
    }
    if (link.connection_id !== connectionId) {
      console.warn(`[FLOW-BOOKING] token ${mask(token)} não pertence à conexão ${String(connectionId).slice(0, 8)}…`);
      return reply(failScreen(MSG_ERRO));
    }

    const block = bookingBlockOf(link);
    if (!block?.booking?.slug) {
      console.warn(`[FLOW-BOOKING] token ${mask(token)} sem link de agendamento`);
      return reply(failScreen('Este agendamento não está configurado. Fale com a empresa pelo WhatsApp.'));
    }

    const cfg = block.booking || {};
    const tipoBloco = tipoDoBloco(cfg);
    // Tipo e duração viajam entre as telas (o endpoint não guarda estado)
    const selDe = (d) => ({
      tipo: String(d?.tipo || tipoBloco?.id || ''),
      duracao: String(d?.duracao || cfg.duracao || ''),
      label: String(d?.tipo_label || tipoBloco?.nome || ''),
    });

    // ── Flow gerado pelo formulário: telas do calendário ──
    // Quem chega com as telas antigas (TIPO/DURACAO/DATA/HORARIO/DADOS) segue no
    // fluxo de baixo, sem nenhuma mudança — inclusive formulários já abertos.
    if (!LEGACY_SCREENS.has(screen)) {
      return reply(await formFlowStep({ action, screen, data, link, block, cfg, ctx, t0 }));
    }

    // ── INIT: primeira tela (tipo → duração → data) ou recarga da tela de horários ──
    if (action === 'init') {
      // refresh_on_back: ao voltar para os horários, a lista é recalculada
      if (screen === 'HORARIO' && data.date) {
        const sel = selDe(data);
        const slots = await slotsFor(link, String(data.date), ctx, sel);
        return reply({ screen: 'HORARIO', data: horarioData(link, String(data.date), slots, '', sel) });
      }
      let primeiro;
      if (tipoBloco) {
        const sel = { tipo: tipoBloco.id, duracao: String(cfg.duracao || ''), label: tipoBloco.nome };
        // DURAÇÃO só quando o tipo deixa escolher e há mais de uma opção
        primeiro = !sel.duracao && tipoBloco.modo === 'cliente_escolhe' && opcoesDe(tipoBloco).length > 1
          ? { screen: 'DURACAO', data: duracaoScreenData(tipoBloco) }
          : { screen: 'DATA', data: dataScreenData(link, await availabilityFor(link, ctx, sel), '', sel) };
      } else {
        const page = await pageFor(link, ctx);
        const tipos = page?.tipos || [];
        if (tipos.length === 1) {
          // Um único tipo no calendário: usa direto, sem tela de escolha
          const only = tipos[0];
          const sel = { tipo: String(only.id), duracao: String(cfg.duracao || ''), label: String(only.nome || '') };
          primeiro = !sel.duracao && only.modo === 'cliente_escolhe' && opcoesDe(only).length > 1
            ? { screen: 'DURACAO', data: duracaoScreenData(only) }
            : { screen: 'DATA', data: dataScreenData(link, await availabilityFor(link, ctx, sel), '', sel) };
        } else {
          primeiro = tipos.length
            ? { screen: 'TIPO', data: tipoScreenData(tipos) }
            : { screen: 'DATA', data: dataScreenData(link, await availabilityFor(link, ctx, {}), '', {}) };
        }
      }
      console.log(`[FLOW-BOOKING] INIT token=${mask(token)} conn=${connectionId.slice(0, 8)}… tela=${primeiro.screen} ${Date.now() - t0}ms`);
      return reply(primeiro);
    }

    // ── Voltar: devolve a tela anterior ──
    if (action === 'back') {
      const sel = selDe(data);
      const date = String(data.date || '');
      if (screen === 'DADOS' && date) {
        const slots = await slotsFor(link, date, ctx, sel);
        return reply({ screen: 'HORARIO', data: horarioData(link, date, slots, '', sel) });
      }
      if (screen === 'DURACAO' && !tipoBloco) {
        const page = await pageFor(link, ctx);
        const tipos = page?.tipos || [];
        if (tipos.length > 1) return reply({ screen: 'TIPO', data: tipoScreenData(tipos) });
      }
      if (screen === 'DATA' && !tipoBloco) {
        const page = await pageFor(link, ctx);
        const tipos = page?.tipos || [];
        if (tipos.length > 1) return reply({ screen: 'TIPO', data: tipoScreenData(tipos) });
      }
      const days = await availabilityFor(link, ctx, sel);
      return reply({ screen: 'DATA', data: dataScreenData(link, days, '', sel) });
    }

    // ── TIPO → DURACAO (só se o tipo permitir escolha) → DATA ──
    if (screen === 'TIPO') {
      const escolhido = await tipoDaTela(link, ctx, data.tipo);
      if (!escolhido) {
        const page = await pageFor(link, ctx);
        return reply({ screen: 'TIPO', data: tipoScreenData(page?.tipos || [], 'Escolha o tipo de agendamento para continuar.') });
      }
      if (escolhido.modo === 'cliente_escolhe' && opcoesDe(escolhido).length > 1) {
        return reply({ screen: 'DURACAO', data: duracaoScreenData(escolhido) });
      }
      const sel = { tipo: escolhido.id, duracao: '', label: escolhido.nome };
      const days = await availabilityFor(link, ctx, sel);
      return reply({ screen: 'DATA', data: dataScreenData(link, days, '', sel) });
    }

    // ── DURACAO → DATA ──
    if (screen === 'DURACAO') {
      const tipo = tipoBloco || await tipoDaTela(link, ctx, data.tipo);
      const minutos = Number(String(data.duracao || ''));
      if (!tipo || !opcoesDe(tipo).includes(minutos)) {
        return reply({ screen: 'DURACAO', data: duracaoScreenData(tipo, 'Escolha a duração para continuar.') });
      }
      const sel = { tipo: tipo.id, duracao: String(minutos), label: tipo.nome };
      const days = await availabilityFor(link, ctx, sel);
      return reply({ screen: 'DATA', data: dataScreenData(link, days, '', sel) });
    }

    // ── DATA → HORARIO ──
    if (screen === 'DATA') {
      const sel = selDe(data);
      const date = String(data.date_list || data.date_cal || '');
      if (!date) {
        const days = await availabilityFor(link, ctx, sel);
        return reply({ screen: 'DATA', data: dataScreenData(link, days, 'Escolha uma data para continuar.', sel) });
      }
      const slots = await slotsFor(link, date, ctx, sel);
      if (!slots.length) {
        const days = await availabilityFor(link, ctx, sel);
        return reply({ screen: 'DATA', data: dataScreenData(link, days, 'Esse dia não tem mais horário livre. Escolha outro.', sel) });
      }
      console.log(`[FLOW-BOOKING] DATA→HORARIO token=${mask(token)} date=${date} slots=${slots.length} ${Date.now() - t0}ms`);
      return reply({ screen: 'HORARIO', data: horarioData(link, date, slots, '', sel) });
    }

    // ── HORARIO → DADOS ──
    if (screen === 'HORARIO') {
      const sel = selDe(data);
      const date = String(data.date || '');
      const time = String(data.time || '');
      const slots = await slotsFor(link, date, ctx, sel);
      if (!time || !slots.includes(time)) {
        return reply({ screen: 'HORARIO', data: horarioData(link, date, slots, 'Escolha um horário para continuar.', sel) });
      }
      return reply({ screen: 'DADOS', data: dadosData(link, { date, time, sel }) });
    }

    // ── DADOS → confirma (formSubmitted) ──
    if (screen === 'DADOS') {
      const sel = selDe(data);
      const date = String(data.date || '');
      const time = String(data.time || '');
      // Campos configurados no bloco (nome, e-mail, observação…)
      const campos = bookingFields(block);
      const values = {};
      for (const f of campos) values[f.name] = String(data[f.name] ?? '').trim();
      const faltando = campos.find((f) => f.required && !values[f.name]);
      if (faltando) {
        return reply({
          screen: 'DADOS',
          data: dadosData(link, { date, time, values, sel }, `Informe ${faltando.label.toLowerCase()} para confirmar.`),
        });
      }
      const note = values.note || '';
      const submitted = await submitAnswers(link, block.id, {
        date, time, note, tipoId: sel.tipo, duracao: sel.duracao, fields: values,
      });
      const took = Date.now() - t0;
      record('DADOS', 'live', took, { ...ctx.meta, pool });

      if (!submitted.ok) {
        const reason = String(submitted.error || '');
        console.warn(`[FLOW-BOOKING] confirmação recusada token=${mask(token)} motivo=${reason}`);
        // Horário ocupado: volta para a lista de horários atualizada, sem encerrar o formulário
        if (reason === 'no_slot') {
          const slots = await slotsFor(link, date, ctx, sel);
          return reply({
            screen: 'HORARIO',
            data: horarioData(link, date, slots, 'Esse horário acabou de ser reservado. Escolha outro.', sel),
          });
        }
        if (reason === 'system') {
          return reply(errorScreen('Não conseguimos concluir agora. Vamos continuar o atendimento pelo WhatsApp.'));
        }
        if (reason === 'unavailable') {
          return reply({
            screen: 'DADOS',
            data: dadosData(link, { date, time, values, sel }, 'Não conseguimos confirmar agora. Tente novamente em instantes.'),
          });
        }
        if (reason === 'used') {
          return reply(errorScreen('Este agendamento já foi concluído.'));
        }
        return reply({ screen: 'DADOS', data: dadosData(link, { date, time, values, sel }, MSG_ERRO) });
      }

      console.log(`[FLOW-BOOKING] agendamento confirmado token=${mask(token)} ${date} ${time} ${took}ms`);
      return reply({
        screen: 'SUCCESS',
        data: {
          confirmacao: `${longLabel(date)}, às ${time}. Enviamos os detalhes aqui no WhatsApp.`,
          // Conclui o Flow e faz a Meta enviar o nfm_reply com este flow_token
          extension_message_response: { params: { flow_token: token } },
        },
      });
    }

    return reply(errorScreen(MSG_ERRO));
  } catch (e) {
    console.error(`[FLOW-BOOKING] erro token=${mask(token)} action=${incoming.action || '-'} screen=${screen || '-'}:`, e.message);
    if (LEGACY_SCREENS.has(screen)) return reply(errorScreen(MSG_ERRO));
    // Período: a tela precisa de TODOS os campos do data model, senão o calendário quebra
    const bloco = bookingBlockOf(link);
    if (bloco?.booking?.modo === 'periodo') {
      return reply({ screen, data: periodoScreenData({ days: [], periodo: bloco.booking.periodo || {}, erroPeriodo: MSG_ERRO }) });
    }
    return reply({ screen, data: bookingScreenData([], [], MSG_ERRO) });
  }
}

module.exports = { handleBookingFlow, bookingMetrics };