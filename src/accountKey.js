// Chave de uma conta de API escolhida no bloco (ApiAccount do Base44).
// Cache curto para não somar uma chamada HTTP a cada mensagem.
const APP_URL = process.env.APP_URL || 'https://gocrm.base44.app';
const WORKER_SECRET = process.env.WORKER_SECRET;
const TTL_MS = 60 * 1000;
const cache = new Map(); // accountId -> { key, at }

async function accountKey(id, companyId) {
  if (!id || !WORKER_SECRET || !companyId) return null;
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.key;
  try {
    const res = await fetch(`${APP_URL}/functions/apiAccounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${WORKER_SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'runtimeKey', id, company_id: companyId, worker_secret: WORKER_SECRET }),
    });
    const data = await res.json().catch(() => ({}));
    const key = data?.ok && data.key ? data.key : null;
    cache.set(id, { key, at: Date.now() });
    return key;
  } catch (e) {
    console.warn('[accountKey] falha ao buscar a conta:', e.message);
    return null;
  }
}

module.exports = { accountKey };