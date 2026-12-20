# Roteiro de teste — fila de envio (outbound_messages)

A fila de envio agora fica no Supabase, na tabela `outbound_messages` (sem Redis).
Antes de testar, rode a migração `supabase/migrations/044_outbound_messages.sql` no banco.

Situações possíveis de cada linha: `waiting` (esperando), `sending` (enviando),
`sent` (enviado), `failed` (falhou).

## 1. A fila está andando?
```sql
select status, count(*) from outbound_messages group by 1;
```
`waiting` deve ir baixando e `sent` subindo enquanto há envios.

## 2. Envio simples (chat)
Mande uma mensagem pelo chat do app e confira:
```sql
select status, contact_phone, whatsapp_message_id, error_reason
from outbound_messages order by created_at desc limit 1;
```
Deve ficar `sent` com o `whatsapp_message_id` preenchido.

## 3. Reiniciar o worker no meio de uma campanha (o teste principal)
1. Dispare uma campanha de teste com 30 contatos.
2. Assim que a fila tiver por volta de 15 mensagens esperando
   (`select count(*) from outbound_messages where status = 'waiting';`),
   **reinicie o worker** (Railway → Restart, ou `railway restart`).
3. Confira que nada se perdeu nem saiu repetido:
```sql
-- nada preso em "enviando" por muito tempo
select count(*) from outbound_messages where status = 'sending';
-- nenhum contato com duas linhas na mesma campanha
select contact_phone, count(*) from outbound_messages
 where dedupe_key like 'campaign:%'
 group by 1 having count(*) > 1;
-- total do lote = 30
select count(*) from outbound_messages where dedupe_key like 'campaign:%';
```
4. No WhatsApp, todos os 30 recebem **uma única** mensagem, na ordem certa por contato.
   A linha que estava `sending` na hora do restart volta para `waiting` e sai — sem duplicar.

## 4. Pedido repetido não sai duas vezes
Repita o mesmo `POST /message/send` com o mesmo `key` no corpo: só existe uma linha e ela
devolve o mesmo `whatsapp_message_id` da primeira vez.

## 5. Envio travado volta para a fila
```sql
update outbound_messages
   set status = 'sending', claimed_at = now() - interval '5 minutes'
 where id = '<id de uma linha de teste>';
```
Em até 20 segundos a linha volta para `waiting` e é enviada. Se já tinha `whatsapp_message_id`,
ela é fechada como `sent` e **não** é reenviada.

## 6. Limpeza automática
Uma vez por hora o worker apaga as linhas `sent` com mais de 3 dias
(`OUTBOUND_KEEP_SENT_DAYS`). As linhas `failed` ficam para diagnóstico.

## 7. Página de saúde
- `GET /health` (sem chave): mostra apenas `ok`, `worker_id`, `uptime` e o horário.
- `GET /health` com `Authorization: Bearer <WORKER_SECRET>`: mostra também banco, filas por
  número (`pending`, `sent`, `failed`) e os dois ritmos (`number_gap_ms`, `contact_gap_ms`).
