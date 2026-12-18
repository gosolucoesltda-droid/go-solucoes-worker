// ═══════════════════════════════════════════════════════════
// WhatsApp Flows — "Formulário em etapas"
// - Cria/atualiza/publica formulários na Meta (Graph API v22.0) com o token e o WABA da conexão
// - Envia o formulário dentro do fluxo (mensagem interativa type=flow)
// - Recebe a resposta (webhook nfm_reply), grava em whatsapp_flow_responses e retoma a espera
// - Prepara o Flow de agendamento (endpoint) e a chave de criptografia por número
// ═══════════════════════════════════════════════════════════
const crypto = require('crypto');
const { formNextTarget } = require('./formRoutes');
const { loadCreds } = require('./botSettings');
const { ensureBookingFlow, publishBookingFlow, bookingStatus, rotateAll, registerKey, publicKeyPem, keyFingerprint, isEphemeral, hasKey, NO_KEY_MESSAGE, friendly } = require('./bookingFlowSetup');
const {
  graph, createFlow, updateFlow, uploadFlowJson, getFlow, publishFlow, deprecateFlow, deleteFlow, listMetaFlows,
} = require('./flowGraph');

const APP_URL = process.env.APP_URL || 'https://gocrm.base44.app';
const WORKER_SECRET = process.env.WORKER_SECRET;
const PILOT_IDS = (process.env.RAILWAY_ENGINE_PHONE_IDS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

/**
 * Marca em qual etapa da publicação a falha aconteceu (criar / enviar asset /
 * validar / publicar / updateFlow / registrar endpoint). O editor mostra isso
 * junto com a mensagem e os detalhes técnicos.
 */
async function step(name, fn) {
  try {
    return await fn();
  } catch (e) {
    if (!e.stage) e.stage = name;
    throw e;
  }
}

const nextOf = (n) => n?.next_node_id ?? n?.data?.next_node_id ?? n?.config?.next_node_id ?? null;
const newId = () => crypto.randomBytes(12).toString('hex');
const SYSTEM_FIELDS = ['nome', 'email', 'empresa', 'telefone'];

// ── Pilotos do motor Railway (mesma lista usada pelo railwayEngine) ──
function pilotIds() {
  return { pilots: PILOT_IDS, all: PILOT_IDS.includes('*') };
}

function isPilot(phoneNumberId) {
  return !!phoneNumberId && (PILOT_IDS.includes('*') || PILOT_IDS.includes(phoneNumberId));
}

// Domínio próprio do worker — o mesmo usado pelas integrações de pagamento (api.gocrm.pro).
const WORKER_PUBLIC_BASE = 'https://api.gocrm.pro';

// Endereço público do próprio worker (base do endpoint do Flow de agendamento).
// Ordem: FLOW_BOOKING_ENDPOINT_BASE → WORKER_PUBLIC_URL → domínio próprio do worker.
// Nunca usa o domínio interno do Railway, que a Meta não alcança.
function endpointBase() {
  const explicit = (process.env.FLOW_BOOKING_ENDPOINT_BASE || '').trim().replace(/\/+$/, '');
  if (explicit) return explicit;
  const own = (process.env.WORKER_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  return own || WORKER_PUBLIC_BASE;
}

// ── Flow com endpoint (agendamento dentro do formulário) ──
// Detecta pela configuração do bloco (booking) ou pelo próprio JSON gerado
// (data_api_version): esses Flows não podem ser validados/publicados sem endpoint_uri.
function flowWithEndpoint(body, flowJson) {
  if (body?.booking) return true;
  try {
    const json = typeof flowJson === 'string' ? JSON.parse(flowJson) : flowJson;
    return !!json?.data_api_version;
  } catch {
    return false;
  }
}

/**
 * De onde vem o endpoint_uri do Flow de agendamento.
 * 1º o Flow de agendamento PUBLICADO desta conexão (o modelo antigo que funciona hoje);
 * 2º o Flow anterior informado, somente se estiver publicado;
 * 3º o endpoint já salvo para esta conexão;
 * 4º a URL do próprio worker (api.gocrm.pro/flows/booking).
 * Rascunho nunca é aceito: todos estão com endpoint_uri null. A origem do valor
 * vai para o log e para a trilha da publicação.
 */
async function resolveEndpointUri(pool, creds, { connectionId, endpointBase, previousFlowId }) {
  const candidatos = [];

  // Flow de agendamento registrado para a conexão (o que está publicado e funcionando)
  const registrado = await pool.query(
    `select meta_flow_id from whatsapp_flow_endpoint
      where connection_id = $1 and meta_flow_id is not null limit 1`, [connectionId],
  ).catch(() => ({ rows: [] }));
  if (registrado.rows[0]?.meta_flow_id) {
    candidatos.push({ id: registrado.rows[0].meta_flow_id, origem: 'flow_agendamento_publicado' });
  }

  // Flows de agendamento PUBLICADOS desta conexão (mais recentes primeiro)
  const booking = await pool.query(
    `select meta_flow_id from whatsapp_flow_forms
      where connection_id = $1 and kind = 'booking' and meta_flow_id is not null
        and lower(coalesce(status, '')) = 'published'
      order by updated_at desc limit 3`, [connectionId],
  ).catch(() => ({ rows: [] }));
  for (const r of booking.rows) {
    if (r.meta_flow_id) candidatos.push({ id: r.meta_flow_id, origem: 'flow_agendamento_publicado' });
  }

  // O Flow anterior só serve se estiver publicado — rascunho não tem endpoint válido.
  if (previousFlowId) candidatos.push({ id: previousFlowId, origem: 'flow_anterior' });

  const vistos = new Set();
  for (const { id, origem } of candidatos) {
    if (vistos.has(id)) continue;
    vistos.add(id);
    const d = await getFlow(creds, id).catch(() => null);
    const publicado = String(d?.status || '').toUpperCase() === 'PUBLISHED';
    if (d?.endpoint_uri && publicado) {
      console.log(`[FLOW API] endpoint_uri origem=${origem} flow=${id} uri=${d.endpoint_uri}`);
      return { uri: d.endpoint_uri, origem, flowId: id };
    }
    if (d?.endpoint_uri) {
      console.log(`[FLOW API] endpoint_uri ignorado (flow ${id} status=${d.status || '-'}, não publicado)`);
    }
  }

  const salvo = await pool.query(
    `select endpoint_uri from whatsapp_flow_endpoint where connection_id = $1 and endpoint_uri is not null limit 1`,
    [connectionId],
  ).catch(() => ({ rows: [] }));
  if (salvo.rows[0]?.endpoint_uri) {
    console.log(`[FLOW API] endpoint_uri origem=endpoint_salvo uri=${salvo.rows[0].endpoint_uri}`);
    return { uri: salvo.rows[0].endpoint_uri, origem: 'endpoint_salvo', flowId: null };
  }

  const uri = `${String(endpointBase).replace(/\/+$/, '')}/flows/booking?c=${encodeURIComponent(connectionId)}`;
  console.log(`[FLOW API] endpoint_uri origem=worker uri=${uri} (nenhum Flow publicado com endpoint)`);
  return { uri, origem: 'worker', flowId: null };
}

// Impedimentos para publicar: endpoint vazio ou health_status com erro.
function endpointBlockers(details) {
  const out = [];
  if (!details?.endpoint_uri) {
    out.push('A Meta não confirmou o endpoint do Flow (endpoint_uri vazio). Confira a URL pública do servidor de agendamento no Railway.');
  }
  const canSend = details?.health_status?.can_send_message;
  if (canSend && String(canSend).toUpperCase() !== 'AVAILABLE') {
    out.push(`A Meta marcou o Flow com health_status "${canSend}".`);
  }
  return out;
}

// O que a própria Meta diz sobre o endpoint (health_status.entities[].errors).
// É o sinal mais confiável: 131000 = "Antes de enviar ou publicar um flow, defina o URI do endpoint".
function metaEndpointErrors(details) {
  return (details?.health_status?.entities || [])
    .flatMap((e) => e.errors || [])
    .filter((e) => /endpoint_uri/i.test(String(e.error_description || e.possible_solution || '')))
    .map((e) => ({ code: e.error_code ?? null, message: e.error_description || null }));
}
const needsEndpoint = (details) => metaEndpointErrors(details).length > 0;

/**
 * Garante o endpoint_uri ANTES de publicar.
 * Sempre lê GET /{FLOW_ID}?fields=endpoint_uri (o valor lido vai para o log);
 * se vier vazio, grava com updateFlow e lê de novo. Só devolve ok com o valor
 * confirmado pela Meta — sem isso o publish não é chamado (139002 / 131000).
 */
async function ensureEndpointUri(pool, { companyId, connectionId, creds, metaFlowId, endpointBase, previousFlowId, mark }) {
  const ler = () => step('validar', () => getFlow(creds, metaFlowId));
  let details = await ler();
  mark('configurar endpoint', { meta_flow_id: metaFlowId, endpoint_uri_lido: details?.endpoint_uri || null });
  if (details?.endpoint_uri) return { ok: true, details, endpoint_uri: details.endpoint_uri };

  const resolvido = await step('configurar endpoint', () => resolveEndpointUri(pool, creds, {
    connectionId, endpointBase, previousFlowId,
  }));
  const endpointUri = resolvido.uri;
  mark('configurar endpoint', { endpoint_uri_resolvido: endpointUri, endpoint_uri_origem: resolvido.origem });
  const key = await step('registrar endpoint', () => registerKey(pool, { companyId, connectionId, creds }));
  if (!key.ok) return { ok: false, details, endpoint_uri: null, tentado: endpointUri, error: key.error };

  let resposta = null;
  try {
    resposta = await step('configurar endpoint', () => updateFlow(creds, metaFlowId, { endpoint_uri: endpointUri }));
    mark('configurar endpoint', { endpoint_uri_enviado: endpointUri, meta_resposta: resposta });
  } catch (e) {
    mark('configurar endpoint', { endpoint_uri_enviado: endpointUri, meta_resposta: e.meta || { message: e.message } });
    return { ok: false, details, endpoint_uri: null, tentado: endpointUri, error: friendly(e.message), meta_error: e.meta || null };
  }

  details = await ler();
  mark('configurar endpoint', {
    endpoint_uri_confirmado: details?.endpoint_uri || null,
    health: details?.health_status?.can_send_message || null,
  });
  if (!details?.endpoint_uri) {
    return { ok: false, details, endpoint_uri: null, tentado: endpointUri, error: 'endpoint_uri não configurado', meta_error: null };
  }
  return { ok: true, details, endpoint_uri: details.endpoint_uri };
}

// ── Token do formulário: identifica conexão e contato na volta do webhook ──
function flowToken(connectionId, phone) {
  return `v1_${connectionId}_${String(phone).replace(/\D/g, '')}_${crypto.randomBytes(4).toString('hex')}`;
}

function parseFlowToken(token) {
  const m = /^v1_([0-9a-f]{24})_(\d{10,15})_[0-9a-f]{8}$/.exec(String(token || ''));
  return m ? { connectionId: m[1], phone: m[2] } : null;
}

// Flow de agendamento (endpoint): o flow_token é o mesmo token do form_links.
const isFormLinkToken = (token) => /^[0-9a-f]{48}$/.test(String(token || ''));

// O nome do Flow precisa ser único na conta do WhatsApp: cada nova versão do mesmo
// formulário entra como "Nome v2", "Nome v3"… (o bloco continua com o nome amigável).
async function uniqueFlowName(creds, base) {
  const nome = String(base || 'Formulário').trim() || 'Formulário';
  const lista = await listMetaFlows(creds).catch(() => null);
  // Sem a lista (falha momentânea da Meta) o sufixo do horário já garante um nome livre
  if (!lista) return `${nome} ${Date.now().toString().slice(-6)}`;
  const usados = new Set((lista.data || []).map((f) => String(f.name || '').toLowerCase()));
  if (!usados.has(nome.toLowerCase())) return nome;
  let n = 2;
  while (usados.has(`${nome} v${n}`.toLowerCase())) n += 1;
  return `${nome} v${n}`;
}

// Nome repetido: a lista de Flows da Meta pode vir atrasada (um Flow criado segundos
// antes ainda não aparece). Em vez de devolver o erro ao cliente, cria de novo com
// outro sufixo — o nome é interno, o bloco continua com o nome amigável.
const NAME_TAKEN = /unique|único|unico|already (?:exists|used)|já existe|ja existe/i;

async function createWithUniqueName(creds, payload) {
  const name = await uniqueFlowName(creds, payload.name);
  try {
    return await createFlow(creds, { ...payload, name });
  } catch (e) {
    if (!NAME_TAKEN.test(String(e.message || ''))) throw e;
    const livre = `${name} ${Date.now().toString().slice(-5)}`;
    console.warn(`[FLOW API] nome "${name}" já usado na Meta — criando como "${livre}"`);
    return createFlow(creds, { ...payload, name: livre });
  }
}

// ── Credenciais da conexão (Supabase; Base44 como reserva) ──
async function credsFor(pool, companyId, connectionId, poolSetter) {
  if (poolSetter) poolSetter(pool);
  const local = await loadCreds(companyId, connectionId);
  if (local?.ok) return local;
  const data = await (await fetch(`${APP_URL}/functions/workerTrigger`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${WORKER_SECRET}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'getSendCreds', company_id: companyId, context: { connection_id: connectionId } }),
  })).json();
  if (!data?.ok) throw new Error(data?.error || 'sem credenciais para esta conexão');
  return data;
}

// ── Envio do formulário dentro do fluxo ──
async function sendFlowMessage(creds, to, sub, token) {
  const params = {
    flow_message_version: '3',
    flow_token: token,
    flow_id: String(sub.meta_flow_id),
    flow_cta: String(sub.cta || 'Abrir formulário').slice(0, 30),
  };
  if (sub.screen) {
    let data = {};
    if (sub.screen_data) {
      try { data = typeof sub.screen_data === 'string' ? JSON.parse(sub.screen_data) : sub.screen_data; } catch { data = {}; }
    }
    params.flow_action = 'navigate';
    params.flow_action_payload = { screen: sub.screen, ...(Object.keys(data || {}).length ? { data } : {}) };
  }
  const interactive = {
    type: 'flow',
    body: { text: String(sub.body || 'Toque no botão para preencher o formulário').slice(0, 1024) },
    action: { name: 'flow', parameters: params },
  };
  if (sub.header) interactive.header = { type: 'text', text: String(sub.header).slice(0, 60) };
  if (sub.footer) interactive.footer = { type: 'text', text: String(sub.footer).slice(0, 60) };

  const data = await graph(creds, `${creds.phone_number_id}/messages`, {
    method: 'POST',
    body: { messaging_product: 'whatsapp', to, type: 'interactive', interactive },
  });
  return {
    tipo: 'flow_form',
    body: interactive.body.text,
    flow: {
      meta_flow_id: params.flow_id, form_name: sub.form_name || '', screen: sub.screen || null, cta: params.flow_cta,
      // Cabeçalho e rodapé vão para o card do chat junto com o texto
      header: interactive.header?.text || '', footer: interactive.footer?.text || '',
    },
    wa_id: data.messages?.[0]?.id || null,
    at: new Date().toISOString(),
  };
}

// ── Salvamento de formulário no Supabase ──
// Um formulário = um registro. O registro existente é ATUALIZADO (pelo id do
// formulário ou pelo meta_flow_id da mesma conexão) em vez de inserir outro:
// o índice único é (connection_id, meta_flow_id) e a nova versão substitui o
// Flow no mesmo registro, guardando o anterior em config para descontinuar.
async function saveForm(pool, f) {
  // 1º o registro do próprio formulário (id); 2º o registro que já tem esse Flow.
  const rowOf = async (column, value) => {
    if (!value) return null;
    const { rows } = await pool.query(
      `select id from whatsapp_flow_forms where connection_id = $1 and ${column} = $2 limit 1`,
      [f.connection_id, value]
    );
    return rows[0] || null;
  };
  const existente = (await rowOf('id', f.id)) || (await rowOf('meta_flow_id', f.meta_flow_id));
  const id = existente?.id || f.id || newId();
  await pool.query(
    `insert into whatsapp_flow_forms (id, company_id, connection_id, phone_number_id, waba_id, base44_flow_id, meta_flow_id, name,
       categories, status, screens, flow_json, json_version, preview_url, validation_errors, last_error, kind, updated_at, config)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11::jsonb,$12::jsonb,$13,$14,$15::jsonb,$16,'form',now(),$17::jsonb)
     on conflict (id) do update set meta_flow_id = excluded.meta_flow_id, name = excluded.name, categories = excluded.categories,
       status = excluded.status, screens = coalesce(excluded.screens, whatsapp_flow_forms.screens),
       flow_json = coalesce(excluded.flow_json, whatsapp_flow_forms.flow_json), json_version = excluded.json_version,
       preview_url = coalesce(excluded.preview_url, whatsapp_flow_forms.preview_url),
       validation_errors = excluded.validation_errors, last_error = excluded.last_error,
       config = coalesce(excluded.config, whatsapp_flow_forms.config), updated_at = now()`,
    [id, f.company_id, f.connection_id, f.phone_number_id || null, f.waba_id || null, f.base44_flow_id || null, f.meta_flow_id || null,
      f.name, JSON.stringify(f.categories || ['OTHER']), f.status || 'draft', f.screens ? JSON.stringify(f.screens) : null,
      f.flow_json ? JSON.stringify(f.flow_json) : null, f.json_version || null, f.preview_url || null,
      f.validation_errors ? JSON.stringify(f.validation_errors) : null, f.last_error || null,
      f.previous_meta_flow_id ? JSON.stringify({ previous_meta_flow_id: f.previous_meta_flow_id }) : null]
  );
  return id;
}

// O id do formulário manda: se ele veio, é ESSE registro que será atualizado.
// O meta_flow_id só é usado quando não há id (o mesmo Flow nunca aponta para dois formulários).
async function findForm(pool, companyId, connectionId, { formId, metaFlowId }) {
  if (formId) {
    const byId = await pool.query(
      `select * from whatsapp_flow_forms where company_id = $1 and connection_id = $2 and id = $3 limit 1`,
      [companyId, connectionId, formId]
    );
    if (byId.rows[0]) return byId.rows[0];
  }
  if (!metaFlowId) return null;
  const byMeta = await pool.query(
    `select * from whatsapp_flow_forms where company_id = $1 and connection_id = $2 and meta_flow_id = $3 limit 1`,
    [companyId, connectionId, metaFlowId]
  );
  return byMeta.rows[0] || null;
}

async function saveContactFields(pool, contact, response, mapping) {
  const rows = (mapping || []).filter((m) => m?.from && response[m.from] !== undefined && response[m.from] !== '');
  const entries = rows.length
    ? rows.map((m) => ({ key: m.to, value: response[m.from] }))
    : Object.entries(response).filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object');
  const custom = { ...(contact.custom_fields || {}) };
  for (const { key, value } of entries) {
    const text = String(value);
    if (SYSTEM_FIELDS.includes(key)) {
      await pool.query(`update crm_contacts set ${key} = $2, updated_at = now() where id = $1`, [contact.id, text]);
      contact[key] = text;
    } else {
      custom[key] = text;
      await pool.query(
        `update crm_contacts set custom_fields = coalesce(custom_fields, '{}'::jsonb) || jsonb_build_object($2::text, $3::text), updated_at = now() where id = $1`,
        [contact.id, key, text]
      );
    }
  }
  if (!rows.length) contact.custom_fields = custom;
  return entries;
}

// Respostas do formulário de agendamento: cria o agendamento no GO CRM
// (formPageApi confere se o horário ainda está livre e retoma o fluxo).
async function submitBookingAnswers(link, answers) {
  const res = await fetch(`${APP_URL}/functions/formPageApi`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'submit', token: link.token, answers }),
    signal: AbortSignal.timeout(9000),
  });
  return (await res.json().catch(() => null)) || { ok: false, error: 'submit_failed' };
}

// Aviso no chat quando o horário escolhido não está mais livre.
async function notifyContact(pool, contact, text) {
  try {
    const creds = await credsFor(pool, contact.company_id, contact.connection_id);
    await graph(creds, `${creds.phone_number_id}/messages`, {
      method: 'POST',
      body: { messaging_product: 'whatsapp', to: contact.telefone, type: 'text', text: { body: text } },
    });
  } catch (e) {
    console.warn(`[FLOW] aviso ao contato falhou: ${e.message}`);
  }
}

/**
 * Resposta do Flow de agendamento (nfm_reply). A conclusão do formulário NÃO chama
 * o endpoint: é aqui que o agendamento é criado, com data_agendamento + horario e
 * os campos mapeados do contato. O GO CRM confere se o horário ainda está livre;
 * se não estiver, o contato é avisado no chat para escolher outro horário.
 */
async function handleBookingFlowReply(ev, pool, contact, msg, tokenParam) {
  const nfm = msg.nfm || {};
  let response = {};
  try { response = JSON.parse(nfm.response_json || '{}') || {}; } catch { response = {}; }
  // O token do link pode voltar dentro da resposta do Flow (nfm_reply.flow_token vem vazio)
  const token = String(tokenParam || nfm.flow_token || response.flow_token || '');
  const { rows } = await pool.query(`select * from form_links where token = $1 limit 1`, [token]);
  const link = rows[0];
  if (!link) {
    console.warn(`[FLOW] id=${ev.id} token de agendamento desconhecido: ${token.slice(0, 6)}…`);
    return true;
  }

  const { rows: ins } = await pool.query(
    `insert into whatsapp_flow_responses (id, company_id, connection_id, form_id, meta_flow_id, flow_token, contact_id, contact_phone,
       execution_id, wamid, screen, response_json, status)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,'received')
     on conflict (wamid) do nothing returning id`,
    [newId(), contact.company_id, contact.connection_id, link.form_id || null, null, token, contact.id, msg.from,
      link.execution_id || null, msg.raw.id, 'DADOS', JSON.stringify(nfm.response_json || '')],
  );
  if (!ins[0]) { console.log(`[FLOW] id=${ev.id} resposta repetida (wamid ${msg.raw.id}) — ignorada`); return true; }

  const blocks = (link.form_snapshot?.screens || []).flatMap((s) => s.blocks || []);
  const block = blocks.find((b) => b.kind === 'agendamento');
  const date = String(response.data_agendamento || response.date || '');
  const time = String(response.horario || response.time || '');
  if (!block?.id || !date || !time) {
    console.log(`[FLOW] id=${ev.id} resposta sem data/hora — ignorada`);
    return true;
  }

  // Respostas do formulário (menos data e horário) + campos mapeados do contato
  const CONTROL = new Set(['data_agendamento', 'horario', 'date', 'time']);
  const fields = {};
  for (const [key, value] of Object.entries(response)) {
    if (CONTROL.has(key)) continue;
    if (Array.isArray(value)) fields[key] = value.map((v) => String(v));
    else if (['string', 'number', 'boolean'].includes(typeof value)) fields[key] = String(value);
  }
  const mapped = {};
  for (const b of blocks) {
    if (b?.contactField && b?.name && response[b.name] !== undefined && response[b.name] !== '') {
      mapped[b.contactField] = String(response[b.name]);
    }
  }

  // Respostas de TODOS os campos do formulário (o link valida os obrigatórios)
  const answers = {};
  for (const b of blocks) {
    if (!b?.id || !b?.name || b.kind === 'agendamento') continue;
    const v = response[b.name];
    if (v === undefined || v === null || v === '') continue;
    answers[b.id] = v;
  }

  // Cria o agendamento (confere o horário ao vivo e retoma o fluxo)
  const booking = block.booking || {};
  answers[block.id] = {
    date,
    time,
    note: '',
    confirmed: true,
    tipo_id: booking.tipo_id || '',
    duracao: booking.duracao ? Number(booking.duracao) : null,
    fields: { ...fields, ...mapped },
    contact_name: mapped.nome || '',
    contact_email: mapped.email || '',
  };
  const submitted = await submitBookingAnswers(link, answers)
    .catch((e) => ({ ok: false, error: e.message }));

  if (submitted.ok) {
    await pool.query(`update whatsapp_flow_responses set status = 'resumed' where wamid = $1`, [msg.raw.id]).catch(() => {});
    console.log(`[FLOW] id=${ev.id} agendamento criado ${date} ${time} (${submitted.appointment || '-'})`);
    return true;
  }

  const reason = String(submitted.error || '');
  await pool.query(`update whatsapp_flow_responses set status = $2 where wamid = $1`,
    [msg.raw.id, reason === 'no_slot' ? 'conflict' : 'error']).catch(() => {});
  console.warn(`[FLOW] id=${ev.id} agendamento recusado ${date} ${time} motivo=${reason}`);
  // Horário ocupado: o contato é avisado no chat para escolher outro horário
  if (reason === 'no_slot') {
    await notifyContact(pool, contact, 'Esse horário acabou de ser reservado. Escolha outro horário por aqui que a gente agenda para você.');
  }
  return true;
}

// true = resposta tratada (o Base44 não dispara gatilhos com ela)
async function handleFlowReply(ev, pool, contact, msg, { tryFast, claim }) {
  const nfm = msg.nfm;
  if (!nfm) return false;
  const phone = msg.from;
  // O token pode voltar no próprio nfm_reply ou dentro da resposta do Flow
  let response = {};
  try { response = JSON.parse(nfm.response_json || '{}') || {}; } catch { response = {}; }
  const token = String(nfm.flow_token || response.flow_token || '');
  const parsed = parseFlowToken(token);
  if (!parsed) {
    // Formato novo (Flow de agendamento): token do form_links.
    if (isFormLinkToken(token)) return await handleBookingFlowReply(ev, pool, contact, msg, token);
    console.warn(`[FLOW] id=${ev.id} flow_token desconhecido`);
    return true;
  }
  if (parsed.connectionId !== contact.connection_id || parsed.phone !== String(contact.telefone)) {
    console.warn(`[FLOW] id=${ev.id} token não confere com contato/conexão (${parsed.connectionId}/${parsed.phone})`);
    return true;
  }
  const { rows } = await pool.query(
    `select e.id, e.current_node_id, e.context, f.base44_id, f.name, f.trigger_type, f.nodes from crm_flow_executions e
     join flows f on f.base44_id = e.flow_id and f.connection_id = e.connection_id
     where e.company_id = $1 and e.connection_id = $2 and e.contact_phone = $3 and e.status = 'waiting'
       and coalesce(e.context->>'_wait_type', '') = 'flow_reply'
     order by e.started_at desc nulls last limit 1`,
    [contact.company_id, contact.connection_id, phone]
  );
  const ex = rows[0];
  const ctx = { ...(ex?.context || {}) };
  const wc = ctx._wait_config || {};

  // Idempotência: o wamid é único na tabela (reentrega da Meta não grava nem retoma de novo)
  const { rows: ins } = await pool.query(
    `insert into whatsapp_flow_responses (id, company_id, connection_id, form_id, meta_flow_id, flow_token, contact_id, contact_phone,
       execution_id, wamid, screen, response_json, status)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13)
     on conflict (wamid) do nothing returning id`,
    [newId(), contact.company_id, contact.connection_id, wc.form_id || null, wc.meta_flow_id || null, token,
      contact.id, phone, ex?.id || null, msg.raw.id, response.screen || wc.screen || null, JSON.stringify(response),
      ex ? 'received' : 'late']
  );
  if (!ins[0]) { console.log(`[FLOW] id=${ev.id} resposta repetida (wamid ${msg.raw.id}) — ignorada`); return true; }
  console.log(`[FLOW] id=${ev.id} formulário respondido (${Object.keys(response).length} campos) exec=${ex?.id || '-'}`);

  if (!ex) return true; // formulário já vencido/encerrado: a resposta fica registrada

  const { rowCount } = await pool.query(
    `update crm_flow_executions set status = 'running', waiting_since = null, delay_until = null, started_at = now(), updated_at = now()
     where id = $1 and status = 'waiting'`, [ex.id]
  );
  if (!rowCount) return true;
  await claim(pool, { base44_id: `resume:${msg.raw.id}` }, phone, 86400);

  const node = (ex.nodes || []).find((n) => n.id === ex.current_node_id);
  try {
    // Erro ao gravar a resposta: segue pela saída "Erro" (ou "Próximo passo") com o motivo em {{form.erro}}
    let saved = [];
    let erro = null;
    try { saved = await saveContactFields(pool, contact, response, wc.fields); }
    catch (e) { erro = `Erro ao gravar a resposta: ${e.message}`; console.error(`[FLOW] exec=${ex.id} ${erro}`); }
    const collected = { ...(ctx.collected || {}) };
    for (const { key, value } of saved) collected[key] = String(value);
    if (erro) collected['form.erro'] = erro;
    Object.assign(ctx, {
      last_reply: 'formulário respondido', ultima_resposta: 'formulário respondido', last_message_type: 'flow_reply',
      whatsapp_window_open: true, collected, _form_response: response, _form_token: token,
    });
    const next = formNextTarget(wc, { error: !!erro }) || (erro ? null : nextOf(node));
    for (const k of ['_wait_type', '_wait_config', '_wait_node_id', '_wait_timeout_at', '_ai_responded']) delete ctx[k];
    await pool.query(`update whatsapp_flow_responses set status = 'resumed' where wamid = $1`, [msg.raw.id]);

    if (!next) {
      await pool.query(`update crm_flow_executions set status = 'completed', completed_at = now(), context = $2, updated_at = now() where id = $1`,
        [ex.id, JSON.stringify(ctx)]);
      return true;
    }
    const flow = { base44_id: ex.base44_id, name: ex.name, trigger_type: ex.trigger_type, nodes: ex.nodes };
    const fast = await tryFast(ev, pool, flow, next, contact, msg, { force: true, context: ctx, fresh: true, record: false });
    const { ownResume, saveMessages, mergeFast } = require('./flowOwner');
    if (fast && await ownResume(pool, { exec: ex, flow, contact, phone, fast, ctx })) return true;
    if (fast) await saveMessages(pool, contact, phone, fast, null);
    await pool.query(`update crm_flow_executions set context = $2, updated_at = now() where id = $1`, [ex.id, JSON.stringify(mergeFast(ctx, fast))]);
    const res = await fetch(`${APP_URL}/functions/workerTrigger`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${WORKER_SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resumeExecution', company_id: contact.company_id, context: { execution_id: ex.id, node_id: next } }),
    });
    console.log(`[FLOW] Base44 continua exec=${ex.id} a partir de ${next} status=${res.status}`);
  } catch (e) {
    console.error(`[FLOW] retomada falhou exec=${ex.id} (Base44 assume):`, e.message);
    await pool.query(`update crm_flow_executions set status = 'waiting', waiting_since = now(), updated_at = now() where id = $1 and status = 'running'`, [ex.id]).catch(() => {});
  }
  return true;
}

// ── API usada pela função Base44 (editor): criar / validar / publicar / listar ──
async function handleFlowApi(req, res, pool, { setBotSettingsPool }) {
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  // Trilha de etapas desta chamada: vai no log e nos detalhes técnicos do erro.
  const trace = [];
  const mark = (etapa, dados = {}) => {
    trace.push({ etapa, quando: new Date().toISOString(), ...dados });
    console.log(`[FLOW API][trace] ${etapa} ${JSON.stringify(dados)}`);
  };
  if ((req.headers.authorization || '') !== `Bearer ${WORKER_SECRET}`) return send(401, { ok: false, error: 'Unauthorized' });

  const chunks = [];
  for await (const c of req) chunks.push(c);
  let body = {};
  try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { return send(400, { ok: false, error: 'JSON inválido' }); }

  const { action, company_id: companyId, connection_id: connectionId } = body;
  try {
    if (action === 'pilotIds') return send(200, { ok: true, ...pilotIds() });

    // Chave pública do endpoint (nunca a privada).
    if (action === 'bookingKey') {
      if (!hasKey()) return send(200, { ok: false, code: 'no_key', error: NO_KEY_MESSAGE });
      return send(200, { ok: true, public_key: publicKeyPem(), fingerprint: keyFingerprint(), ephemeral: isEphemeral() });
    }

    // Rotação / vazamento: recadastra a chave em todas as conexões.
    if (action === 'encryptionRotateAll') {
      const result = await rotateAll(pool, { companyId: body.company_id || null });
      return send(200, result);
    }

    if (!companyId || !connectionId) return send(400, { ok: false, error: 'company_id e connection_id obrigatórios' });
    const creds = await credsFor(pool, companyId, connectionId, setBotSettingsPool);
    const base = { company_id: companyId, connection_id: connectionId, phone_number_id: creds.phone_number_id, waba_id: creds.waba_id };

    // Log da publicação: registra o MESMO erro que o editor mostrou (etapa + respostas).
    if (action === 'logError') {
      const e = body.publish_error || {};
      console.error(`[FLOW API][publicação] etapa=${e.stage || '-'} msg=${e.message || '-'} detalhe=${JSON.stringify(e.technical || {}).slice(0, 1500)}`);
      return send(200, { ok: true });
    }

    // Status do agendamento no WhatsApp (painel do nó) — não publica nada.
    if (action === 'bookingStatus') {
      const status = await bookingStatus(pool, { companyId, connectionId, creds });
      return send(200, { ...status, ...base });
    }

    // Cria/publica o Flow de agendamento da conexão + cadastra a chave no número.
    if (action === 'bookingEnsure') {
      const endpoint = endpointBase();
      if (!endpoint) return send(200, { ok: false, error: 'Servidor de agendamento sem endereço público (defina FLOW_BOOKING_ENDPOINT_BASE no Railway)' });
      const result = await ensureBookingFlow(pool, {
        companyId, connectionId, creds, endpointBase: endpoint, logoUrl: body.logo_url || '',
      });
      return send(200, { ...result, ...base });
    }

    // Publica o Flow do bloco de agendamento a partir da configuração atual do bloco
    // (cria → valida → publica → descontinua o anterior). Hash igual = nada é criado.
    if (action === 'bookingPublish') {
      const endpoint = endpointBase();
      if (!endpoint) return send(200, { ok: false, error: 'Servidor de agendamento sem endereço público (defina FLOW_BOOKING_ENDPOINT_BASE no Railway)' });
      const result = await publishBookingFlow(pool, {
        companyId, connectionId, creds, endpointBase: endpoint,
        spec: body.spec || {}, previous: body.previous || {},
        base44FlowId: body.base44_flow_id || null, nodeId: body.node_id || null, blockId: body.block_id || null,
      });
      return send(200, { ...result, ...base });
    }

    if (action === 'list') {
      const meta = await listMetaFlows(creds).catch((e) => ({ data: [], error: e.message }));
      const { rows } = await pool.query(
        `select id, meta_flow_id, name, status, screens, flow_json, preview_url, validation_errors, json_version, updated_at
         from whatsapp_flow_forms where company_id = $1 and connection_id = $2 and coalesce(kind,'form') = 'form'
         order by updated_at desc limit 100`,
        [companyId, connectionId]
      );
      return send(200, { ok: true, forms: rows, meta_flows: meta.data || [], meta_error: meta.error || null });
    }

    if (action === 'create' || action === 'validate') {
      const existing = await findForm(pool, companyId, connectionId, { formId: body.form_id, metaFlowId: body.meta_flow_id });
      const flowJson = body.flow_json;
      let withEndpoint = flowWithEndpoint(body, flowJson);

      // 0) Flow com agendamento: a MESMA chave pública já registrada no número e o
      //    MESMO endpoint do Flow anterior (nunca inventa outro endereço).
      const endpointBaseUrl = endpointBase();
      let endpointUri = null;
      if (withEndpoint) {
        if (!endpointBaseUrl) return send(200, { ok: false, stage: 'configurar endpoint', error: 'Servidor de agendamento sem endereço público (defina FLOW_BOOKING_ENDPOINT_BASE no Railway)', trace });
        const key = await step('registrar endpoint', () => registerKey(pool, { companyId, connectionId, creds }));
        if (!key.ok) return send(200, { ok: false, stage: 'registrar endpoint', error: key.error, trace });
        const resolvido = await step('configurar endpoint', () => resolveEndpointUri(pool, creds, {
          connectionId, endpointBase: endpointBaseUrl,
          previousFlowId: body.meta_flow_id || existing?.meta_flow_id || null,
        }));
        endpointUri = resolvido.uri;
        mark('configurar endpoint', { endpoint_uri_resolvido: endpointUri, endpoint_uri_origem: resolvido.origem });
      }

      // Só o RASCUNHO deste formulário é reaproveitado. Flow já publicado não recebe
      // asset novo: cada nova versão nasce em um Flow novo na Meta.
      const draft = existing?.meta_flow_id && !['published', 'deprecated'].includes(String(existing.status || '').toLowerCase())
        ? existing.meta_flow_id
        : null;
      let metaFlowId = draft || null;
      // Sem rascunho salvo: só aproveita o Flow informado se ele ainda estiver em DRAFT na Meta.
      const anterior = draft ? null : (body.meta_flow_id || existing?.meta_flow_id || null);
      if (!metaFlowId && anterior) {
        const atual = await getFlow(creds, anterior).catch(() => null);
        if (atual && String(atual.status || '').toUpperCase() === 'DRAFT') {
          metaFlowId = anterior;
          mark('reaproveitar rascunho', { meta_flow_id: anterior });
        } else {
          mark('criar', { motivo: 'versao_anterior_publicada', meta_flow_id_anterior: anterior, status_anterior: atual?.status || null });
        }
      }
      let formId = existing?.id || body.form_id || null;

      // 1) Criar o Flow já com endpoint_uri · 2) enviar o JSON (asset)
      if (!metaFlowId) {
        const created = await step('criar', () => createWithUniqueName(creds, {
          name: body.name || 'Formulário', categories: body.categories || ['OTHER'], flow_json: flowJson,
          endpoint_uri: endpointUri || undefined,
        }));
        metaFlowId = created.id;
        mark('criar', { meta_flow_id: metaFlowId, endpoint_uri: endpointUri || null });
        // Guarda o rascunho JÁ: se uma etapa seguinte falhar, a próxima tentativa
        // continua neste mesmo Flow (e o editor consegue limpá-lo depois).
        formId = await step('salvar', () => saveForm(pool, {
          id: formId, ...base, base44_flow_id: body.base44_flow_id || existing?.base44_flow_id || null,
          meta_flow_id: metaFlowId, name: body.name || created.name || existing?.name || 'Formulário',
          categories: body.categories || ['OTHER'], status: 'draft', previous_meta_flow_id: anterior,
          screens: body.screens || existing?.screens || null, flow_json: flowJson || null,
        }));
        console.log(`[FLOW API] rascunho meta=${metaFlowId} form=${formId} endpoint=${endpointUri || '-'}`);
      } else if (flowJson) {
        await step('enviar asset', () => uploadFlowJson(creds, metaFlowId, flowJson));
        mark('enviar asset', { meta_flow_id: metaFlowId });
      }

      // 3) Ler o endpoint_uri gravado (GET) e configurar se estiver vazio.
      let details = await step('validar', () => getFlow(creds, metaFlowId));
      mark('validar', {
        meta_flow_id: metaFlowId, status: details?.status || null, endpoint_uri: details?.endpoint_uri || null,
        health: details?.health_status?.can_send_message || null, validation_errors: (details?.validation_errors || []).length,
      });
      // A Meta devolve o motivo exato da recusa: ele volta para o editor, no bloco afetado.
      const errosMeta = details?.validation_errors || [];
      if (errosMeta.length) {
        mark('validar', { bloqueio: 'validation_errors', erros: errosMeta.length });
        await step('salvar', () => saveForm(pool, {
          id: formId, ...base, meta_flow_id: metaFlowId,
          name: body.name || details.name || existing?.name || 'Formulário',
          categories: body.categories || details.categories || ['OTHER'], status: 'draft',
          screens: body.screens || existing?.screens || null, flow_json: flowJson || existing?.flow_json || null,
          validation_errors: errosMeta, previous_meta_flow_id: anterior,
        }));
        return send(200, {
          ok: false, stage: 'validar', form_id: formId, meta_flow_id: metaFlowId,
          validation_errors: errosMeta, trace,
          error: 'A Meta apontou erros no formulário — corrija antes de publicar.',
        });
      }
      withEndpoint = withEndpoint || needsEndpoint(details) || !!details?.endpoint_uri;
      if (withEndpoint && !details?.endpoint_uri) {
        if (!endpointBaseUrl) return send(200, { ok: false, stage: 'configurar endpoint', error: 'Servidor de agendamento sem endereço público (defina FLOW_BOOKING_ENDPOINT_BASE no Railway)', trace });
        const ep = await ensureEndpointUri(pool, {
          companyId, connectionId, creds, metaFlowId, endpointBase: endpointBaseUrl,
          previousFlowId: body.meta_flow_id || existing?.meta_flow_id || metaFlowId, mark,
        });
        details = ep.details || details;
        endpointUri = ep.endpoint_uri || ep.tentado || endpointUri;
        if (!ep.ok) {
          return send(200, {
            ok: false, stage: 'configurar endpoint', endpoint_uri: endpointUri, trace, http_status: 400,
            meta_error: ep.meta_error || null,
            error: ep.error === 'endpoint_uri não configurado'
              ? 'endpoint_uri não configurado — o Flow não foi validado'
              : ep.error,
          });
        }
      }
      // 4) Conferir: endpoint preenchido e health_status sem erro
      if (withEndpoint) {
        const blockers = endpointBlockers(details);
        if (blockers.length) return send(200, {
          ok: false, stage: 'configurar endpoint', endpoint_uri: details?.endpoint_uri || endpointUri,
          meta_flow_id: metaFlowId, validation_errors: details?.validation_errors || [],
          error: blockers.join(' '), trace, http_status: 400,
        });
      }
      const id = await step('salvar', () => saveForm(pool, {
        id: formId, ...base, base44_flow_id: body.base44_flow_id || existing?.base44_flow_id || null,
        meta_flow_id: metaFlowId, name: body.name || details.name || existing?.name || 'Formulário',
        categories: body.categories || details.categories || ['OTHER'], status: (details.status || 'DRAFT').toLowerCase(),
        screens: body.screens || existing?.screens || null, flow_json: body.screens && flowJson ? flowJson : (existing?.flow_json || null),
        json_version: details.json_version || null, preview_url: details.preview?.preview_url || null,
        validation_errors: details.validation_errors || [], previous_meta_flow_id: anterior,
      }));
      return send(200, {
        ok: true, form_id: id, meta_flow_id: metaFlowId, name: body.name || details.name, status: details.status,
        endpoint_uri: details.endpoint_uri || endpointUri || null, draft: !!(metaFlowId && String(details.status || '').toUpperCase() === 'DRAFT'),
        validation_errors: details.validation_errors || [], preview_url: details.preview?.preview_url || null,
        json_version: details.json_version || null, previous_meta_flow_id: anterior || null, trace,
      });
    }

    if (action === 'publish') {
      const existing = await findForm(pool, companyId, connectionId, { formId: body.form_id, metaFlowId: body.meta_flow_id });
      // Publica o mesmo Flow que a validação deixou como rascunho deste formulário.
      const storedDraft = existing?.meta_flow_id && !['published', 'deprecated'].includes(String(existing.status || '').toLowerCase())
        ? existing.meta_flow_id
        : null;
      const metaFlowId = storedDraft || body.meta_flow_id || existing?.meta_flow_id;
      if (!metaFlowId) return send(400, { ok: false, stage: 'publicar', error: 'Formulário ainda não existe na Meta — valide antes de publicar' });

      // 1) GET /{FLOW_ID}?fields=endpoint_uri — o valor lido vai para o log.
      let details = await step('validar', () => getFlow(creds, metaFlowId));
      mark('validar', {
        meta_flow_id: metaFlowId, status: details?.status || null, endpoint_uri: details?.endpoint_uri || null,
        health: details?.health_status?.can_send_message || null, validation_errors: (details?.validation_errors || []).length,
      });

      // Flow que já está publicado não é publicado de novo.
      if (String(details?.status || '').toUpperCase() === 'PUBLISHED') {
        mark('publicar', { meta_flow_id: metaFlowId, status: 'PUBLISHED', ja_publicado: true });
        if (existing) await step('salvar', () => saveForm(pool, { ...existing, status: 'published', validation_errors: [] }));
        return send(200, { ok: true, meta_flow_id: metaFlowId, status: 'PUBLISHED', endpoint_uri: details?.endpoint_uri || null, trace });
      }

      // 2) Flow que exige endpoint (data_api_version): configura e confere antes de publicar.
      const precisa = !!body.booking || flowWithEndpoint({}, existing?.flow_json)
        || !!details?.endpoint_uri || needsEndpoint(details);
      let endpointUsado = details?.endpoint_uri || null;
      if (precisa && !details?.endpoint_uri) {
        const endpointBaseUrl = endpointBase();
        if (!endpointBaseUrl) return send(200, { ok: false, stage: 'configurar endpoint', error: 'Servidor de agendamento sem endereço público (defina FLOW_BOOKING_ENDPOINT_BASE no Railway)', trace });
        const ep = await ensureEndpointUri(pool, {
          companyId, connectionId, creds, metaFlowId, endpointBase: endpointBaseUrl,
          previousFlowId: body.previous_flow_id || existing?.meta_flow_id || null, mark,
        });
        details = ep.details || details;
        endpointUsado = ep.endpoint_uri || ep.tentado || endpointUsado;
        if (!ep.ok) {
          return send(200, {
            ok: false, stage: 'configurar endpoint', endpoint_uri: endpointUsado, trace, http_status: 400,
            meta_error: ep.meta_error || null,
            error: ep.error === 'endpoint_uri não configurado'
              ? 'endpoint_uri não configurado — o Flow não foi publicado'
              : ep.error,
          });
        }
      }

      // 3) Guarda final: sem endpoint_uri confirmado, o publish NÃO é chamado.
      if (precisa && !details?.endpoint_uri) {
        mark('configurar endpoint', { bloqueio: 'endpoint_uri vazio — publish não chamado' });
        return send(200, {
          ok: false, stage: 'configurar endpoint', endpoint_uri: endpointUsado, trace, http_status: 400,
          error: 'endpoint_uri não configurado — o Flow não foi publicado',
        });
      }
      if (precisa) {
        const blockers = endpointBlockers(details);
        if (blockers.length) return send(200, {
          ok: false, stage: 'configurar endpoint', endpoint_uri: endpointUsado,
          meta_flow_id: metaFlowId, validation_errors: details?.validation_errors || [],
          error: blockers.join(' '), trace, http_status: 400,
        });
      }

      // Só publica sem erros de validação
      const valErrors = details?.validation_errors || [];
      if (valErrors.length) {
        return send(200, {
          ok: false, stage: 'validar', meta_flow_id: metaFlowId, validation_errors: valErrors, trace,
          error: 'A Meta apontou erros no formulário — corrija antes de publicar.',
        });
      }

      // 4) Publicar (só agora, com o endpoint confirmado pela Meta).
      await step('publicar', () => publishFlow(creds, metaFlowId));
      const after = await step('validar', () => getFlow(creds, metaFlowId));
      mark('publicar', { meta_flow_id: metaFlowId, status: after?.status || 'PUBLISHED', endpoint_uri: after?.endpoint_uri || null });
      if (existing) await step('salvar', () => saveForm(pool, { ...existing, status: (after.status || 'published').toLowerCase(), validation_errors: [] }));
      console.log(`[FLOW API] publicado meta=${metaFlowId} status=${after.status || 'PUBLISHED'} endpoint=${after.endpoint_uri ? 'ok' : '-'}`);
      return send(200, { ok: true, meta_flow_id: metaFlowId, status: after.status || 'PUBLISHED', endpoint_uri: after.endpoint_uri || null, trace });
    }

    // Rascunhos na Meta: lista as tentativas que sobraram (e limpa os órfãos, se pedido).
    if (action === 'drafts') {
      const meta = await listMetaFlows(creds).catch((e) => ({ data: [], error: e.message }));
      const { rows } = await pool.query(
        `select id, meta_flow_id, name, status from whatsapp_flow_forms
          where company_id = $1 and connection_id = $2 and meta_flow_id is not null`,
        [companyId, connectionId],
      ).catch(() => ({ rows: [] }));
      const porMeta = new Map(rows.map((r) => [r.meta_flow_id, r]));
      const drafts = (meta.data || [])
        .filter((f) => String(f.status || '').toUpperCase() === 'DRAFT')
        .map((f) => ({
          meta_flow_id: f.id, name: f.name || null, status: f.status,
          form_id: porMeta.get(f.id)?.id || null,
          form_name: porMeta.get(f.id)?.name || null,
          orfao: !porMeta.has(f.id),
        }));
      const deleted = [];
      if (body.delete_orphans) {
        for (const d of drafts.filter((x) => x.orfao)) {
          await deleteFlow(creds, d.meta_flow_id)
            .then(() => deleted.push(d.meta_flow_id))
            .catch((e) => console.warn(`[FLOW API] excluir rascunho ${d.meta_flow_id}: ${e.message}`));
        }
        console.log(`[FLOW API] rascunhos órfãos excluídos: ${deleted.length}`);
      }
      return send(200, { ok: true, drafts, deleted, meta_error: meta.error || null });
    }

    if (action === 'deprecate') {
      const existing = await findForm(pool, companyId, connectionId, { formId: body.form_id, metaFlowId: body.meta_flow_id });
      const metaFlowId = body.meta_flow_id || existing?.meta_flow_id;
      if (!metaFlowId) return send(400, { ok: false, error: 'Formulário não encontrado' });
      await deprecateFlow(creds, metaFlowId);
      if (existing) await saveForm(pool, { ...existing, status: 'deprecated' });
      return send(200, { ok: true, meta_flow_id: metaFlowId, status: 'DEPRECATED' });
    }

    if (action === 'delete') {
      const existing = await findForm(pool, companyId, connectionId, { formId: body.form_id, metaFlowId: body.meta_flow_id });
      const metaFlowId = body.meta_flow_id || existing?.meta_flow_id;
      if (metaFlowId) await deleteFlow(creds, metaFlowId).catch((e) => console.warn('[FLOW] excluir na Meta:', e.message));
      if (existing) await pool.query(`delete from whatsapp_flow_forms where id = $1`, [existing.id]);
      return send(200, { ok: true });
    }

    return send(400, { ok: false, error: `Ação desconhecida: ${action}` });
  } catch (e) {
    console.error(`[FLOW API] erro etapa=${e.stage || '-'} msg=${e.message}${e.meta ? ` meta=${JSON.stringify(e.meta)}` : ''}`);
    return send(200, {
      ok: false,
      stage: e.stage || null,
      error: e.message,
      meta_error: e.meta || null,
      http_status: e.status || null,
      trace,
    });
  }
}

module.exports = {
  pilotIds, isPilot, flowToken, parseFlowToken, isFormLinkToken, sendFlowMessage, handleFlowReply,
  handleBookingFlowReply, handleFlowApi,
};