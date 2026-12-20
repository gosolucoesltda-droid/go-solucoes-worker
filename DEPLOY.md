# Railway Worker Contínuo — Guia de Deploy

## Visão Geral

O worker contínuo substitui o polling de 5 minutos por processamento em tempo real via `LISTEN/NOTIFY` do Postgres. Ele acorda imediatamente quando um job é inserido ou atualizado na tabela `scheduled_jobs`.

## Arquitetura

```
┌─────────────────────────────────────────────┐
│  Supabase Postgres                          │
│  ├─ scheduled_jobs (tabela)                 │
│  ├─ Trigger: pg_notify('scheduled_jobs_notify')  │
│  └─ worker_heartbeats (tabela)              │
└──────────────┬──────────────────────────────┘
               │ NOTIFY
               ▼
┌─────────────────────────────────────────────┐
│  Railway Worker Contínuo (server.js)        │
│  ├─ LISTEN scheduled_jobs_notify            │
│  ├─ Timer para próximo job futuro           │
│  ├─ Reconciliação a cada 30s (safety net)   │
│  ├─ Heartbeat a cada 30s                    │
│  ├─ Lease recovery (jobs running expirados)  │
│  └─ Processa via Base44 workerTrigger       │
└──────────────┬──────────────────────────────┘
               │ HTTP
               ▼
┌─────────────────────────────────────────────┐
│  Base44 Functions                           │
│  ├─ workerTrigger → flowEngine.startFlow    │
│  └─ flowEngine (appointment_reminder)       │
└─────────────────────────────────────────────┘
```

## Passo 1: Executar Migration SQL

No **Supabase SQL Editor**, execute o conteúdo de:

```
supabase/migrations/001_scheduled_jobs_notify.sql
```

Isso cria:
- Trigger `scheduled_jobs_notify_trigger` que envia `pg_notify` em INSERT/UPDATE
- Tabela `worker_heartbeats` para o fallback saber se o worker está ativo
- Índice `idx_scheduled_jobs_due` para busca otimizada de jobs vencidos

## Passo 2: Deploy no Railway

### Opção A: Novo serviço Railway

1. Crie um novo serviço no Railway (Empty → Deploy from repo)
2. Configure o **Root Directory** para `railway-worker/`
3. Configure as variáveis de ambiente:
   - `WORKER_SECRET` — mesmo valor do app Base44
   - `APP_URL` — `https://gocrm.base44.app` (ou seu domínio customizado)
   - `SUPABASE_DB_URL` — connection string do Postgres (mesma do app)
   - `WORKER_ID` — `default` (ou um ID único se múltiplos workers)
4. Railway detecta `package.json` e instala `pg` automaticamente
5. O serviço inicia com `npm start` (definido no package.json)

### Opção B: Substituir serviço existente

Se já tem um worker Railway:
1. Substitua o código do worker por `railway-worker/server.js`
2. Adicione `pg` às dependências (`npm install pg`)
3. Adicione `SUPABASE_DB_URL` às variáveis de ambiente
4. Reinicie o serviço

## Passo 3: Variáveis de Ambiente Necessárias

| Variável | Descrição |
|----------|-----------|
| `WORKER_SECRET` | Token de auth (igual ao Base44) |
| `APP_URL` | URL do app Base44 (`https://gocrm.base44.app`) |
| `SUPABASE_DB_URL` | Connection string Postgres do Supabase |
| `WORKER_ID` | ID do worker (default: `default`) |
| `PORT` | Porta HTTP (Railway define automaticamente) |

## Passo 4: Verificar

1. Acesse `https://<seu-worker>.railway.app/health` — deve retornar:
   ```json
   { "ok": true, "pg_connected": true, "is_processing": false }
   ```

2. No Supabase SQL Editor, verifique o heartbeat:
   ```sql
   SELECT * FROM worker_heartbeats;
   -- Deve mostrar last_heartbeat atualizado nos últimos 30s
   ```

3. O `processScheduledJobs` (Base44) agora pula processamento quando o worker está ativo (heartbeat < 2 min).

## Rollback

Para reverter para o processamento via Base44:
1. Pare o worker Railway (ou remova `SUPABASE_DB_URL`)
2. O heartbeat expira em 2 min
3. `processScheduledJobs` volta a processar automaticamente

## Endpoints HTTP

| Método | Path | Descrição |
|--------|------|-----------|
| GET | `/health` | Status do worker |
| POST | `/trigger` | Dispara flowEngine.startFlow (legacy) |
| POST | `/proxy-fetch` | Proxy IPv4 para chamadas de API |