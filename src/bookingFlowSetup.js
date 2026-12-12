// Chaves de criptografia do endpoint do Flow de agendamento + preparo do Flow por conexão.
// - Um único par RSA 2048 atende todos os números; a pública é cadastrada em cada número.
// - A privada vem de FLOW_BOOKING_PRIVATE_KEY (Railway) e nunca vai para log.
const crypto = require('crypto');
const { createFlow, getFlow, publishFlow, deprecateFlow, deleteFlow, setEncryptionKey, getEncryption } = require('./flowGraph');
const { bookingFlowJson, normalizeFields, hashFlowJson } = require('./bookingFlowJson');
const { loadCreds } = require('./botSettings');
const { versionInfo } = require('./buildInfo');

const APP_URL = String(process.env.APP_URL || 'https://gocrm.base44.app').replace(/\/+$/, '');
const opcoesDe = (t) => (t?.opcoes_duracao || []).map((o) => Number(o?.minutos)).filter((n) => n > 0);

/** Tipos ativos do calendário do bloco (mesma lista da página pública). */
async function pageTipos(slug) {
  if (!slug) return [];
  try {
    const res = await fetch(`${APP_URL}/functions/publicBooking`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'get_page', slug }),
      signal: AbortSignal.timeout(4000),
    });
    const data = await res.json().catch(() => null);
    return data?.ok ? (data.tipos || []) : [];
  } catch (e) {
    console.warn('[FLOW-BOOKING] tipos do calendário não lidos:', e.message);
    return [];
  }
}

/**
 * Telas de escolha só entram no JSON quando o contato tem o que escolher:
 * - TIPO: só quando o bloco não define o tipo e o calendário tem mais de um.
 * - DURAÇÃO: só quando a duração não é fixa no bloco e o tipo tem mais de uma opção.
 */
async function screenHints(spec = {}) {
  const tipos = await pageTipos(spec.booking_slug || '');
  const tipoDefinido = !!(spec.tipo_id || spec.tipo_reserva_id);
  const tipo = spec.tipo_id
    ? (tipos.find((t) => String(t.id) === String(spec.tipo_id)) || null)
    : (tipos.length === 1 ? tipos[0] : null);
  const duracaoFixa = spec.duracao_modo === 'fixa' || spec.duracao_modo === 'variavel';
  const showTipo = !tipoDefinido && tipos.length > 1;
  // Tipo definido fora da lista pública: mantém a tela para não faltar passo no Flow
  const showDuracao = !duracaoFixa && (tipo ? opcoesDe(tipo).length > 1 : tipos.length > 1 || tipoDefinido);
  return { showTipo, showDuracao };
}

let PRIVATE_KEY = null;
let PUBLIC_PEM = '';
let EPHEMERAL = false;

// Chave temporária só pode existir em desenvolvimento (NODE_ENV=development|dev).
// Em produção, sem FLOW_BOOKING_PRIVATE_KEY: nenhuma chave é gerada nem cadastrada.
const IS_DEV = ['development', 'dev'].includes(String(process.env.NODE_ENV || '').toLowerCase());
const NO_KEY_MESSAGE = 'Chave de criptografia não configurada no servidor';
// Meta recusa publicar qualquer Flow desta conta (139000/4233020) — o envio segue pelo link da Página.
const INTEGRITY_MESSAGE = 'A Meta ainda não liberou formulários dentro do WhatsApp para esta conta. Enquanto isso, o agendamento é enviado pelo link da página.';

function ensureKeys() {
  if (PRIVATE_KEY) return true;
  const raw = String(process.env.FLOW_BOOKING_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
  if (raw) {
    PRIVATE_KEY = crypto.createPrivateKey(raw);
    PUBLIC_PEM = String(process.env.FLOW_BOOKING_PUBLIC_KEY || '').replace(/\\n/g, '\n').trim()
      || crypto.createPublicKey(PRIVATE_KEY).export({ type: 'spki', format: 'pem' });
    console.log('[FLOW-BOOKING] par RSA carregado do ambiente');
    return true;
  }
  if (!IS_DEV) {
    console.error('[FLOW-BOOKING] FLOW_BOOKING_PRIVATE_KEY ausente — agendamento no WhatsApp desativado (envio pelo link da Página)');
    return false;
  }
  const pair = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  PRIVATE_KEY = crypto.createPrivateKey(pair.privateKey);
  PUBLIC_PEM = pair.publicKey;
  EPHEMERAL = true;
  console.warn('[FLOW-BOOKING] NODE_ENV de desenvolvimento sem FLOW_BOOKING_PRIVATE_KEY — chave temporária gerada neste boot');
  return true;
}

const hasKey = () => ensureKeys();
const privateKey = () => { if (!ensureKeys()) throw new Error(NO_KEY_MESSAGE); return PRIVATE_KEY; };
const publicKeyPem = () => { if (!ensureKeys()) throw new Error(NO_KEY_MESSAGE); return PUBLIC_PEM; };
const isEphemeral = () => (ensureKeys() ? EPHEMERAL : false);
const keyFingerprint = () => (ensureKeys()
  ? crypto.createHash('sha256').update(PUBLIC_PEM).digest('hex').slice(0, 16)
  : null);

// Erros da Meta em português para o painel do nó.
function friendly(message) {
  const m = String(message || '');
  if (/public.?key/i.test(m)) return 'A Meta recusou a chave de criptografia do número. Use "Recadastrar chave em todas as conexões".';
  if (/endpoint/i.test(m) && /health|ping|unreachable/i.test(m)) return 'A Meta não conseguiu falar com o servidor de agendamento. Verifique se o worker está no ar.';
  if (/endpoint_uri/i.test(m) && /not a valid uri|invalid uri/i.test(m)) return 'A URL do endpoint de agendamento está inválida. Confira FLOW_BOOKING_ENDPOINT_BASE no Railway.';
  if (/endpoint_uri/i.test(m)) return 'O endpoint do formulário de agendamento não está configurado na Meta.';
  if (/json/i.test(m) && /invalid|validation/i.test(m)) return 'A Meta recusou a estrutura do formulário de agendamento.';
  if (/integridade|integrity|139000|4233020/i.test(m)) return INTEGRITY_MESSAGE;
  return m || 'Não foi possível preparar o agendamento no WhatsApp.';
}

async function saveStatus(pool, { companyId, connectionId, creds, patch }) {
  if (!pool) return;
  try {
    await pool.query(
      `insert into whatsapp_flow_endpoint (connection_id, company_id, phone_number_id, waba_id, updated_at)
       values ($1,$2,$3,$4,now())
       on conflict (connection_id) do update set updated_at = now()`,
      [connectionId, companyId, creds?.phone_number_id || null, creds?.waba_id || null],
    );
    const keys = Object.keys(patch || {});
    if (!keys.length) return;
    const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
    await pool.query(
      `update whatsapp_flow_endpoint set ${sets}, updated_at = now() where connection_id = $1`,
      [connectionId, ...keys.map((k) => patch[k])],
    );
  } catch (e) {
    console.warn('[FLOW-BOOKING] status não salvo:', e.message);
  }
}

// Cadastra a chave pública no número da conexão (idempotente).
async function registerKey(pool, { companyId, connectionId, creds }) {
  if (!ensureKeys()) {
    await saveStatus(pool, {
      companyId, connectionId, creds,
      patch: { last_error: NO_KEY_MESSAGE, key_fingerprint: null, key_signature_status: null },
    });
    return { ok: false, code: 'no_key', error: NO_KEY_MESSAGE };
  }
  // Reaproveita a chave que JÁ está registrada no número quando é a mesma:
  // o Flow antigo continua valendo e a publicação não mexe na chave a cada vez.
  const sameKey = (a, b) => String(a || '').replace(/\s+/g, '') === String(b || '').replace(/\s+/g, '');
  let status = 'VALID';
  let atual = null;
  try {
    atual = await getEncryption(creds);
  } catch (e) {
    console.warn('[FLOW-BOOKING] chave atual não lida:', e.message);
  }

  const registrada = String(atual?.business_public_key || '');
  const assinatura = String(atual?.business_public_key_signature_status || 'VALID');
  // Mesma chave do ambiente e assinatura saudável → não reenvia nada
  const reaproveita = !!registrada && sameKey(registrada, publicKeyPem()) && assinatura !== 'MISMATCH';

  if (reaproveita) {
    status = assinatura;
    console.log('[FLOW-BOOKING] chave do número reaproveitada (mesma do ambiente)');
  } else {
    try {
      await setEncryptionKey(creds, publicKeyPem());
    } catch (e) {
      await saveStatus(pool, { companyId, connectionId, creds, patch: { last_error: friendly(e.message), key_fingerprint: keyFingerprint() } });
      return { ok: false, error: friendly(e.message) };
    }
    try {
      const st = await getEncryption(creds);
      status = st?.business_public_key_signature_status || 'VALID';
    } catch (e) {
      console.warn('[FLOW-BOOKING] status da chave não lido:', e.message);
    }
  }
  await saveStatus(pool, {
    companyId, connectionId, creds,
    patch: { key_fingerprint: keyFingerprint(), key_signature_status: status, key_set_at: new Date().toISOString(), last_error: null },
  });
  return { ok: status !== 'MISMATCH', status };
}

async function saveBookingForm(pool, { existingId, companyId, connectionId, creds, metaFlowId, flowJson, status, validationErrors, jsonVersion, previewUrl }) {
  if (existingId) {
    await pool.query(
      `update whatsapp_flow_forms set meta_flow_id = $2, status = $3, flow_json = $4::jsonb, json_version = $5,
         preview_url = coalesce($6, preview_url), validation_errors = $7::jsonb, updated_at = now()
       where id = $1`,
      [existingId, metaFlowId, status, JSON.stringify(flowJson), jsonVersion || null, previewUrl || null, JSON.stringify(validationErrors || [])],
    );
    return existingId;
  }
  const id = crypto.randomBytes(12).toString('hex');
  await pool.query(
    `insert into whatsapp_flow_forms (id, company_id, connection_id, phone_number_id, waba_id, meta_flow_id, name, categories,
       status, flow_json, json_version, preview_url, validation_errors, kind, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10::jsonb,$11,$12,$13::jsonb,'booking',now())`,
    [id, companyId, connectionId, creds.phone_number_id || null, creds.waba_id || null, metaFlowId, 'Agendamento GOcrm',
      JSON.stringify(['APPOINTMENT_BOOKING']), status, JSON.stringify(flowJson), jsonVersion || null, previewUrl || null,
      JSON.stringify(validationErrors || [])],
  );
  return id;
}

/**
 * Garante (cria e publica uma única vez) o Flow de agendamento da conexão,
 * com o endpoint configurado e a chave pública cadastrada no número.
 */
async function ensureBookingFlow(pool, { companyId, connectionId, creds, endpointBase, logoUrl }) {
  if (!pool) return { ok: false, error: 'Banco indisponível' };
  if (!creds?.phone_number_id || !creds?.waba_id) return { ok: false, error: 'WhatsApp não conectado para esta conexão' };
  // Sem chave configurada não cadastra nada na Meta nem publica o Flow.
  if (!ensureKeys()) return { ok: false, code: 'no_key', error: NO_KEY_MESSAGE };

  const key = await registerKey(pool, { companyId, connectionId, creds });
  if (!key.ok) return { ok: false, error: key.error };

  const { rows } = await pool.query(
    `select id, meta_flow_id, md5(flow_json::text) as hash from whatsapp_flow_forms where connection_id = $1 and kind = 'booking' order by updated_at desc limit 1`,
    [connectionId],
  );
  const current = rows[0];

  const endpointUri = `${String(endpointBase).replace(/\/+$/, '')}/flows/booking?c=${encodeURIComponent(connectionId)}`;
  const flowJson = bookingFlowJson({ logoUrl });
  // Estrutura nova (telas de tipo/duração) republica o Flow já existente da conexão
  const { rows: hashRows } = await pool.query(`select md5($1::jsonb::text) as hash`, [JSON.stringify(flowJson)]);
  const jsonMudou = !current || current.hash !== hashRows[0]?.hash;

  if (current?.meta_flow_id) {
    const details = await getFlow(creds, current.meta_flow_id).catch(() => null);
    if (details?.status === 'PUBLISHED' && !(details.validation_errors || []).length && !jsonMudou) {
      await saveStatus(pool, {
        companyId, connectionId, creds,
        patch: { meta_flow_id: current.meta_flow_id, flow_status: 'PUBLISHED', endpoint_uri: details.endpoint_uri || null, last_error: null },
      });
      return { ok: true, meta_flow_id: current.meta_flow_id, status: 'PUBLISHED' };
    }
    if (jsonMudou) {
      // Atualiza o JSON do Flow existente e publica de novo (mesmo id, mesmas mensagens enviadas)
      try {
        await uploadFlowJson(creds, current.meta_flow_id, flowJson);
        await publishFlow(creds, current.meta_flow_id).catch((e) => console.warn('[FLOW-BOOKING] publicar atualização:', e.message));
        const atualizado = await getFlow(creds, current.meta_flow_id).catch(() => null);
        const erros = atualizado?.validation_errors || [];
        if (!erros.length && atualizado?.status === 'PUBLISHED') {
          await saveBookingForm(pool, {
            existingId: current.id, companyId, connectionId, creds, metaFlowId: current.meta_flow_id, flowJson,
            status: String(atualizado.status || 'published').toLowerCase(),
            validationErrors: erros, jsonVersion: atualizado.json_version || null,
            previewUrl: atualizado.preview?.preview_url || null,
          });
          await saveStatus(pool, {
            companyId, connectionId, creds,
            patch: { meta_flow_id: current.meta_flow_id, flow_status: 'PUBLISHED', endpoint_uri: atualizado.endpoint_uri || endpointUri, last_error: null },
          });
          console.log(`[FLOW-BOOKING] Flow de agendamento atualizado e republicado (${current.meta_flow_id})`);
          return { ok: true, meta_flow_id: current.meta_flow_id, status: 'PUBLISHED', updated: true };
        }
        console.warn('[FLOW-BOOKING] atualização do Flow recusada:', (erros[0]?.message) || atualizado?.status);
      } catch (e) {
        console.warn('[FLOW-BOOKING] falha ao atualizar o Flow existente:', e.message);
      }
    }
  }
  let created;
  try {
    created = await createFlow(creds, {
      name: 'Agendamento GOcrm',
      categories: ['APPOINTMENT_BOOKING'],
      flow_json: flowJson,
      endpoint_uri: endpointUri,
      publish: true,
    });
  } catch (e) {
    await saveStatus(pool, { companyId, connectionId, creds, patch: { last_error: friendly(e.message), endpoint_uri: endpointUri } });
    return { ok: false, error: friendly(e.message) };
  }

  const metaFlowId = created.id;
  let details = await getFlow(creds, metaFlowId).catch(() => null);
  if (details && details.status !== 'PUBLISHED') {
    await publishFlow(creds, metaFlowId).catch((e) => console.warn('[FLOW-BOOKING] publicar:', e.message));
    details = await getFlow(creds, metaFlowId).catch(() => details);
  }
  const errors = details?.validation_errors || [];
  if (errors.length) {
    const msg = errors[0]?.error_user_msg || errors[0]?.message || 'Estrutura recusada pela Meta';
    await saveStatus(pool, { companyId, connectionId, creds, patch: { meta_flow_id: metaFlowId, flow_status: details?.status || 'DRAFT', last_error: friendly(msg), endpoint_uri: endpointUri } });
    return { ok: false, error: friendly(msg) };
  }

  await saveBookingForm(pool, {
    existingId: current?.id, companyId, connectionId, creds, metaFlowId, flowJson,
    status: String(details?.status || 'published').toLowerCase(),
    validationErrors: errors, jsonVersion: details?.json_version || null,
    previewUrl: details?.preview?.preview_url || null,
  });
  await saveStatus(pool, {
    companyId, connectionId, creds,
    patch: { meta_flow_id: metaFlowId, flow_status: String(details?.status || 'PUBLISHED'), endpoint_uri: endpointUri, last_error: null },
  });
  console.log(`[FLOW-BOOKING] Flow de agendamento pronto conn=${connectionId.slice(0, 8)}… meta=${metaFlowId} chave=${keyFingerprint()}`);
  return { ok: true, meta_flow_id: metaFlowId, status: details?.status || 'PUBLISHED' };
}

/** Status do agendamento no WhatsApp para o painel do nó (não publica nada). */
async function bookingStatus(pool, { companyId, connectionId, creds }) {
  if (!pool) return { ok: false, error: 'Banco indisponível' };
  if (!ensureKeys()) {
    return {
      ok: false, code: 'no_key', key_configured: false, ready: false, error: NO_KEY_MESSAGE,
      meta_flow_id: null, flow_status: null, key_status: null, key_fingerprint: null,
      ephemeral_key: false, worker: versionInfo(),
    };
  }
  const { rows } = await pool.query(
    `select meta_flow_id, flow_status, endpoint_uri, key_signature_status, last_error
       from whatsapp_flow_endpoint where connection_id = $1 limit 1`, [connectionId],
  ).catch(() => ({ rows: [] }));
  const st = rows[0];
  // A chave é conferida ao vivo (a própria Meta diz se reconhece a pública).
  let keyStatus = st?.key_signature_status || null;
  if (creds?.phone_number_id) {
    const enc = await getEncryption(creds).catch(() => null);
    if (enc) keyStatus = enc.business_public_key_signature_status || keyStatus;
  }
  const ready = !!(st?.meta_flow_id && String(st?.flow_status || '').toUpperCase() === 'PUBLISHED' && keyStatus !== 'MISMATCH');
  return {
    ok: true,
    ready,
    key_configured: true,
    meta_flow_id: st?.meta_flow_id || null,
    flow_status: st?.flow_status || null,
    key_status: keyStatus,
    key_fingerprint: keyFingerprint(),
    ephemeral_key: isEphemeral(),
    worker: versionInfo(),
    error: st?.last_error || null,
  };
}

/** Recadastra a chave pública em todas as conexões (rotação ou vazamento). */
async function rotateAll(pool, { companyId } = {}) {
  if (!pool) return { ok: false, error: 'Banco indisponível' };
  if (!ensureKeys()) return { ok: false, code: 'no_key', error: NO_KEY_MESSAGE };
  const { rows } = await pool.query(
    `select id, company_id, phone_number_id from crm_whatsapp_connections
     where ($1::text is null or company_id = $1) and phone_number_id is not null`,
    [companyId || null],
  );
  const out = { ok: true, fingerprint: keyFingerprint(), total: rows.length, done: 0, failed: [] };
  for (const conn of rows) {
    const creds = await loadCreds(conn.company_id, conn.id).catch(() => null);
    if (!creds?.ok) { out.failed.push({ connection_id: conn.id, error: 'sem credenciais' }); continue; }
    const res = await registerKey(pool, { companyId: conn.company_id, connectionId: conn.id, creds });
    if (res.ok) out.done++;
    else out.failed.push({ connection_id: conn.id, error: res.error });
  }
  console.log(`[FLOW-BOOKING] chave recadastrada em ${out.done}/${out.total} conexões (${out.fingerprint})`);
  return out;
}

// ── Log de publicação (criação/validação/publicação/descontinuação) ──
let logTableReady = false;
async function logPublish(pool, row) {
  if (!pool) return;
  try {
    if (!logTableReady) {
      await pool.query(`create table if not exists whatsapp_flow_publish_log (
        id text primary key,
        company_id text,
        connection_id text,
        base44_flow_id text,
        node_id text,
        block_id text,
        meta_flow_id text,
        version int,
        hash text,
        action text,
        status text,
        response jsonb,
        created_at timestamptz default now()
      )`);
      logTableReady = true;
    }
    await pool.query(
      `insert into whatsapp_flow_publish_log
        (id, company_id, connection_id, base44_flow_id, node_id, block_id, meta_flow_id, version, hash, action, status, response)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)`,
      [crypto.randomBytes(12).toString('hex'), row.company_id || null, row.connection_id || null,
        row.base44_flow_id || null, row.node_id || null, row.block_id || null, row.meta_flow_id || null,
        row.version ?? null, row.hash || null, row.action || 'publish', row.status || null,
        JSON.stringify(row.response || {})],
    );
  } catch (e) {
    console.warn('[FLOW-BOOKING] log de publicação não gravado:', e.message);
  }
}

// Erros da Meta traduzidos, apontando o campo/tela quando o caminho permite.
const ERROR_RULES = [
  { re: /property\s+"?([\w.-]+)"?\s+is missing|missing required|is required|must be provided/i, msg: (m) => `Falta um dado obrigatório${m[1] ? ` ("${m[1]}")` : ''}.` },
  { re: /already used|duplicated?|not unique/i, msg: () => 'Há um nome de campo repetido no formulário.' },
  { re: /must not be empty|cannot be empty|is empty/i, msg: () => 'Um texto obrigatório ficou vazio.' },
  { re: /too long|max length|characters?/i, msg: () => 'Um texto passou do limite de caracteres da Meta (rótulos até 20 letras).' },
  { re: /invalid value|invalid input|not a valid|invalid format/i, msg: () => 'Um valor está em formato inválido.' },
  { re: /name .*pattern|invalid name/i, msg: () => 'Um nome interno de campo ficou inválido.' },
  { re: /terminal|complete action|success screen/i, msg: () => 'A última tela precisa concluir o formulário.' },
];
function translateErrors(errors, fields) {
  return (errors || []).map((e) => {
    const technical = String(e?.error_description || e?.message || e?.error_user_msg || JSON.stringify(e));
    const hay = [e?.path, e?.pointer, (e?.pointers || []).map((p) => p?.path).join(' '), technical].filter(Boolean).join(' ');
    const screen = (hay.match(/screens\[(\d+)\]/) || [])[1];
    const hit = fields.find((f) => new RegExp(`(?:name|label)\\s*[:=]?\\s*"?${f.name}"?`, 'i').test(hay))
      || fields.find((f) => hay.toLowerCase().includes(String(f.label || '').toLowerCase()) && f.label);
    const rule = ERROR_RULES.find((r) => r.re.test(technical));
    const msg = rule ? rule.msg(technical.match(rule.re) || []) : 'A Meta recusou parte do formulário.';
    const onde = hit ? ` Campo "${hit.label}".` : screen !== undefined ? ` Tela ${Number(screen) + 1}.` : '';
    return { message: `${msg}${onde}`, technical: technical.slice(0, 400), field: hit?.name || null };
  });
}

/**
 * Publica o Flow do bloco de agendamento a partir da configuração atual:
 * cria → valida → publica → descontinua o anterior.
 * Hash igual ao último publicado = nada é criado na Meta.
 */
async function publishBookingFlow(pool, { companyId, connectionId, creds, endpointBase, spec, previous, base44FlowId, nodeId, blockId }) {
  if (!creds?.phone_number_id || !creds?.waba_id) return { ok: false, status: 'error', error: 'WhatsApp não conectado para esta conexão' };
  if (!ensureKeys()) return { ok: false, status: 'error', code: 'no_key', error: NO_KEY_MESSAGE };
  if (!endpointBase) return { ok: false, status: 'error', error: 'Servidor de agendamento sem endereço público (defina FLOW_BOOKING_ENDPOINT_BASE no Railway)' };

  const fields = normalizeFields(spec?.fields || []);
  const hints = await screenHints(spec || {});
  const flowJson = bookingFlowJson({ logoUrl: spec?.logo_url || '', fields, ...hints });
  const hash = hashFlowJson(flowJson);
  const prev = previous || {};

  // Hash igual ao publicado: não cria nada na Meta.
  if (prev.flow_id && prev.flow_hash === hash) {
    const details = await getFlow(creds, prev.flow_id).catch(() => null);
    if (details?.status === 'PUBLISHED') {
      return { ok: true, unchanged: true, meta_flow_id: prev.flow_id, version: Number(prev.flow_version) || 0, hash, status: 'PUBLISHED' };
    }
  }

  const key = await registerKey(pool, { companyId, connectionId, creds });
  if (!key.ok) return { ok: false, status: 'error', error: key.error };

  const version = Math.max(1, Number(prev.flow_version) || 0) + 1;
  const endpointUri = `${String(endpointBase).replace(/\/+$/, '')}/flows/booking?c=${encodeURIComponent(connectionId)}`;
  const log = (action, status, response, metaFlowId) => logPublish(pool, {
    company_id: companyId, connection_id: connectionId, base44_flow_id: base44FlowId || null,
    node_id: nodeId || null, block_id: blockId || null, meta_flow_id: metaFlowId || null,
    version, hash, action, status, response,
  });

  let created;
  try {
    created = await createFlow(creds, {
      name: `Agendamento - v${version}`,
      categories: ['APPOINTMENT_BOOKING'],
      flow_json: flowJson,
      endpoint_uri: endpointUri,
    });
  } catch (e) {
    await log('create', 'error', { error: e.message, meta: e.meta || null }, null);
    return { ok: false, status: 'error', error: friendly(e.message), meta_error: e.meta || null };
  }

  const metaFlowId = created.id;
  await log('create', 'created', { name: created.name || null, endpoint_uri: endpointUri }, metaFlowId);

  let details = await getFlow(creds, metaFlowId).catch(() => null);
  let errors = details?.validation_errors || [];
  if (errors.length) {
    // Não publica: apaga o rascunho recusado e devolve os erros em português.
    await deleteFlow(creds, metaFlowId).catch(() => {});
    await log('validate', 'invalid', { errors }, metaFlowId);
    return { ok: false, status: 'invalid', error: 'A Meta recusou o formulário — corrija os campos indicados.', errors: translateErrors(errors, fields) };
  }

  try {
    await publishFlow(creds, metaFlowId);
  } catch (e) {
    await log('publish', 'error', { error: e.message, meta: e.meta || null }, metaFlowId);
    return { ok: false, status: 'error', error: friendly(e.message), meta_error: e.meta || null, meta_flow_id: metaFlowId };
  }

  details = await getFlow(creds, metaFlowId).catch(() => details);
  errors = details?.validation_errors || [];
  if (errors.length || details?.status !== 'PUBLISHED') {
    await log('publish', 'error', { status: details?.status || null, errors }, metaFlowId);
    return {
      ok: false, status: 'error', meta_flow_id: metaFlowId,
      error: details?.status !== 'PUBLISHED'
        ? `A Meta não confirmou a publicação (status ${details?.status || 'desconhecido'}).`
        : 'A Meta recusou o formulário — corrija os campos indicados.',
      errors: translateErrors(errors, fields),
    };
  }

  // Só descontinua o anterior depois que o novo está publicado.
  let deprecated = null;
  if (prev.flow_id && prev.flow_id !== metaFlowId) {
    try {
      await deprecateFlow(creds, prev.flow_id);
      deprecated = prev.flow_id;
      await log('deprecate', 'deprecated', { replaced_by: metaFlowId }, prev.flow_id);
    } catch (e) {
      console.warn(`[FLOW-BOOKING] descontinuar ${prev.flow_id}:`, e.message);
      await log('deprecate', 'error', { error: e.message }, prev.flow_id);
    }
  }

  await log('publish', 'published', {
    version, preview_url: details?.preview?.preview_url || null, json_version: details?.json_version || null,
  }, metaFlowId);
  console.log(`[FLOW-BOOKING] Flow do bloco publicado v${version} conn=${String(connectionId).slice(0, 8)}… meta=${metaFlowId} hash=${hash.slice(0, 12)}…`);

  return {
    ok: true, meta_flow_id: metaFlowId, version, hash, status: 'PUBLISHED',
    published_at: new Date().toISOString(), deprecated,
    preview_url: details?.preview?.preview_url || null, json_version: details?.json_version || null,
  };
}

module.exports = {
  privateKey, publicKeyPem, keyFingerprint, isEphemeral, hasKey, NO_KEY_MESSAGE,
  ensureBookingFlow, publishBookingFlow, bookingStatus, registerKey, rotateAll, friendly,
};