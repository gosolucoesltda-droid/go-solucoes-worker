// Indicador "digitando…" (três pontinhos) no WhatsApp do cliente.
// Usado pelo bloco "Digitando" do fluxo e enquanto a IA processa a mensagem.
// A Meta mostra o indicador em resposta à última mensagem recebida do contato.
let pool = null;
function setTypingPool(p) { pool = p; }

async function showTyping(creds, contactId) {
  if (!pool || !contactId || !creds?.phone_number_id || !creds?.access_token) return;
  try {
    const { rows } = await pool.query(
      `select whatsapp_message_id from crm_messages
        where contact_id = $1 and direction = 'inbound'
          and whatsapp_message_id is not null and whatsapp_message_id not like 'form_%'
        order by sent_at desc limit 1`,
      [contactId]);
    const messageId = rows[0]?.whatsapp_message_id;
    if (!messageId) return;
    const res = await fetch(`https://graph.facebook.com/v22.0/${creds.phone_number_id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${creds.access_token}` },
      body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: messageId, typing_indicator: { type: 'text' } }),
    });
    const data = await res.json();
    if (data?.error) console.warn('[TYPING] Meta:', data.error.message);
  } catch (e) {
    console.warn('[TYPING] aviso:', e.message);
  }
}

// Mostra os três pontinhos agora e renova enquanto algo demora (ex.: gerar áudio).
// A Meta encerra o indicador sozinha em ~25s, por isso a renovação. Devolve a
// função que para a renovação — o indicador some ao enviar a mensagem.
async function startTyping(creds, contactId, everyMs = 15000) {
  await showTyping(creds, contactId);
  const timer = setInterval(() => { showTyping(creds, contactId); }, everyMs);
  if (timer.unref) timer.unref();
  return () => clearInterval(timer);
}

module.exports = { setTypingPool, showTyping, startTyping };