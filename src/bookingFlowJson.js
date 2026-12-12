// Flow JSON 7.3 do Agendamento GOcrm (Data API 4.0 — endpoint).
// O JSON é montado a partir da configuração do PRÓPRIO bloco: os campos da tela
// de confirmação (nome, e-mail, observação…) vêm da lista `fields` do bloco.
// Telas de tipo/duração/data/horário continuam iguais — os dados mudam no runtime
// pelo endpoint (/flows/booking), que lê o bloco congelado no snapshot do link.
const crypto = require('crypto');

const FLOW_VERSION = '7.3';
const DATA_API_VERSION = '4.0';
const LABEL_MAX = 20;
const MAX_FIELDS = 8;

const dayItem = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    description: { type: 'string' },
  },
  required: ['id', 'title'],
};

const timeItem = {
  type: 'object',
  properties: { id: { type: 'string' }, title: { type: 'string' } },
  required: ['id', 'title'],
};

const tipoItem = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    description: { type: 'string' },
  },
  required: ['id', 'title'],
};

const errorFields = {
  has_error: { type: 'boolean', __example__: false },
  error: { type: 'string', __example__: 'Escolha uma data para continuar.' },
};

// Tipo e duração viajam entre as telas (o endpoint não guarda estado)
const carryFields = {
  tipo: { type: 'string', __example__: 'tipo_1' },
  duracao: { type: 'string', __example__: '60' },
  tipo_label: { type: 'string', __example__: 'Corte' },
};

// ── Campos da tela de confirmação ──
const FIELD_KINDS = new Set(['text', 'email', 'phone', 'number', 'textarea']);

const fieldName = (raw, i) => {
  let name = String(raw || '').trim().toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || `campo_${i + 1}`;
  if (/^[0-9]/.test(name)) name = `c_${name}`;
  return name.slice(0, 30);
};

/** Normaliza a lista de campos (nome válido, rótulo curto, tipo suportado). */
function normalizeFields(list) {
  const used = new Set();
  return (Array.isArray(list) ? list : []).slice(0, MAX_FIELDS).map((f, i) => {
    let name = fieldName(f?.name || f?.label, i);
    while (used.has(name)) name = fieldName(`${name}_${i + 1}`, i);
    used.add(name);
    return {
      name,
      label: String(f?.label || f?.name || `Campo ${i + 1}`).trim().slice(0, LABEL_MAX) || `Campo ${i + 1}`,
      kind: FIELD_KINDS.has(f?.kind) ? f.kind : 'text',
      required: !!f?.required,
    };
  });
}

/**
 * Campos do formulário do bloco.
 * Bloco novo: `fields`. Bloco antigo: nome + observação (note_enabled/note_label).
 */
function bookingFields(source) {
  const block = source || {};
  const list = Array.isArray(block.fields) ? block.fields
    : (Array.isArray(block.booking?.fields) ? block.booking.fields : []);
  if (list.length) return normalizeFields(list);
  const cfg = block.booking || block;
  const out = [{ name: 'nome', label: 'Seu nome', kind: 'text', required: true }];
  if (cfg?.note_enabled !== false) {
    out.push({ name: 'note', label: String(cfg?.note_label || 'Observação (opcional)'), kind: 'textarea', required: false });
  }
  return normalizeFields(out);
}

// ── TIPO: só aparece quando o bloco não define o tipo ──
const tipoScreen = {
  id: 'TIPO',
  title: 'Tipo',
  data: {
    ...errorFields,
    tipos: {
      type: 'array', items: tipoItem,
      __example__: [{ id: 'tipo_1', title: 'Corte', description: 'Corte feminino' }],
    },
  },
  layout: {
    type: 'SingleColumnLayout',
    children: [
      { type: 'TextHeading', text: 'Escolha o tipo de agendamento' },
      { type: 'TextBody', text: '${data.error}', visible: '${data.has_error}' },
      { type: 'RadioButtonsGroup', name: 'tipo', label: 'Tipos', 'data-source': '${data.tipos}' },
      {
        type: 'Footer', label: 'Continuar',
        'on-click-action': { name: 'data_exchange', payload: { tipo: '${form.tipo}' } },
      },
    ],
  },
};

// ── DURACAO: só aparece quando o tipo permite o cliente escolher ──
const duracaoScreen = {
  id: 'DURACAO',
  title: 'Duração',
  data: {
    ...errorFields,
    tipo: { type: 'string', __example__: 'tipo_1' },
    tipo_label: { type: 'string', __example__: 'Duração — Corte' },
    duracoes: { type: 'array', items: timeItem, __example__: [{ id: '60', title: '1h' }] },
  },
  layout: {
    type: 'SingleColumnLayout',
    children: [
      { type: 'TextHeading', text: '${data.tipo_label}' },
      { type: 'TextBody', text: '${data.error}', visible: '${data.has_error}' },
      { type: 'RadioButtonsGroup', name: 'duracao', label: 'Durações', 'data-source': '${data.duracoes}' },
      {
        type: 'Footer', label: 'Continuar',
        'on-click-action': {
          name: 'data_exchange',
          payload: { tipo: '${data.tipo}', duracao: '${form.duracao}' },
        },
      },
    ],
  },
};

function dataScreen(logoUrl) {
  const children = [];
  if (logoUrl && /^https:\/\//i.test(String(logoUrl))) {
    children.push({
      type: 'Image', src: String(logoUrl), width: 96, height: 96,
      'scale-type': 'contain', 'alt-text': 'Logo',
    });
  }
  children.push(
    { type: 'TextHeading', text: 'Escolha uma data' },
    { type: 'TextBody', text: '${data.error}', visible: '${data.has_error}' },
    {
      type: 'CalendarPicker', name: 'date_cal', label: 'Escolha o dia', visible: '${data.mode_calendar}',
      'min-date': '${data.min_date}', 'max-date': '${data.max_date}',
      'unavailable-dates': '${data.unavailable}',
    },
    { type: 'RadioButtonsGroup', name: 'date_list', label: 'Próximos dias', 'data-source': '${data.days}', visible: '${data.mode_list}' },
    {
      type: 'Footer', label: 'Continuar',
      'on-click-action': {
        name: 'data_exchange',
        payload: {
          date_cal: '${form.date_cal}', date_list: '${form.date_list}',
          tipo: '${data.tipo}', duracao: '${data.duracao}', tipo_label: '${data.tipo_label}',
        },
      },
    },
  );
  return {
    id: 'DATA',
    title: 'Agendamento',
    data: {
      ...errorFields,
      ...carryFields,
      mode_calendar: { type: 'boolean', __example__: true },
      mode_list: { type: 'boolean', __example__: false },
      min_date: { type: 'string', __example__: '2026-11-12' },
      max_date: { type: 'string', __example__: '2027-01-10' },
      unavailable: { type: 'array', items: { type: 'string' }, __example__: ['2026-11-15'] },
      days: {
        type: 'array', items: dayItem,
        __example__: [{ id: '2026-11-13', title: 'Qui, 13/11', description: '6 horários livres' }],
      },
    },
    layout: { type: 'SingleColumnLayout', children },
  };
}

const horarioScreen = {
  id: 'HORARIO',
  title: 'Horário',
  // Ao voltar para esta tela, o endpoint recalcula os horários livres
  refresh_on_back: true,
  data: {
    ...errorFields,
    ...carryFields,
    date: { type: 'string', __example__: '2026-11-12' },
    date_label: { type: 'string', __example__: '12 de novembro — escolha um horário' },
    times: { type: 'array', items: timeItem, __example__: [{ id: '09:00', title: '09:00' }] },
  },
  layout: {
    type: 'SingleColumnLayout',
    children: [
      { type: 'TextHeading', text: '${data.date_label}' },
      { type: 'TextBody', text: '${data.error}', visible: '${data.has_error}' },
      { type: 'RadioButtonsGroup', name: 'time', label: 'Horários', 'data-source': '${data.times}' },
      {
        type: 'Footer', label: 'Continuar',
        'on-click-action': {
          name: 'data_exchange',
          payload: {
            date: '${data.date}', time: '${form.time}',
            tipo: '${data.tipo}', duracao: '${data.duracao}', tipo_label: '${data.tipo_label}',
          },
        },
      },
    ],
  },
};

/** Tela de confirmação com os campos configurados no bloco. */
function dadosScreen(fields) {
  const initData = {};
  for (const f of fields) initData[`init_${f.name}`] = { type: 'string', __example__: '' };

  const inputs = fields.map((f) => (f.kind === 'textarea'
    ? { type: 'TextArea', name: f.name, label: f.label, required: f.required, 'init-value': `\${data.init_${f.name}}` }
    : {
      type: 'TextInput', name: f.name, label: f.label, 'input-type': f.kind,
      required: f.required, 'init-value': `\${data.init_${f.name}}`,
    }));

  const payload = { date: '${data.date}', time: '${data.time}' };
  for (const f of fields) payload[f.name] = `\${form.${f.name}}`;
  payload.tipo = '${data.tipo}';
  payload.duracao = '${data.duracao}';
  payload.tipo_label = '${data.tipo_label}';

  return {
    id: 'DADOS',
    title: 'Confirmação',
    data: {
      ...errorFields,
      ...carryFields,
      date: { type: 'string', __example__: '2026-11-12' },
      time: { type: 'string', __example__: '09:00' },
      resumo_tipo: { type: 'string', __example__: 'Corte · 1h' },
      has_resumo: { type: 'boolean', __example__: true },
      summary: { type: 'string', __example__: '12 de novembro, às 09:00' },
      who: { type: 'string', __example__: 'Agendando como Ana' },
      ...initData,
    },
    layout: {
      type: 'SingleColumnLayout',
      children: [
        { type: 'TextSubheading', text: '${data.summary}' },
        { type: 'TextCaption', text: '${data.resumo_tipo}', visible: '${data.has_resumo}' },
        { type: 'TextCaption', text: '${data.who}' },
        { type: 'TextBody', text: '${data.error}', visible: '${data.has_error}' },
        ...inputs,
        {
          type: 'Footer', label: 'Confirmar agendamento',
          'on-click-action': { name: 'data_exchange', payload },
        },
      ],
    },
  };
}

const successScreen = {
  id: 'SUCCESS',
  title: 'Agendamento',
  terminal: true,
  success: true,
  data: { confirmacao: { type: 'string', __example__: 'Tudo certo! Seu horário está reservado.' } },
  layout: {
    type: 'SingleColumnLayout',
    children: [
      { type: 'TextHeading', text: 'Agendamento confirmado' },
      { type: 'TextBody', text: '${data.confirmacao}' },
      { type: 'Footer', label: 'Concluir', 'on-click-action': { name: 'complete', payload: {} } },
    ],
  },
};

/**
 * Flow JSON do agendamento, montado a partir do bloco (campos) e do logo.
 * As telas de escolha só entram quando o contato tem o que escolher:
 * - showTipo: bloco sem tipo definido e calendário com mais de um tipo.
 * - showDuracao: duração não fixa no bloco e tipo com mais de uma opção.
 */
function bookingFlowJson({ logoUrl, fields, showTipo = true, showDuracao = true } = {}) {
  const list = normalizeFields(fields && fields.length ? fields : [{ name: 'nome', label: 'Seu nome', kind: 'text', required: true }]);

  const screens = [];
  if (showTipo) screens.push(tipoScreen);
  if (showDuracao) screens.push(duracaoScreen);
  screens.push(dataScreen(logoUrl), horarioScreen, dadosScreen(list), successScreen);

  // Só as telas existentes entram no modelo de navegação
  const routing_model = {};
  if (showTipo) routing_model.TIPO = [showDuracao ? 'DURACAO' : 'DATA'];
  if (showDuracao) routing_model.DURACAO = ['DATA'];
  routing_model.DATA = ['HORARIO'];
  routing_model.HORARIO = ['DADOS'];
  routing_model.DADOS = ['SUCCESS'];

  return { version: FLOW_VERSION, data_api_version: DATA_API_VERSION, routing_model, screens };
}

/** SHA-256 do JSON gerado — detecta se o bloco mudou desde a última publicação. */
function hashFlowJson(flowJson) {
  return crypto.createHash('sha256').update(JSON.stringify(flowJson)).digest('hex');
}

module.exports = {
  bookingFlowJson, bookingFields, normalizeFields, hashFlowJson, FLOW_VERSION, DATA_API_VERSION,
};