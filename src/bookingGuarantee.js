// Agendamento no motor Railway (Flow de agendamento).
// Sem garantia de tempo: a saída "Agendou" acontece quando a resposta (nfm_reply) volta.
// Regras (idênticas às do Base44 em formBookingGuarantee.ts):
// - prazo vencido com agendamento criado → saída "Agendou" (next_node_id), nunca "Não respondeu";
// - prazo vencido sem agendamento → saída "Não respondeu" (next_node_timeout_id);
// - o nfm_reply atrasado não retoma de novo (_form_resume por token).
const isBookingWait = (ctx) => (ctx?._wait_config || {}).type === 'form_booking';
const at = (iso) => (iso ? new Date(iso).getTime() : 0);

/**
 * Decide se a espera deve ser retomada e por qual saída.
 * booked=true  → "Agendou" (next_node_id) quando o prazo vence;
 * booked=false → "Não respondeu" (next_node_timeout_id) quando o prazo vence.
 * Devolve { resume, by, next }.
 */
function resumePlan({ ctx, node, booked, now }) {
  const wc = (ctx || {})._wait_config || {};
  const d = node?.data || node?.config || {};
  const successId = wc.next_node_id || node?.next_node_id || d.next_node_id || null;
  const timeoutId = wc.next_node_timeout_id || node?.next_node_timeout_id || d.next_node_timeout_id || null;
  const timeoutDue = !!ctx?._wait_timeout_at && at(ctx._wait_timeout_at) <= now;

  if (!timeoutDue) return { resume: false, by: null, next: null };
  if (booked) return { resume: true, by: 'agendou', next: successId };
  return { resume: true, by: 'prazo', next: timeoutId || node?.next_node_id || d.next_node_id || null };
}

/** O agendamento já foi criado para este link? */
async function bookingSubmitted(pool, linkToken) {
  if (!linkToken) return false;
  try {
    const { rows } = await pool.query(`select status from form_links where token = $1 limit 1`, [linkToken]);
    return rows[0]?.status === 'submitted';
  } catch (e) {
    console.warn('[AGENDAMENTO] consulta do link falhou:', e.message);
    return false;
  }
}

module.exports = { isBookingWait, resumePlan, bookingSubmitted };