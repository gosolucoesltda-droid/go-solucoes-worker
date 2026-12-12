// Testes do gerador de BR Code do Pix (base44/shared/pixBrCode.ts).
//   node railway-worker/pixBrCode.test.js
// O módulo é TypeScript puro (sem imports): o Node carrega direto pelo import dinâmico.
const falhas = [];
let passou = 0;

function eq(nome, obtido, esperado) {
  if (JSON.stringify(obtido) === JSON.stringify(esperado)) { passou++; return; }
  falhas.push({ teste: nome, esperado, obtido });
}

function ok(nome, condicao, detalhe) {
  if (condicao) { passou++; return; }
  falhas.push({ teste: nome, esperado: 'verdadeiro', obtido: detalhe });
}

const inner = (code) => pix.parsePixPayload(code);
const sub = (code, field) => pix.parsePixPayload(code)[field];
const subOf = (code, outer, innerId) => pix.parsePixPayload(pix.parsePixPayload(code)[outer])[innerId];

// Implementação alternativa (bit a bit) para cruzar com a tabela do módulo
function crcBitwise(text) {
  let crc = 0xffff;
  for (const byte of Buffer.from(String(text), 'utf8')) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function tamanhosOk(code) {
  let i = 0;
  while (i + 4 <= code.length) {
    const len = Number(code.slice(i + 2, i + 4));
    if (!Number.isFinite(len) || i + 4 + len > code.length) return false;
    i += 4 + len;
  }
  return i === code.length;
}

let pix;
(async () => {
  pix = await import('../base44/shared/pixBrCode.ts');

  // ── 1. CRC16/CCITT-FALSE — valor de conferência publicado ──
  eq('crc16("123456789")', pix.crc16('123456789'), '29B1');
  for (const texto of ['', 'A', 'BR.GOV.BCB.PIX', '000201010211', 'Pix para Fulano · R$ 0,01', 'áéíõú ção']) {
    eq(`crc16 cruzado "${texto}"`, pix.crc16(texto), crcBitwise(texto));
  }

  // ── 2. Campos TLV ──
  eq('tlv AID Pix', pix.tlv('00', 'BR.GOV.BCB.PIX'), '0014BR.GOV.BCB.PIX');
  eq('tlv valor', pix.tlv('54', '0.01'), '54040.01');

  // ── 3. Código de referência (chave aleatória, R$ 0,01, com descrição) ──
  const REF = pix.buildPixPayload({
    key: '123e4567-e12b-12d1-a456-426655440000',
    name: 'Fulano de Tal',
    city: 'Brasília',
    amount: 0.01,
    description: 'Pedido 123',
  });
  eq('código de referência completo', REF,
    '00020126720014BR.GOV.BCB.PIX0136123e4567-e12b-12d1-a456-4266554400000210Pedido 12352040000530398654040.015802BR5913FULANO DE TAL6008BRASILIA62070503***6304C243');
  ok('código usa apenas ASCII', /^[\x20-\x7E]+$/.test(REF), REF);
  ok('todos os TLV têm tamanho válido', tamanhosOk(REF), REF);
  eq('campo 00 (Payload Format)', sub(REF, '00'), '01');
  eq('campo 26.00 (AID Pix)', subOf(REF, '26', '00'), 'BR.GOV.BCB.PIX');
  eq('campo 26.01 (chave)', subOf(REF, '26', '01'), '123e4567-e12b-12d1-a456-426655440000');
  eq('campo 26.02 (descrição)', subOf(REF, '26', '02'), 'Pedido 123');
  eq('campo 52 (MCC)', sub(REF, '52'), '0000');
  eq('campo 53 (moeda BRL)', sub(REF, '53'), '986');
  eq('campo 54 (valor)', sub(REF, '54'), '0.01');
  eq('campo 58 (país)', sub(REF, '58'), 'BR');
  eq('campo 59 (recebedor)', sub(REF, '59'), 'FULANO DE TAL');
  eq('campo 60 (cidade)', sub(REF, '60'), 'BRASILIA');
  eq('campo 62.05 (txid)', subOf(REF, '62', '05'), '***');
  eq('CRC do código de referência', sub(REF, '63'), pix.crc16(REF.slice(0, -4)));

  // ── 4. Sem valor: o campo 54 não existe ──
  const SEM_VALOR = pix.buildPixPayload({ key: 'fulano@exemplo.com', name: 'Fulano', city: 'Goiânia', amount: null });
  ok('sem valor não escreve o campo 54', !('54' in pix.parsePixPayload(SEM_VALOR)), SEM_VALOR);
  eq('sem valor mantém o CRC válido', sub(SEM_VALOR, '63'), pix.crc16(SEM_VALOR.slice(0, -4)));
  ok('valor 0 também não embute valor',
    !('54' in pix.parsePixPayload(pix.buildPixPayload({ key: 'fulano@exemplo.com', name: 'Fulano', city: 'Goiânia', amount: 0 }))), 'valor 0');
  eq('chave de e-mail vai como está', subOf(SEM_VALOR, '26', '01'), 'fulano@exemplo.com');

  // ── 5. Limites e acentos ──
  eq('nome sem acento', pix.pixText('José da Conceição', 25, true), 'JOSE DA CONCEICAO');
  eq('nome corta em 25', pix.pixText('A'.repeat(40), pix.PIX_NAME_MAX, true).length, 25);
  eq('cidade corta em 15', pix.pixText('São José do Vale do Rio Preto', pix.PIX_CITY_MAX, true).length, 15);
  eq('descrição sem acento', pix.pixText('Ação #1 · promoção', pix.PIX_DESC_MAX), 'Acao 1 promocao');
  const LONGO = pix.buildPixPayload({ key: 'fulano@exemplo.com', name: 'A'.repeat(40), city: 'B'.repeat(30), amount: 5 });
  eq('recebedor limitado a 25 no código', sub(LONGO, '59').length, 25);
  eq('cidade limitada a 15 no código', sub(LONGO, '60').length, 15);

  // ── 6. Valor ──
  eq('valor "R$ 1.234,56"', pix.parseAmount('R$ 1.234,56'), 1234.56);
  eq('valor "49,9"', pix.parseAmount('49,9'), 49.9);
  eq('valor "0.01"', pix.parseAmount('0.01'), 0.01);
  eq('valor "1.234"', pix.parseAmount('1.234'), 1234);
  eq('valor vazio', pix.parseAmount(''), null);
  eq('valor texto', pix.parseAmount('abc'), null);
  eq('valor formatado', pix.brlText(0.01), 'R$ 0,01');
  eq('valor formatado (milhar)', pix.brlText(1234.5), 'R$ 1234,50');

  // ── 7. Validação das chaves ──
  eq('CPF válido', pix.validatePixKey('cpf', '529.982.247-25').normalized, '52998224725');
  eq('CPF inválido', pix.validatePixKey('cpf', '529.982.247-24').ok, false);
  eq('CPF repetido', pix.validatePixKey('cpf', '111.111.111-11').ok, false);
  eq('CNPJ válido', pix.validatePixKey('cnpj', '11.222.333/0001-81').normalized, '11222333000181');
  eq('CNPJ inválido', pix.validatePixKey('cnpj', '11.222.333/0001-80').ok, false);
  eq('e-mail válido', pix.validatePixKey('email', ' Fulano@Exemplo.com ').normalized, 'fulano@exemplo.com');
  eq('e-mail inválido', pix.validatePixKey('email', 'fulano@exemplo').ok, false);
  eq('telefone com DDI', pix.validatePixKey('phone', '+55 (62) 99999-9999').normalized, '+5562999999999');
  eq('telefone sem DDI', pix.validatePixKey('phone', '(62) 99999-9999').normalized, '+5562999999999');
  eq('telefone inválido', pix.validatePixKey('phone', '9999').ok, false);
  eq('chave aleatória', pix.validatePixKey('random', '123E4567-E12B-12D1-A456-426655440000').normalized, '123e4567-e12b-12d1-a456-426655440000');
  eq('chave aleatória inválida', pix.validatePixKey('random', '123e4567').ok, false);
  eq('chave vazia', pix.validatePixKey('email', '').ok, false);
  eq('chave mascarada', pix.maskPixKey('fulano@exemplo.com'), 'ful•••.com');

  // ── Copia e cola pronto (vindo de variável) ──
  const valido = pix.buildPixPayload({ key: 'fulano@exemplo.com', name: 'Fulano', city: 'Goiania', amount: 0.01, description: 'Teste' });
  eq('código válido é aceito', pix.checkExternalCode({ code: valido, generatedAt: '', validityHours: 24 }).ok, true);
  eq('valor lido do código', pix.brCodeInfo(valido).amount, 0.01);
  eq('recebedor lido do código', pix.brCodeInfo(valido).receiver, 'FULANO');
  eq('chave lida do código', pix.brCodeInfo(valido).key, 'fulano@exemplo.com');
  eq('código sem valor', pix.brCodeInfo(pix.buildPixPayload({ key: 'fulano@exemplo.com', name: 'Fulano', city: 'Goiania', amount: null })).amount, null);

  eq('variável vazia não é aceita', pix.checkExternalCode({ code: '   ', validityHours: 24 }).ok, false);
  eq('motivo da variável vazia', pix.checkExternalCode({ code: '', validityHours: 24 }).reason, 'a variável do código Pix está vazia');
  const crcErrado = valido.slice(0, -4) + '0000';
  eq('CRC alterado não é aceito', pix.checkExternalCode({ code: crcErrado, validityHours: 24 }).ok, false);
  eq('motivo do CRC alterado', pix.checkExternalCode({ code: crcErrado, validityHours: 24 }).reason, 'o CRC16 do código não confere');
  eq('sem br.gov.bcb.pix', pix.checkExternalCode({ code: '000201qualquercoisa' }).reason, 'o código não tem o campo br.gov.bcb.pix');
  eq('sem o prefixo 000201', pix.checkExternalCode({ code: '010201qualquercoisa' }).reason, 'o código não começa com 000201');

  const agora = Date.parse('2026-11-12T12:00:00');
  eq('gerado há 2h com validade de 24h', pix.checkExternalCode({ code: valido, generatedAt: '2026-11-12T10:00:00', validityHours: 24, now: agora }).ok, true);
  eq('gerado há 30h com validade de 24h', pix.checkExternalCode({ code: valido, generatedAt: '2026-11-11T06:00:00', validityHours: 24, now: agora }).ok, false);
  eq('data dd/mm/aaaa conta como gerada', pix.brCodeExpired('10/11/2026 08:00', 24, agora), true);
  eq('sem data de geração não vence', pix.brCodeExpired('', 1, agora), false);
  eq('código mascarado no log', pix.maskBrCode(valido), `${valido.slice(0, 6)}…${valido.slice(-4)} (${valido.length} caracteres)`);

  // ── Relatório ──
  if (falhas.length) {
    console.error(`\n✗ ${falhas.length} falha(s) de ${passou + falhas.length} testes\n`);
    for (const f of falhas) console.error(`  • ${f.teste}\n    esperado: ${JSON.stringify(f.esperado)}\n    obtido:   ${JSON.stringify(f.obtido)}`);
    process.exit(1);
  }
  console.log(`✓ ${passou} testes do BR Code passaram`);
})();