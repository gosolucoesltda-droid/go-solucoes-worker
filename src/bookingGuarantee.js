// Garantia do agendamento no motor Railway.
// O endpoint cria o agendamento na confirmação; o nfm_reply pode se perder no caminho.
// Regras (idênticas às do Base44 em formBookingGuarantee.ts):
// - agendamento criado → saída "Agendou" (next_node_id), nunca "Não respondeu";
// - sem resposta em 3 minutos → a garantia retoma com as variáveis já gravadas;
// - o nfm_reply atrasado não retoma de novo (_form_resume por token).
const GUARANTEE_MS = 3 * 60 * 1000;

const isBookingWait = (ctx) => (ctx?._wait_config || {}).type === 'form_booking';
const at = (iso) => (iso ? new Date(iso).getTime() : 0);

/**
 * Decide se a espera deve ser retomada e por qual saída.
 * booked=true  → "Agendou" (garantia), a partir da garantia de 3 min ou do prazo;
 * booked=false → só no prazo normal ("Não respondeu").
 * Devolve { resume, by, next }.
 */
function resumePlan({ ctx, node, booked, now, deadlineGraceMs = 0, guaranteeAt = null }) {
  const wc = (ctx || {})._wait_config || {};
  const d = node?.data || node?.config || {};
  const successId = wc.next_node_id || node?.next_node_id || d.next_node_id || null;
  const timeoutId = wc.next_node_timeout_id || node?.next_node_timeout_id || d.next_node_timeout_id || null;
  const timeoutDue = !!ctx?._wait_timeout_at && at(ctx._wait_timeout_at) <= now - deadlineGraceMs;
  // Garantia: _wait_guarantee_at ou, quando o stash falhou, form_links.submitted_at + 3 min
  const gAt = ctx?._wait_guarantee_at || guaranteeAt || null;
  const guaranteeDue = !!gAt && at(gAt) <= now;

  if (isBookingWait(ctx) && booked && (guaranteeDue || timeoutDue)) {
    return { resume: true, by: 'garantia', next: successId };
  }
  if (!timeoutDue) return { resume: false, by: null, next: null };
  return { resume: true, by: 'prazo', next: timeoutId || node?.next_node_id || d.next_node_id || null };
}

/** Link do formulário: já enviado? e quando? (base da garantia quando _wait_guarantee_at falta) */
async function linkBooking(pool, token) {
  if (!token || !pool) return { submitted: false, submitted_at: null };
  try {
    const { rows: [row] } = await pool.query('select status, submitted_at from form_links where token = $1 limit 1', [token]);
    return { submitted: row?.status === 'submitted', submitted_at: row?.submitted_at || null };
  } catch (e) {
    console.warn('[GARANTIA] consulta do link falhou:', e.message);
    return { submitted: false, submitted_at: null };
  }
}

/** O agendamento já foi criado para este link? */
async function bookingSubmitted(pool, linkToken) {
  if (!linkToken) return false;
  try {
    const { rows } = await pool.query(`select status from form_links where token = $1 limit 1`, [linkToken]);
    return rows[0]?.status === 'submitted';
  } catch (e) {
    console.warn('[GARANTIA] consulta do link falhou:', e.message);
    return false;
  }
}

module.exports = { GUARANTEE_MS, isBookingWait, resumePlan, bookingSubmitted, linkBooking };