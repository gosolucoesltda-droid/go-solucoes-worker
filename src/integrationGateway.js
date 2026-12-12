// ═══════════════════════════════════════════════════════════
// Gateway das integrações de pagamento no Railway (api.gocrm.pro).
// O provedor (Mercado Pago, Stripe) chama o Railway; ele registra a requisição
// e repassa ao Base44 sem alterar o corpo — as assinaturas continuam válidas.
//   GET/POST /functions/mpOAuthCallback
//   POST     /functions/mpCustomerWebhook
//   POST     /functions/stripeCustomerWebhook
// ═══════════════════════════════════════════════════════════
const APP_URL = (process.env.APP_URL || 'https://gocrm.base44.app').replace(/\/+$/, '');
const ROUTES = new Set(['mpOAuthCallback', 'mpCustomerWebhook', 'stripeCustomerWebhook']);
const FORWARD_HEADERS = ['content-type', 'x-signature', 'x-request-id', 'stripe-signature', 'user-agent'];

const routeName = (url) => url.pathname.split('/').pop();

function isIntegrationRoute(url) {
  return ROUTES.has(routeName(url));
}

async function handleIntegration(req, res, url) {
  const name = routeName(url);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks);

  const headers = {};
  for (const h of FORWARD_HEADERS) if (req.headers[h]) headers[h] = req.headers[h];
  // O Base44 recusa (401) qualquer "Stripe-Signature" que não seja da conta Stripe do próprio app.
  // A assinatura da conta do cliente segue em outro cabeçalho e é validada pela função.
  if (headers['stripe-signature']) {
    headers['x-stripe-signature'] = headers['stripe-signature'];
    delete headers['stripe-signature'];
  }

  try {
    const upstream = await fetch(`${APP_URL}/functions/${name}${url.search}`, {
      method: req.method,
      headers,
      body: raw.length ? raw : undefined,
      signal: AbortSignal.timeout(25000),
    });
    const body = Buffer.from(await upstream.arrayBuffer());
    console.log(`[GATEWAY] ${req.method} ${name} → ${upstream.status}`);
    res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') || 'application/json' });
    res.end(body);
  } catch (e) {
    console.error(`[GATEWAY] ${name} falhou:`, e.message);
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Gateway error' }));
  }
}

module.exports = { isIntegrationRoute, handleIntegration };