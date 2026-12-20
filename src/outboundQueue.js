// Fila única de envio por número de WhatsApp — guardada no Supabase (sem Redis).
// Cada envio é uma linha em outbound_messages: número, contato, ordem e situação
// (waiting = esperando, sending = enviando, sent = enviado, failed = falhou).
// Dois ritmos separados:
//   1) ritmo geral do número — 10 envios por segundo (NUMBER_GAP_MS = 100 ms);
//   2) espaçamento para o mesmo contato — 1 segundo (CONTACT_GAP_MS = 1000 ms), na ordem.
// Ao pegar um envio o worker marca 'sending' com claimed_at, e a linha é reservada
// (FOR UPDATE SKIP LOCKED): dois workers nunca pegam a mesma mensagem.
// Se o worker reiniciar, o que estava 'sending' volta para a fila depois de
// OUTBOUND_STUCK_MINUTES (sem duplicar o que a Meta já confirmou).
const crypto = require('crypto');

const GRAPH = 'https://graph.facebook.com/v22.0';

const NUMBER_GAP_MS = Number(process.env.NUMBER_GAP_MS || 100);
const CONTACT_GAP_MS = Number(process.env.CONTACT_GAP_MS || 1000);
const STUCK_MINUTES = Number(process.env.OUTBOUND_STUCK_MINUTES || 3);
const KEEP_SENT_DAYS = Number(process.env.OUTBOUND_KEEP_SENT_DAYS || 3);

const MAX_ATTEMPTS = 5;
const RATE_LIMIT_WAITS = [1000, 2000, 5000, 10000, 20000];
const RATE_LIMIT_CODES = [130429, 131056, 80007, 4, 613];
const RATE_LIMIT_REASON = 'A Meta limitou os envios deste número. A mensagem não foi entregue; tente de novo em alguns minutos.';
const STUCK_REASON = 'O worker reiniciou no meio do envio e a Meta não confirmou a mensagem.';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pool = null;
let loopRunning = false;
let timers = [];
let lastCleanup = 0;

/** O pool do Postgres/Supabase é entregue pelo server.js ao iniciar. */
function setQueuePool(p) {
  pool = p;
  if (timers.length) return;
  timers = [setInterval(tick, 120), setInterval(houseKeeping, 20000)];
  timers.forEach((t) => t.unref?.());
  console.log('[FILA] fila do Supabase iniciada (outbound_messages)');
}

// ── Pegar o próximo envio ──
// A própria consulta respeita os ritmos (último envio do número e do contato) e a
// ordem da fila; a linha escolhida já sai marcada como 'sending'.
const CLAIM_SQL = `
  with next as (
    select m.id
    from outbound_messages m
    where m.status = 'waiting'
      and m.next_attempt_at <= now()
      and not exists (
        select 1 from outbound_messages p
        where p.phone_number_id = m.phone_number_id
          and p.sent_at is not null
          and p.sent_at > now() - ($1::int * interval '1 millisecond')
      )
      -- um envio em andamento por número: dois workers nunca pegam dois do mesmo número
      and not exists (
        select 1 from outbound_messages s
        where s.phone_number_id = m.phone_number_id
          and s.status = 'sending'
      )
      and not exists (
        select 1 from outbound_messages c
        where c.phone_number_id = m.phone_number_id
          and c.contact_phone = m.contact_phone
          and c.sent_at is not null
          and c.sent_at > now() - ($2::int * interval '1 millisecond')
      )
    order by m.seq
    limit 1
    for update of m skip locked
  )
  update outbound_messages o
  set status = 'sending', claimed_at = now(), attempts = o.attempts + 1
  from next
  where o.id = next.id
  returning o.*`;

async function claimNext() {
  const { rows } = await pool.query(CLAIM_SQL, [NUMBER_GAP_MS, CONTACT_GAP_MS]);
  return rows[0] || null;
}

function isRateLimit(status, r) {
  if (status === 429) return true;
  if (RATE_LIMIT_CODES.includes(Number(r.code))) return true;
  return /rate limit|limit reached|limite/i.test(String(r.error || ''));
}

async function postOnce(job) {
  const res = await fetch(`${GRAPH}/${job.phone_number_id}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${job.access_token}` },
    body: JSON.stringify(job.payload),
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  const id = data.messages?.[0]?.id;
  if (id) return { ok: true, message_id: id, status: res.status };
  return {
    ok: false,
    status: res.status,
    code: data.error?.code ?? null,
    error: data.error?.error_user_msg || data.error?.message || `HTTP ${res.status}`,
  };
}

async function markSent(row, messageId) {
  await pool.query(
    `update outbound_messages
        set status = 'sent', sent_at = now(), claimed_at = null, whatsapp_message_id = $2, error_reason = null
      where id = $1`,
    [row.id, messageId],
  );
  return { ok: true, sent: true, message_id: messageId, id: row.id };
}

async function retryLater(row, reason, waitMs) {
  await pool.query(
    `update outbound_messages
        set status = 'waiting', claimed_at = null, error_reason = $2,
            next_attempt_at = now() + ($3::int * interval '1 millisecond')
      where id = $1`,
    [row.id, reason, waitMs],
  );
  return null;
}

async function markFailed(row, reason) {
  await pool.query(
    `update outbound_messages
        set status = 'failed', claimed_at = null, error_reason = $2
      where id = $1`,
    [row.id, reason],
  );
  return { ok: false, error: reason, id: row.id };
}

// Uma mensagem: quando a Meta limita (ou o envio oscila), volta para a fila com
// espera crescente (1s, 2s, 5s, 10s, 20s) — no máximo 5 tentativas.
async function deliver(row) {
  let r;
  try {
    r = await postOnce(row);
  } catch (e) {
    r = { ok: false, status: 0, error: e.message };
  }
  if (r.ok) return markSent(row, r.message_id);

  const rate = isRateLimit(r.status, r);
  const retryable = rate || r.status >= 500 || r.status === 0;
  if (retryable && row.attempts < MAX_ATTEMPTS) {
    const wait = RATE_LIMIT_WAITS[row.attempts - 1] ?? RATE_LIMIT_WAITS[RATE_LIMIT_WAITS.length - 1];
    console.warn(`[FILA] ${row.phone_number_id} ${rate ? 'limite da Meta' : 'instabilidade'} — nova tentativa em ${wait}ms (${row.attempts}/${MAX_ATTEMPTS})`);
    return retryLater(row, rate ? RATE_LIMIT_REASON : r.error, wait);
  }
  if (rate) {
    console.warn(`[FILA] ${row.phone_number_id} limite de envio após ${MAX_ATTEMPTS} tentativas — falha registrada`);
    return markFailed(row, RATE_LIMIT_REASON);
  }
  return markFailed(row, r.error);
}

// Ciclo da fila: pega um envio, entrega, pega o próximo. Quando não há nada
// liberado pelos ritmos, a consulta volta vazia e o ciclo espera 120 ms.
async function tick() {
  if (!pool || loopRunning) return;
  loopRunning = true;
  try {
    for (;;) {
      const row = await claimNext();
      if (!row) break;
      await deliver(row);
    }
  } catch (e) {
    console.error('[FILA] erro no ciclo:', e.message);
  } finally {
    loopRunning = false;
  }
}

// Devolve para a fila o que ficou travado em 'sending' (worker reiniciou no meio do
// envio) e apaga as linhas já enviadas depois de alguns dias.
async function houseKeeping() {
  if (!pool) return;
  try {
    // A Meta confirmou e o worker caiu antes de marcar: só fecha a linha, não reenvia.
    await pool.query(
      `update outbound_messages
          set status = 'sent', sent_at = coalesce(sent_at, claimed_at, now()), claimed_at = null
        where status = 'sending' and whatsapp_message_id is not null`,
    );
    // Nada foi entregue e a linha ficou travada: volta para a fila.
    await pool.query(
      `update outbound_messages
          set status = 'waiting', claimed_at = null, next_attempt_at = now()
        where status = 'sending' and whatsapp_message_id is null
          and claimed_at < now() - ($1::int * interval '1 minute')
          and attempts < $2`,
      [STUCK_MINUTES, MAX_ATTEMPTS],
    );
    // Já tentou o máximo e não foi confirmado: falha com motivo em português.
    await pool.query(
      `update outbound_messages
          set status = 'failed', claimed_at = null, error_reason = $3
        where status = 'sending' and whatsapp_message_id is null
          and claimed_at < now() - ($1::int * interval '1 minute')
          and attempts >= $2`,
      [STUCK_MINUTES, MAX_ATTEMPTS, STUCK_REASON],
    );
    // Limpeza: linhas enviadas saem da tabela depois de KEEP_SENT_DAYS (1x por hora).
    if (Date.now() - lastCleanup > 60 * 60 * 1000) {
      lastCleanup = Date.now();
      const del = await pool.query(
        `delete from outbound_messages
          where status = 'sent' and sent_at < now() - ($1::int * interval '1 day')`,
        [KEEP_SENT_DAYS],
      );
      if (del.rowCount) console.log(`[FILA] limpeza: ${del.rowCount} linha(s) enviada(s) apagada(s)`);
    }
  } catch (e) {
    console.error('[FILA] erro na manutenção:', e.message);
  }
}

// Espera a linha sair de 'waiting'/'sending'. Se demorar (fila longa), devolve
// queued: true — a mensagem continua na fila e vai sair, sem reenvio.
async function waitFor(row, waitMs) {
  const deadline = Date.now() + waitMs;
  let cur = row;
  for (;;) {
    if (cur.status === 'sent') return { ok: true, sent: true, message_id: cur.whatsapp_message_id || null, id: cur.id };
    if (cur.status === 'failed') return { ok: false, error: cur.error_reason || 'O envio falhou.', id: cur.id };
    if (Date.now() >= deadline) return { ok: true, queued: true, message_id: null, id: cur.id };
    await sleep(250);
    const q = await pool.query('select id, status, whatsapp_message_id, error_reason from outbound_messages where id = $1', [cur.id]);
    if (!q.rows[0]) return { ok: true, queued: true, message_id: null, id: cur.id };
    cur = q.rows[0];
  }
}

/**
 * Coloca a mensagem na fila do número.
 * key = identificação única da mensagem: o mesmo pedido entrando duas vezes gera uma linha só.
 * Resolve com { ok, message_id } quando já saiu, { ok, queued } quando ficou na fila
 * (sem confirmação ainda) ou { ok:false, error } quando a Meta recusou.
 */
async function enqueueMessage({ phone_number_id, access_token, payload, key, wait_ms = 25000 }) {
  if (!pool) return { ok: false, error: 'A fila não está conectada ao banco.' };
  const dedupe = String(key || crypto.randomUUID());
  const to = String(payload?.to || '');
  const cols = 'id, status, whatsapp_message_id, error_reason';

  let row;
  try {
    const ins = await pool.query(
      `insert into outbound_messages (dedupe_key, phone_number_id, contact_phone, access_token, payload)
       values ($1, $2, $3, $4, $5)
       on conflict (dedupe_key) do nothing
       returning ${cols}`,
      [dedupe, phone_number_id, to, access_token, payload],
    );
    row = ins.rows[0];
    if (!row) {
      // Pedido repetido: devolve a situação da linha que já existe (nunca sai duas vezes).
      const ex = await pool.query(`select ${cols} from outbound_messages where dedupe_key = $1`, [dedupe]);
      row = ex.rows[0];
      if (!row) return { ok: false, error: 'Envio repetido ignorado.' };
    }
  } catch (e) {
    return { ok: false, error: `Não foi possível guardar o envio na fila: ${e.message}` };
  }

  tick(); // acorda o ciclo na hora, sem esperar o intervalo
  return waitFor(row, wait_ms);
}

/** Situação da fila por número (só aparece no /health com a chave secreta). */
async function stats() {
  if (!pool) return [];
  const { rows } = await pool.query(`
    select phone_number_id,
           count(*) filter (where status in ('waiting', 'sending'))::int as pending,
           count(*) filter (where status = 'sent')::int as sent,
           count(*) filter (where status = 'failed')::int as failed,
           max(sent_at) as last_sent_at
      from outbound_messages
     group by phone_number_id
     order by pending desc`);
  return rows.map((r) => ({
    phone_number_id: r.phone_number_id,
    pending: r.pending,
    sent: r.sent,
    failed: r.failed,
    last_sent_at: r.last_sent_at,
    number_gap_ms: NUMBER_GAP_MS,
    contact_gap_ms: CONTACT_GAP_MS,
  }));
}

module.exports = {
  setQueuePool,
  enqueueMessage,
  stats,
  RATE_LIMIT_REASON,
  RATE_LIMIT_WAITS,
  NUMBER_GAP_MS,
  CONTACT_GAP_MS,
};