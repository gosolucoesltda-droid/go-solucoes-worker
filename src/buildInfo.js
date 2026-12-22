// Identificação do build do worker.
// GET /version devolve estes dados; o painel do bloco "Formulário em etapas" compara
// com EXPECTED_WORKER_BUILD (src/components/flow/workerVersion.js) e avisa quando
// o deploy do Railway está atrasado em relação ao app.
// Ao publicar uma mudança no worker, atualize BUILD aqui E no app.
const BUILD = '2026-12-22-ia-sem-json-cru-1';
const BUILT_AT = '2026-12-22';
const FEATURES = [
  'flows', 'booking_setup', 'booking_endpoint', 'booking_metrics', 'booking_guarantee',
  'field_date_ref', 'product_node', 'chat_payload', 'endpoint_guard', 'publish_trace',
  'versioned_publish', 'inline_calendar', 'flow_token_in_reply', 'booking_period',
  'outbound_queue_db', 'health_public_min', 'image_gallery_defer', 'form_outputs_routing',
];
// Ações aceitas pelo POST /whatsapp-flow (mais as rotas auxiliares).
// Usado pelo app para saber se o worker no ar já entende o que o editor envia.
const ACTIONS = [
  'list', 'create', 'validate', 'publish', 'drafts', 'deprecate', 'delete',
  'bookingStatus', 'bookingEnsure', 'bookingPublish', 'bookingKey', 'encryptionRotateAll',
  'logError', 'pilotIds',
];

// Variáveis obrigatórias para os Flows (publicação, endpoint de agendamento e criptografia).
// No /version sai apenas o NOME das que faltam — nunca o valor.
const REQUIRED_ENV = [
  'WORKER_SECRET',            // autentica app↔worker e deriva a chave que abre o token do WhatsApp lacrado
  'SUPABASE_DB_URL',          // tabelas whatsapp_flow_forms / whatsapp_flow_endpoint
  'FLOW_BOOKING_PRIVATE_KEY', // par RSA do endpoint do Flow de agendamento
  'RAILWAY_ENGINE_PHONE_IDS', // números atendidos pelo motor (formulário dentro do WhatsApp)
];
const missingEnv = () => REQUIRED_ENV.filter((name) => !String(process.env[name] || '').trim());

const COMMIT = String(process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT || '').trim();
const BRANCH = String(process.env.RAILWAY_GIT_BRANCH || '').trim();
const STARTED_AT = new Date().toISOString();

function versionInfo() {
  return {
    ok: true,
    service: 'gocrm-worker',
    build: BUILD,
    built_at: BUILT_AT,
    features: FEATURES,
    actions: ACTIONS,
    commit: COMMIT ? COMMIT.slice(0, 7) : 'local',
    branch: BRANCH || null,
    started_at: STARTED_AT,
    node: process.version,
    env_missing: missingEnv(),
  };
}

module.exports = { BUILD, FEATURES, ACTIONS, REQUIRED_ENV, missingEnv, versionInfo };