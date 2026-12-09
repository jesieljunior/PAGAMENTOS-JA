# Guia de Homologação Financeira, Auditoria e Segurança (ACH-01 a ACH-11 + Pós-Auditoria)

Este documento consolida o procedimento obrigatório de homologação em ambiente real de staging (Supabase PostgreSQL + Asaas Sandbox), o inventário de permissões de banco de dados (RPCs, RLS e privilégios SQL), os roteiros de teste de concorrência/manipulação direta, os critérios de reconciliação/liberação de reservas, a recuperação auditável de inconsistências históricas e o plano de rollback seguro.

> **Regra de ouro:** nunca aplique migrations diretamente em produção sem cumprir integralmente os passos de homologação abaixo. Nunca apague linhas de `movimentos_saldo`, `pagamentos`, `cobrancas`, `fundings`, `faturas_plataforma` ou `reservas_saldo`.

---

## 1. Migrations Versionadas e Ordem de Aplicação

| Ordem | Arquivo | Escopo |
| --- | --- | --- |
| 1 | `supabase/migrations/20261105130000_webhook_events_and_atomic_billing.sql` | Base de `webhook_eventos`, `liquidar_fatura_plataforma_asaas` e `efetivar_pagamento_pix_db` |
| 2 | `supabase/migrations/20261209120000_financial_hardening_ach01_ach11.sql` | Enum `reconciliacao_pendente`, leases de webhook, triggers de máquina de estados, RPCs iniciais ACH-01..ACH-11 |
| 3 | `supabase/migrations/20261209150000_financial_rbac_reservations_and_reconciliation.sql` | Diagnóstico não destrutivo de duplicidades, `reservas_saldo`, serialização por agência, restrição `service_role` em RPCs de liquidação/reversão/reconciliação, revogação de DML direto em tabelas financeiras e consolidação unificada |

### Aplicação em homologação (NUNCA em produção sem homologação aprovada)

```bash
supabase db push --dry-run
supabase db push
```

### Verificações pós-aplicação obrigatórias

```sql
-- 1. Confirmar se a migration registrou alguma inconsistência histórica (Etapa 6)
SELECT tipo_inconsistencia, recurso_tipo, recurso_id, quantidade_registros, resolvido, detectado_em
FROM public.auditoria_inconsistencias_financeiras
WHERE resolvido = FALSE
ORDER BY detectado_em DESC;

-- 2. Confirmar existência dos índices únicos parciais críticos
SELECT indexname, tablename, indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND indexname IN (
    'idx_movimentos_cobranca_credito',
    'idx_movimentos_saldo_pagamento_debito_unique',
    'idx_movimentos_saldo_pagamento_estorno_unique',
    'idx_reservas_saldo_pagamento_ativa_consolidada'
  );

-- 3. Confirmar triggers ativos nas máquinas de estado e reservas
SELECT tgname, tgrelid::regclass AS tabela
FROM pg_trigger
WHERE NOT tgisinternal
  AND tgname IN (
    'tg_guard_pagamentos_state_machine',
    'tg_guard_cobrancas_state_machine',
    'tg_guard_faturas_plataforma_state_machine',
    'tg_guard_reservas_saldo_integridade'
  );
```

---

## 2. Matriz de Rastreabilidade Completa (ACH-01 a ACH-11 + Pós-Auditoria)

| ID / Etapa | Risco Mitigado | Arquivos de Código | Funções / RPCs | Migration | Cobertura de Testes |
| --- | --- | --- | --- | --- | --- |
| **ACH-01** | Liquidação não transacional / duplicada de fatura SaaS ou Pix | `src/lib/webhook-asaas.server.ts`, `src/lib/cobranca.functions.ts`, `src/lib/pagamentos.server.ts` | `liquidar_fatura_plataforma_asaas`, `efetivar_pagamento_pix_db` | `20261105130000`, `20261209120000`, `20261209150000` | `webhook-asaas.server.test.ts`, `financial-postgres.integration.test.ts` |
| **ACH-02** | Crédito duplicado de funding por corrida de webhook/sync | `src/lib/webhook-asaas.server.ts`, `src/lib/financeiro.functions.ts` | `liquidar_cobranca_funding_asaas` + `idx_movimentos_cobranca_credito` | `20261209120000`, `20261209150000` | `financial-postgres.integration.test.ts` (Cenário 9), `webhook-asaas.server.test.ts` |
| **ACH-03** | Confiança em payload/valor do webhook ou do cliente | `src/lib/webhook-asaas.server.ts`, `src/lib/financeiro.functions.ts`, `src/lib/cobranca.functions.ts` | `obterCobrancaAsaas`, `obterTransferenciaAsaas`, validação exata em centavos | `20261209120000`, `20261209150000` | `webhook-asaas.server.test.ts`, `financial-postgres.integration.test.ts` (Cenário 19) |
| **ACH-04** | Fallback parcial sem transação em falha de RPC | `src/lib/webhook-asaas.server.ts`, `src/lib/cobranca.functions.ts` | Remoção integral de fallback manual em faturas SaaS e cobranças | `20261209120000` | `webhook-asaas.server.test.ts` |
| **ACH-05** | Regressão de estado terminal por evento fora de ordem | `src/lib/webhook-asaas.server.ts`, `src/lib/pagamentos.server.ts` | `tg_validar_transicao_pagamento`, `tg_validar_transicao_cobranca`, `tg_validar_transicao_fatura_plataforma` | `20261209120000`, `20261209150000` | `financial-postgres.integration.test.ts` (Cenário 18), `pagamentos.server.test.ts`, `webhook-asaas.server.test.ts` |
| **ACH-06** | Bypass de assinatura de webhook ou reutilização de `ASAAS_API_KEY` | `src/lib/webhook-asaas.server.ts` | `validarTokenWebhookAsaas` (timing-safe, bloqueia igualdade com `ASAAS_API_KEY`) | — | `webhook-asaas.server.test.ts` |
| **ACH-07** | Corrida de idempotência / perda de lease de webhook | `src/lib/webhook-asaas.server.ts`, `src/lib/webhook-idempotencia.ts` | `adquirir_lease_webhook`, `concluir_lease_webhook` (`service_role`) | `20261209120000`, `20261209150000` | `financial-postgres.integration.test.ts` (Cenário 9), `webhook-asaas.server.test.ts`, `webhook-idempotencia.test.ts` |
| **ACH-08** | Aprovação de cobrança ainda `PENDING` / não paga no gateway | `src/lib/webhook-asaas.server.ts`, `src/lib/financeiro.functions.ts` | Consulta ativa na API oficial Asaas antes de acionar `service_role` | `20261209150000` | `webhook-asaas.server.test.ts` |
| **ACH-09** | Estorno duplicado ou parcial de transferência Pix | `src/lib/webhook-asaas.server.ts`, `src/lib/pagamentos.server.ts` | `reverter_transferencia_pagamento_pix` + `idx_movimentos_saldo_pagamento_estorno_unique` | `20261209120000`, `20261209150000` | `financial-postgres.integration.test.ts` (Cenário 17), `webhook-asaas.server.test.ts` |
| **ACH-10** | Engolir erros de persistência retornando HTTP 200 ao Asaas | `src/lib/webhook-asaas.server.ts` | `exigirSemErro`, propagação de HTTP 500 com liberação do lease para retry | `20261209120000` | `webhook-asaas.server.test.ts` |
| **ACH-11** | Envio duplicado de Pix ou reabertura cega após erro incerto | `src/lib/pagamentos.server.ts`, `src/lib/asaas.server.ts` | `reconciliacao_pendente`, `marcar_pagamento_reconciliacao_pendente`, `buscarTransferenciaConfirmadaNoAsaas` | `20261209120000`, `20261209150000` | `pagamentos.server.test.ts`, `financial-postgres.integration.test.ts` |
| **Etapa 1** | Chamada direta de RPCs de liquidação ou DML direto por `authenticated`/`anon` | `src/lib/financeiro.functions.ts`, `src/lib/saldo.functions.ts`, `src/lib/pagamentos.server.ts` | `REVOKE ALL` / `GRANT EXECUTE` explícitos + remoção de políticas de escrita ampla e revogação de `INSERT/UPDATE/DELETE` | `20261209150000` | `financial-postgres.integration.test.ts` (Cenários 1–6, 20) |
| **Etapa 2** | Reconciliação baseada em query não documentada (`?externalReference=`) ou `idempotencyKey` não documentado | `src/lib/asaas.server.ts`, `src/lib/pagamentos.server.ts` | `listarTransferenciasAsaasPaginado`, `validarCorrespondenciaTransferencia`, `buscarTransferenciaConfirmadaNoAsaas`, persistência imediata de `txid` | — | `pagamentos.server.test.ts` (Cenários 12–16) |
| **Etapa 3** | Gasto duplo entre **pagamentos distintos** da mesma agência | `src/lib/pagamentos.server.ts` | Tabela `public.reservas_saldo`, lock determinístico por agência (`pg_advisory_xact_lock` + `empresas FOR UPDATE`), `saldo_empresa` descontando reservas ativas | `20261209150000` | `financial-postgres.integration.test.ts` (Cenários 7, 8, 11, 16) |
| **Etapa 4** | Corrida `TRANSFER_DONE` (webhook) vs consolidação síncrona deixando `executado` sem débito | `src/lib/webhook-asaas.server.ts`, `src/lib/pagamentos.server.ts` | Caminho único `efetivar_pagamento_pix_db` (9 parâmetros com `_valor_confirmado_centavos`), trigger exigindo `txid_parceiro` para `executado` | `20261209150000` | `financial-postgres.integration.test.ts` (Cenário 10), `webhook-asaas.server.test.ts` |
| **Etapa 5** | Imprecisão de ponto flutuante em valores monetários | `src/lib/moeda.ts`, `src/lib/pagamentos.server.ts`, `src/lib/asaas.server.ts`, `src/lib/webhook-asaas.server.ts`, `src/lib/financeiro.functions.ts`, `src/lib/saldo.functions.ts` | `parseParaCentavos`, `centavosParaReais`, validação `ROUND(_valor, 2) = _valor` no PostgreSQL | `20261209150000` | `moeda.test.ts`, `pagamentos.server.test.ts`, `financial-postgres.integration.test.ts` (Cenário 19) |
| **Etapa 6** | Migration quebrando ou apagando histórico em duplicidades pré-existentes | — | `public.auditoria_inconsistencias_financeiras` + verificação prévia antes de `idx_movimentos_cobranca_credito` | `20261209150000` | `financial-postgres.integration.test.ts` (Etapa 6) |

---

## 3. Inventário de Permissões das RPCs Financeiras

Todas as funções abaixo possuem `REVOKE ALL ON FUNCTION ... FROM PUBLIC, anon, authenticated` explícito na migration `20261209150000_financial_rbac_reservations_and_reconciliation.sql` e validação interna de role (`auth.role()`) / identidade (`auth.uid()`):

| Função PostgreSQL | Roles com `EXECUTE` | Validação Interna de Segurança | Finalidade |
| --- | --- | --- | --- |
| `public.liquidar_cobranca_funding_asaas(text, numeric, uuid)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'`; valida 2 casas decimais e correspondência exata em centavos | Liquidar cobrança de funding confirmada no Asaas e creditar `movimentos_saldo` |
| `public.liquidar_fatura_plataforma_asaas(uuid, text, numeric)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'` | Liquidar fatura SaaS (Billing V2) e ativar/renovar assinatura |
| `public.efetivar_pagamento_pix_db(uuid, uuid, text, text, timestamptz, text, text, text, bigint)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'`; valida centavos confirmados vs `pagamentos.valor`, reserva e débito único | Caminho único de consolidação de Pix (chamado pelo fluxo síncrono, reconciliação e webhook `TRANSFER_DONE`) |
| `public.reverter_transferencia_pagamento_pix(uuid, text, text, text)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'`; libera reserva ativa e grava estorno único se houver débito prévio | Reverter/estornar transferência Pix falha/cancelada/estornada no Asaas |
| `public.marcar_pagamento_reconciliacao_pendente(uuid, text, text)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'`; mantém reserva ativa e preserva `txid_parceiro` | Colocar pagamento em `reconciliacao_pendente` em timeout/5xx ou divergência |
| `public.liberar_reserva_pagamento_pix(uuid, text, text)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'`; só libera para `'falhou'` ou `'pendente'` se não houver débito no razão | Liberar reserva após rejeição 4xx confirmada ou ausência comprovada por varredura completa no Asaas |
| `public.adquirir_lease_webhook(text, text, text, jsonb, integer, integer)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'` | Controle de concorrência e idempotência por lease de webhooks |
| `public.concluir_lease_webhook(text, uuid, text, text)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'` | Conclusão/falha do lease validando posse do `lease_token` |
| `public.iniciar_processamento_pagamento_pix(uuid)` | **`authenticated`, `service_role`** | Rejeita `anon` e `auth.uid() IS NULL` (quando não é `service_role`); valida vínculo ativo + `pode_executar_financeiro`; adquire lock por agência + cria reserva atômica em `reservas_saldo` | Autorizar início do Pix e reservar saldo atomicamente antes da chamada ao Asaas |
| `public.saldo_empresa(uuid)` | **`authenticated`, `service_role`** | Para `authenticated`, exige `auth.uid() IS NOT NULL` e `usuario_acessa_empresa(_empresa_id)`; para `service_role`, permite leitura direta. Desconta `reservas_saldo` com `status = 'ativa'` | Retornar saldo **disponível** (contábil menos reservas ativas) |
| `public.saldo_contabil_empresa(uuid)` | **`authenticated`, `service_role`** | Mesma regra de tenant/role de `saldo_empresa` | Retornar saldo **contábil** bruto (`movimentos_saldo`) para auditoria/conciliação |

### Verificação SQL de permissões de funções em staging

```sql
SELECT
  p.proname AS funcao,
  pg_get_function_identity_arguments(p.oid) AS assinatura,
  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
  has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_exec
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'liquidar_cobranca_funding_asaas',
    'liquidar_fatura_plataforma_asaas',
    'efetivar_pagamento_pix_db',
    'reverter_transferencia_pagamento_pix',
    'marcar_pagamento_reconciliacao_pendente',
    'liberar_reserva_pagamento_pix',
    'adquirir_lease_webhook',
    'concluir_lease_webhook',
    'iniciar_processamento_pagamento_pix',
    'saldo_empresa',
    'saldo_contabil_empresa'
  )
ORDER BY p.proname;
```

**Critério esperado:** `anon_exec = false` em 100% das linhas; `auth_exec = false` em todas as 8 funções de liquidação/reversão/reconciliação/webhook; `auth_exec = true` apenas em `iniciar_processamento_pagamento_pix`, `saldo_empresa` e `saldo_contabil_empresa`.

---

## 4. Inventário de RLS e Privilégios SQL (`GRANT` / `REVOKE`) por Tabela

| Tabela | RLS Ativa | `anon` | `authenticated` | `service_role` | Políticas Ativas para `authenticated` |
| --- | --- | --- | --- | --- | --- |
| `public.movimentos_saldo` | Sim | Nenhum | `SELECT` apenas | Completo | `movimentos_financeiro_leitura` (somente leitura por empresa/permissão; `movimentos_financeiro_escrita` removida) |
| `public.pagamentos` | Sim | Nenhum | `SELECT` apenas | Completo | `pagamentos_leitura_empresa` (escrita ampla `pagamentos_financeiro_escrita*` removida) |
| `public.cobrancas` | Sim | Nenhum | `SELECT` apenas | Completo | `cobrancas_leitura_empresa` (escrita ampla `cobrancas_financeiro_escrita` removida) |
| `public.fundings` | Sim | Nenhum | `SELECT` apenas | Completo | `fundings_leitura_empresa` (escrita ampla `fundings_financeiro_escrita*` removida) |
| `public.taxas_plataforma` | Sim | Nenhum | `SELECT` apenas | Completo | `taxas_leitura_empresa` (escrita ampla `taxas_financeiro_escrita` removida) |
| `public.faturas_plataforma` | Sim | Nenhum | `SELECT` apenas | Completo | `faturas_plataforma_leitura_empresa` (nenhuma política de escrita para `authenticated`) |
| `public.reservas_saldo` | Sim | Nenhum | `SELECT` apenas | Completo | `reservas_saldo_leitura_empresa` (somente leitura por tenant) |
| `public.webhook_eventos` | Sim | Nenhum | Nenhum | Completo | Nenhuma (acesso exclusivo `service_role`) |
| `public.auditoria_inconsistencias_financeiras` | Sim | Nenhum | `SELECT` apenas (somente `admin_master`) | Completo | `auditoria_inconsistencias_master_leitura` (leitura exclusiva de plataforma master; escrita apenas `service_role`) |

### Verificação SQL de privilégios e políticas em staging

```sql
SELECT
  table_name,
  grantee,
  string_agg(privilege_type, ', ' ORDER BY privilege_type) AS privilegios
FROM information_schema.role_table_grants
WHERE table_schema = 'public'
  AND table_name IN (
    'movimentos_saldo', 'pagamentos', 'cobrancas', 'fundings',
    'taxas_plataforma', 'faturas_plataforma', 'reservas_saldo',
    'webhook_eventos', 'auditoria_inconsistencias_financeiras'
  )
  AND grantee IN ('anon', 'authenticated', 'PUBLIC')
GROUP BY table_name, grantee
ORDER BY table_name, grantee;

SELECT tablename, policyname, cmd, roles
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN (
    'movimentos_saldo', 'pagamentos', 'cobrancas', 'fundings',
    'taxas_plataforma', 'faturas_plataforma', 'reservas_saldo'
  )
ORDER BY tablename, policyname;
```

**Critério esperado:** zero ocorrências de `INSERT`, `UPDATE`, `DELETE` ou `TRUNCATE` para `PUBLIC`, `anon` ou `authenticated`, e apenas políticas `cmd = 'SELECT'` nas 7 tabelas financeiras.

---

## 5. Variáveis de Ambiente Obrigatórias (QA-032 & ACH-06)

- `ASAAS_API_KEY`: chave exclusiva do ambiente (`hmlg`/`sandbox` em homologação; bloqueada se `ASAAS_AMBIENTE=producao`). **Nunca** com prefixo `VITE_`.
- `ASAAS_WEBHOOK_TOKEN`: segredo independente de alta entropia, **obrigatoriamente diferente** de `ASAAS_API_KEY`.
- `ASAAS_AMBIENTE`: `sandbox` em homologação, `producao` em produção.
- `SUPABASE_SERVICE_ROLE_KEY`: presente exclusivamente no servidor (nunca em `VITE_*`, nunca em bundle cliente).

---

## 6. Roteiros de Testes Reais em Homologação (Staging + Asaas Sandbox)

### 6.1 Teste de Concorrência por Agência — Pagamentos Distintos (Etapa 3)

**Cenário:** Empresa de homologação possui saldo disponível exato de **R$ 100,00** e dois pagamentos distintos pendentes (`PAG_A = R$ 70,00` e `PAG_B = R$ 70,00`).

```bash
# Dispara ambos simultaneamente com sessão de usuário financeiro da empresa
curl -s -X POST "https://<STAGING_URL>/api/..." -H "Cookie: $COOKIE_AUTH" \
  -H "Content-Type: application/json" -d "{\"pagamentoId\":\"$PAG_A\"}" &
curl -s -X POST "https://<STAGING_URL>/api/..." -H "Cookie: $COOKIE_AUTH" \
  -H "Content-Type: application/json" -d "{\"pagamentoId\":\"$PAG_B\"}" &
wait
```

**Critério de aprovação:**
- Exatamente **1** pagamento é reservado e enviado ao Asaas.
- O segundo falha imediatamente com `Saldo insuficiente (disponível após reservas ativas)`.
- `SELECT public.saldo_empresa('<EMPRESA_ID>')` permanece `30.00` (nunca negativo).
- Existe exatamente **1** linha em `reservas_saldo` (`status = 'consolidada'`) e **1** débito em `movimentos_saldo`.

### 6.2 Corrida de 20 Disparos Paralelos para o Mesmo Pagamento (ACH-01 / ACH-11)

```bash
seq 1 20 | xargs -I{} -P 20 curl -s -o /dev/null -w "%{http_code}\n" \
  -X POST "https://<STAGING_URL>/api/..." \
  -H "Cookie: $COOKIE_AUTH" \
  -H "Content-Type: application/json" \
  -d "{\"pagamentoId\":\"$PAGAMENTO_ID\"}"
```

**Critério de aprovação:** exatamente 1 transferência criada no Asaas, 1 reserva e 1 linha `tipo = 'debito'` em `movimentos_saldo`.

### 6.3 Corrida de 20 Webhooks Simultâneos para a Mesma Cobrança (ACH-02 / ACH-07)

```bash
PAYLOAD='{"id":"evt_race_test_001","event":"PAYMENT_RECEIVED","payment":{"id":"pay_sandbox_123","value":100.00}}'

seq 1 20 | xargs -I{} -P 20 curl -s -o /dev/null -w "%{http_code}\n" \
  -X POST "https://<STAGING_URL>/api/public/webhooks/asaas" \
  -H "Content-Type: application/json" \
  -H "asaas-access-token: $ASAAS_WEBHOOK_TOKEN" \
  -d "$PAYLOAD"
```

**Critério de aprovação:** 1 único lease adquirido com `acao = 'processar'` e exatamente 1 crédito em `movimentos_saldo` para `cobranca_id`.

### 6.4 Teste de Manipulação Direta via Supabase REST/RPC (Etapa 1)

Use o JWT real de um usuário **autenticado com permissão `financeiro`** (obtido via login normal) e a chave pública `ANON_KEY` diretamente contra a API PostgREST do Supabase de staging:

```bash
# 1. Tentar forjar crédito chamando liquidar_cobranca_funding_asaas diretamente
curl -i -X POST "$SUPABASE_URL/rest/v1/rpc/liquidar_cobranca_funding_asaas" \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $USER_FINANCEIRO_JWT" \
  -H "Content-Type: application/json" \
  -d '{"_parceiro_id":"pay_forjado","_valor_recebido":99999.00}'

# 2. Tentar forjar consolidação Pix
curl -i -X POST "$SUPABASE_URL/rest/v1/rpc/efetivar_pagamento_pix_db" \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $USER_FINANCEIRO_JWT" \
  -H "Content-Type: application/json" \
  -d "{\"_pagamento_id\":\"$PAG_ID\",\"_empresa_id\":\"$EMPRESA_ID\",\"_status_final\":\"executado\",\"_txid_parceiro\":\"tr_fake\",\"_executado_em\":\"2026-12-09T12:00:00Z\",\"_comprovante_url\":null,\"_chave_pix\":\"a@b.com\",\"_descricao_movimento\":\"forjado\",\"_valor_confirmado_centavos\":1000}"

# 3. Tentar forjar estorno
curl -i -X POST "$SUPABASE_URL/rest/v1/rpc/reverter_transferencia_pagamento_pix" \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $USER_FINANCEIRO_JWT" \
  -H "Content-Type: application/json" \
  -d "{\"_pagamento_id\":\"$PAG_ID\",\"_status_final\":\"estornado\",\"_motivo\":\"forjado\",\"_descricao_estorno\":\"forjado\"}"

# 4. Tentar inserir crédito diretamente em movimentos_saldo
curl -i -X POST "$SUPABASE_URL/rest/v1/movimentos_saldo" \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $USER_FINANCEIRO_JWT" \
  -H "Content-Type: application/json" \
  -d "{\"empresa_id\":\"$EMPRESA_ID\",\"tipo\":\"credito\",\"valor\":50000,\"descricao\":\"injetado\"}"
```

**Critério de aprovação:** todas as 4 chamadas retornam HTTP **401/403** (`permission denied for function/table`, código PostgreSQL `42501`), com 0 linhas inseridas ou alteradas. Repetir as 4 chamadas apenas com `ANON_KEY` (sem JWT): todas também devem retornar `42501`.

### 6.5 Teste de Corrida `TRANSFER_DONE` (Webhook) vs Consolidação Síncrona (Etapa 4)

1. Inicie um pagamento Pix real no Asaas Sandbox (persistindo `txid_parceiro` assim que `POST /v3/transfers` responder).
2. Dispare simultaneamente o webhook `TRANSFER_DONE` para o mesmo `txid_parceiro` e a rotina de reconciliação (`Verificar no Asaas`).
3. Verifique no banco:

```sql
SELECT p.id, p.status, p.txid_parceiro,
       (SELECT count(*) FROM public.movimentos_saldo m WHERE m.pagamento_id = p.id AND m.tipo = 'debito') AS qtd_debitos,
       (SELECT count(*) FROM public.reservas_saldo r WHERE r.pagamento_id = p.id AND r.status = 'consolidada') AS qtd_reservas_consolidadas,
       (SELECT count(*) FROM public.reservas_saldo r WHERE r.pagamento_id = p.id AND r.status = 'ativa') AS qtd_reservas_ativas
FROM public.pagamentos p
WHERE p.id = '<PAGAMENTO_ID>';
```

**Critério de aprovação:** `status = 'executado'`, `txid_parceiro IS NOT NULL`, `qtd_debitos = 1`, `qtd_reservas_consolidadas = 1`, `qtd_reservas_ativas = 0`.

### 6.6 Isolamento Multi-Tenant com RLS Real (2 Tenants)

Com dois usuários autenticados de organizações distintas (`Empresa A` e `Empresa B`):
1. Logado como **Empresa A**, tente ler `cobrancas`, `pagamentos`, `movimentos_saldo`, `reservas_saldo`, `fechamentos` e `faturas_plataforma` da **Empresa B** via PostgREST → deve retornar **0 linhas**.
2. Tente invocar `sincronizarCobranca`, `executarPagamentoPix` e `reconciliarPagamentoPixFn` com IDs da **Empresa B** → todas rejeitadas antes de acionar `service_role`.
3. Confirme que contas de plataforma (`contexto = 'plataforma'`) não herdam capacidades de tenant por vínculo legado.

---

## 7. Critérios Objetivos para Liberação de Reservas e Reconciliações Pendentes

Um pagamento em `reconciliacao_pendente` (com reserva `status = 'ativa'` em `public.reservas_saldo`) **NUNCA** deve ser reaberto para novo envio automaticamente. A liberação de reserva (`liberar_reserva_pagamento_pix`) só é permitida quando **TODAS** as condições abaixo forem satisfeitas:

1. **Inexistência de débito no razão:** `SELECT count(*) FROM public.movimentos_saldo WHERE pagamento_id = <ID> AND tipo = 'debito'` é exatamente `0`.
2. **Um dos dois cenários comprovados no Asaas:**
   - **Cenário A (Rejeição 4xx síncrona antes da criação):** `POST /v3/transfers` retornou erro `4xx` claro (exceto `408`/`429`), nenhum `txid_parceiro` foi retornado e o erro não indica indeterminação.
   - **Cenário B (Varredura paginada completa sem correspondência):** o pagamento não possui `txid_parceiro` gravado, e `buscarTransferenciaConfirmadaNoAsaas` percorreu **todas** as páginas até `hasMore = false` (sem atingir o teto de páginas e sem erro de rede), encontrando 0 transferências com `externalReference = pagamentoId`.
3. **Quando MANTER `reconciliacao_pendente` e a reserva ativa:**
   - Timeout, erro 5xx, `408`, `429` ou queda de rede na criação ou na consulta;
   - Paginação incompleta (atingiu limite máximo de páginas com `hasMore = true`);
   - Divergência de `externalReference`, valor (em centavos) ou destinatário Pix;
   - Múltiplas transferências candidatas no Asaas para o mesmo `pagamentoId`.

---

## 8. Procedimento Auditável de Recuperação de Inconsistências Históricas (Sem `DELETE`)

Se `public.auditoria_inconsistencias_financeiras` contiver linhas com `resolvido = FALSE` após a aplicação da migration `20261209150000` (por exemplo, créditos duplicados de funding pré-existentes ou pagamento `executado` sem débito):

1. **NUNCA execute `DELETE` nem `UPDATE` destrutivo em `public.movimentos_saldo`.**
2. **Inspecione as ocorrências registradas:**
   ```sql
   SELECT id, tipo_inconsistencia, recurso_tipo, recurso_id, quantidade_registros, detalhes, detectado_em
   FROM public.auditoria_inconsistencias_financeiras
   WHERE resolvido = FALSE
   ORDER BY detectado_em ASC;
   ```
3. **Valide contra o extrato oficial do Asaas** (`GET /v3/payments/{id}` ou `GET /v3/transfers/{id}`) qual é o valor real recebido/enviado.
4. **Emita lançamento compensatório auditável** (somente via `service_role` e dentro de janela controlada):
   - Para **crédito excedente duplicado**: inserir movimento compensatório `tipo = 'debito'` (sem `cobranca_id` duplicado) referenciando o ID da auditoria e o ticket operacional na `descricao`.
   - Para **pagamento `executado` sem débito**: confirmar no Asaas se a transferência é `DONE` com valor exato e chamar `public.efetivar_pagamento_pix_db(...)` como `service_role` (que cria o débito ausente de forma idempotente).
5. **Reconstrua o índice único pendente (se bloqueado por duplicidade histórica)** somente após saneamento por estorno/compensação e conferência contábil, marcando a linha de auditoria:
   ```sql
   UPDATE public.auditoria_inconsistencias_financeiras
   SET resolvido = TRUE,
       detalhes = detalhes || jsonb_build_object(
         'resolvido_em', now(),
         'observacoes', 'Saneado via lançamento compensatório #<ID_MOVIMENTO> conferido com extrato Asaas'
       )
   WHERE id = '<AUDITORIA_ID>';
   ```

---

## 9. Plano de Rollback Seguro (`20261209150000`)

Caso seja necessário reverter comportamento de aplicação após deploy em staging/produção:

1. **Nunca execute `DROP TABLE public.reservas_saldo` nem `DROP TABLE public.auditoria_inconsistencias_financeiras`** se já houver registros gravados — mantenha os dados intactos para auditoria.
2. **Rollback de aplicação:** faça rollback do deploy da aplicação via novo commit de reversão (nunca `git push --force` nem reescrita de histórico git).
3. **Rollback de assinatura RPC (somente se uma versão anterior do app ainda exigir 8 argumentos em `efetivar_pagamento_pix_db`):**
   - Não reabra `GRANT EXECUTE` para `authenticated` em `liquidar_cobranca_funding_asaas`, `efetivar_pagamento_pix_db`, `reverter_transferencia_pagamento_pix` ou `marcar_pagamento_reconciliacao_pendente` (isso reintroduziria vulnerabilidade crítica de fraude).
   - Em vez disso, mantenha os `REVOKE` ativos e corrija o chamador server-side com `service_role`.
4. **Drenagem de reservas pendentes antes de manutenção:**
   ```sql
   SELECT r.id, r.pagamento_id, r.empresa_id, r.valor, r.criado_em, p.status AS status_pagamento, p.txid_parceiro
   FROM public.reservas_saldo r
   JOIN public.pagamentos p ON p.id = r.pagamento_id
   WHERE r.status = 'ativa'
   ORDER BY r.criado_em ASC;
   ```
   Concilie cada reserva ativa contra o Asaas antes de alterar o estado operacional da agência.

---

## 10. Checklist de Liberação em Produção (18 Itens)

- [ ] Migrations `20261105130000`, `20261209120000` e `20261209150000` aplicadas em staging sem erros.
- [ ] `public.auditoria_inconsistencias_financeiras` auditada com 0 pendências (`resolvido = FALSE`).
- [ ] Consulta SQL da Seção 3 confirma `anon_exec = false` em todas as RPCs e `auth_exec = false` nas 8 RPCs exclusivas de `service_role`.
- [ ] Consulta SQL da Seção 4 confirma zero privilégios `INSERT/UPDATE/DELETE` para `authenticated`/`anon` nas tabelas financeiras.
- [ ] `ASAAS_WEBHOOK_TOKEN` configurado com alta entropia e diferente de `ASAAS_API_KEY`.
- [ ] `ASAAS_AMBIENTE=producao` configurado e validado com credencial de produção.
- [ ] `npx tsc --noEmit`, `npm run lint`, `npm run build` e `npm run scan:secrets` 100% aprovados.
- [ ] `npx vitest run` 100% verde (incluindo `financial-postgres.integration.test.ts`, `pagamentos.server.test.ts`, `webhook-asaas.server.test.ts` e `moeda.test.ts`).
- [ ] Teste 6.1 (concorrência de 2 pagamentos distintos excedendo saldo da agência) validado em staging sem saldo negativo.
- [ ] Teste 6.2 (20 disparos paralelos no mesmo pagamento) validado com 1 débito único.
- [ ] Teste 6.3 (20 webhooks simultâneos) validado com 1 crédito único.
- [ ] Teste 6.4 (manipulação direta via PostgREST/RPC com JWT de usuário financeiro e anon) 100% bloqueado com `42501`.
- [ ] Teste 6.5 (corrida `TRANSFER_DONE` vs consolidação síncrona) validado com 1 débito e 1 reserva consolidada.
- [ ] Teste 6.6 (isolamento multi-tenant entre 2 empresas reais) validado via RLS e server functions.
- [ ] Reconciliação (`Verificar no Asaas`) validada no Asaas Sandbox (consulta por ID, varredura paginada, manutenção de `reconciliacao_pendente` em caso incerto).
- [ ] Divergência de valor e eventos fora de ordem validados no Asaas Sandbox.
- [ ] Separação Billing V2 verificada (faturas SaaS separadas de funding/Pix, zero taxa percentual legada).
- [ ] Plano de rollback revisado (sem `DELETE` de histórico e sem reescrita de histórico git).
