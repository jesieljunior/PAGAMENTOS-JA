# Guia de Homologação Financeira, Auditoria e Segurança (ACH-01 a ACH-11 + Rodada Final)

Este documento consolida o procedimento obrigatório de homologação em ambiente real de staging (Supabase PostgreSQL + Asaas Sandbox), o inventário exato de migrations e assinaturas SQL, o inventário de permissões de banco de dados (RPCs, RLS e privilégios SQL), os roteiros de teste de concorrência/manipulação direta, os critérios de aprovação de identidade financeira, o tratamento de divergências e reservas, a recuperação auditável de inconsistências históricas e o plano de rollback seguro.

> **Regra de ouro:** nunca aplique migrations diretamente em produção sem cumprir integralmente os passos de homologação abaixo. Nunca apague linhas de `movimentos_saldo`, `pagamentos`, `cobrancas`, `fundings`, `faturas_plataforma` ou `reservas_saldo`.

---

## 1. Migrations Versionadas e Ordem de Aplicação

| Ordem | Arquivo | Escopo |
| --- | --- | --- |
| 1 | `supabase/migrations/20261105130000_harden_saas_invoice_settlement.sql` | Liquidação atômica exclusiva de `service_role` para `liquidar_fatura_plataforma_asaas(uuid, text, numeric)` |
| 2 | `supabase/migrations/20261209120000_financial_hardening_ach01_ach11.sql` | Enum `reconciliacao_pendente`, leases de webhook, triggers de máquina de estados e base ACH-01..ACH-11 |
| 3 | `supabase/migrations/20261209150000_financial_rbac_reservations_and_reconciliation.sql` | Diagnóstico não destrutivo de duplicidades, `reservas_saldo`, serialização por agência, restrição `service_role` em RPCs financeiras e revogação de DML direto nas 6 tabelas financeiras |
| 4 | `supabase/migrations/20261209180000_financial_identity_and_reconciliation_hardening.sql` | Status `revisao_manual` em `webhook_eventos`, `registrar_divergencia_financeira`, `_referencia_externa` obrigatória em `liquidar_cobranca_funding_asaas(text, numeric, text)`, `_valor_confirmado_centavos` obrigatório em `efetivar_pagamento_pix_db`, `registrar_txid_pagamento_pix`, `reverter_transferencia_pagamento_pix` com identidade oficial obrigatória e `monitorar_reservas_saldo_antigas` |
| 5 | `supabase/migrations/20261209210000_pix_attempts_history_and_saas_identity_hardening.sql` | Histórico de tentativas Pix (`public.tentativas_transferencia_pix`), controle estrito de TXID e rotação somente após `FAILED`/`CANCELLED` (`atualizar_status_tentativa_pagamento_pix`, `rotacionar_tentativa_pagamento_pix`), proteção contra sobrescrita de `txid_parceiro` em `marcar_pagamento_reconciliacao_pendente`, assinatura obrigatória de 4 argumentos em `liquidar_fatura_plataforma_asaas(uuid, text, numeric, text)` (removendo overload legado de 3 argumentos) e RPC dedicada de conciliação manual `conciliar_fatura_plataforma_manual(uuid, uuid, text, numeric, text)` exclusiva de `admin_master` via `service_role` |
| 6 | `supabase/migrations/20261209230000_financial_audit_retention_and_status_alignment.sql` | Retenção permanente de `public.tentativas_transferencia_pix` (`ON DELETE RESTRICT` nas FKs `pagamento_id` e `empresa_id`, bloqueio de `DELETE` via privilégios SQL e trigger `tg_impedir_delete_tentativas_transferencia_pix`), substituição do overload legado de 9 args por `efetivar_pagamento_pix_db(..., _status_oficial_asaas text)` de 10 args com coerência obrigatória, bloqueio de webhooks atrasados de tentativas encerradas (`txid_tentativa_encerrada`) e validação independente de justificativa (`5..500` chars) em `conciliar_fatura_plataforma_manual` |
| 7 | `supabase/migrations/20261209235000_asaas_official_transfer_status_and_events_alignment.sql` | Alinhamento oficial de transferências Asaas v3: atualiza dinamicamente o CHECK único de `status_transferencia` incluindo `BLOCKED` (separando 7 status oficiais, 5 de segurança/compatibilidade legada e o marcador interno `UNKNOWN`), habilita `BLOCKED` em `efetivar_pagamento_pix_db` (exclusivamente com `processando`, reserva ativa e 0 débitos) e `atualizar_status_tentativa_pagamento_pix`, impõe monotonicidade contra regressões tardias (`DONE` não regride para `PENDING`/`BLOCKED`; `BANK_PROCESSING`/`BLOCKED` não regredem para `PENDING`/`SCHEDULED`; `falhou` não regride para intermediário) e reafirma bloqueio de rotação para `BLOCKED` e privilégios `service_role` |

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
    'idx_reservas_saldo_pagamento_ativa_consolidada',
    'idx_tentativas_pix_txid_unique',
    'idx_tentativas_pix_pagamento_ativa_unique'
  );

-- 3. Confirmar triggers ativos nas máquinas de estado, reservas e retenção de tentativas Pix
SELECT tgname, tgrelid::regclass AS tabela
FROM pg_trigger
WHERE NOT tgisinternal
  AND tgname IN (
    'tg_guard_pagamentos_state_machine',
    'tg_guard_cobrancas_state_machine',
    'tg_guard_faturas_plataforma_state_machine',
    'tg_guard_reservas_saldo_integridade',
    'tg_tentativas_transferencia_pix_integridade',
    'tg_impedir_delete_tentativas_transferencia_pix'
  );

-- 4. Confirmar retenção permanente: FKs de tentativas_transferencia_pix com ON DELETE RESTRICT ('r') e zero CASCADE ('c')
SELECT
  c.conname,
  c.confrelid::regclass AS tabela_referenciada,
  c.confdeltype AS acao_delete -- esperado: 'r' (RESTRICT) em ambas
FROM pg_constraint c
JOIN pg_class t ON t.oid = c.conrelid
JOIN pg_namespace n ON n.oid = t.relnamespace
WHERE n.nspname = 'public'
  AND t.relname = 'tentativas_transferencia_pix'
  AND c.contype = 'f'
ORDER BY c.conname;
```

---

## 2. Critérios Obrigatórios de Identidade, Confirmação e Revisão Manual (Rodada Final)

Nenhuma operação financeira (crédito de funding, consolidação de Pix, falha ou estorno) pode ser aprovada em homologação ou produção caso viole qualquer um dos critérios abaixo:

1. **Referência externa obrigatória (Funding e Transferências):**
   - `externalReference` nula, vazia ou divergente do ID interno (`cobrancas.id` ou `pagamentos.id`) é **rejeitada** no backend e nas RPCs PostgreSQL (`liquidar_cobranca_funding_asaas` e `reverter_transferencia_pagamento_pix`).
   - Em cobranças de funding, tanto o webhook quanto `sincronizarCobranca` exigem igualdade exata entre `remota.id` e `cobrancas.parceiro_cobranca_id`, e entre `remota.externalReference` e `cobrancas.id`.
2. **Correspondência exata do ID da transferência:**
   - Todo evento `TRANSFER_DONE`, `TRANSFER_CONFIRMED`, `TRANSFER_FAILED`, `TRANSFER_CANCELLED` e `TRANSFER_REVERSED` exige ID da transferência no webhook e consulta obrigatória `GET /v3/transfers/{id}` na API oficial do Asaas.
   - O `id` retornado pela API deve ser **exatamente igual** ao ID consultado; qualquer divergência bloqueia a operação.
3. **Valor confirmado obrigatório em centavos inteiros:**
   - Em `efetivar_pagamento_pix_db`, quando `_status_final = 'executado'`, `_valor_confirmado_centavos` é obrigatório (sem `DEFAULT NULL`), inteiro positivo dentro do limite seguro e exatamente igual ao valor do pagamento em centavos. O valor cadastrado no banco jamais substitui o valor confirmado pelo provedor.
4. **Rejeição de respostas incompletas da API:**
   - Respostas sem `id`, sem `externalReference`, sem `value` numérico válido ou com paginação interrompida (`hasMore = true` ao atingir teto) jamais liquidam pagamento, geram crédito ou liberam reserva.
5. **Tratamento persistente e idempotente de divergências:**
   - Divergências nunca ficam restritas a `console.warn`/`console.error`. São gravadas de forma idempotente via `public.registrar_divergencia_financeira` em `public.auditoria_inconsistencias_financeiras` e `public.logs_auditoria`.
   - Eventos de webhook divergentes encerram o lease com `status = 'revisao_manual'` em `public.webhook_eventos` (impedindo retries infinitos silenciosos e impedindo liquidação indevida), mantendo o pagamento protegido em `reconciliacao_pendente` sem liberar a reserva.
6. **Proteção de reservas financeiras e monitoramento sem liberação automática:**
   - Transferências em processamento (`PENDING`, `BANK_PROCESSING`) ou aguardando aprovação 2FA (`AWAITING_CRITICAL_ACTION_AUTHORIZATION`) mantêm a reserva **ativa** (`reservas_saldo.status = 'ativa'`); o débito contábil e a consolidação da reserva ocorrem atomicamente somente na conclusão (`executado`).
   - Falhas ao persistir `txid_parceiro` via `registrar_txid_pagamento_pix` não são ocultadas, não disparam novo Pix e preservam a reserva ativa sob reconciliação.
   - Reservas ativas prolongadas são sinalizadas via `public.monitorar_reservas_saldo_antigas` (`monitorarReservasProlongadas`), gerando alertas auditáveis **sem jamais liberar saldo automaticamente por tempo de espera**.
7. **Validação oficial obrigatória pós-POST no envio síncrono de Pix (Parte 1 — P0):**
   - Após `POST /v3/transfers`, o servidor persiste imediatamente o `txid` via `registrar_txid_pagamento_pix` e consulta obrigatoriamente `GET /v3/transfers/{id}` na API oficial do Asaas antes de chamar `efetivar_pagamento_pix_db`.
   - O registro oficial deve confirmar `id === id consultado`, `externalReference === pagamentoId` (não vazia), valor exato em centavos inteiros, status compatível e chave Pix compatível (quando retornada). Qualquer falha de rede, divergência ou status desconhecido bloqueia a consolidação, preserva a reserva ativa, preserva o `txid`, marca `reconciliacao_pendente`, persiste auditoria obrigatória e jamais dispara segundo `POST`.
8. **Faturas SaaS e conciliação manual explícita e segregada (Parte 2 + Rodada de Retenção — P1):**
   - A liquidação Asaas exige `liquidar_fatura_plataforma_asaas(uuid, text, numeric, text)` com `_referencia_externa` obrigatória (`= fatura.id`), verificação de `remota.id === parceiro_cobranca_id`, status oficial pago (`RECEIVED`/`CONFIRMED`/`RECEIVED_IN_CASH`) e valor exato em centavos.
   - A busca por referência (`buscarCobrancaPorReferencia`) consulta `limit=10`, filtra apenas correspondências exatas e bloqueia respostas ambíguas (> 1 cobrança) ou paginação truncada (`hasMore = true` / `totalCount > data.length`).
   - A conciliação manual em `confirmarPagamentoFaturaPlano` só é acionada quando `conciliacaoManual === true` explicitamente; quando omitido ou `false`, **mesmo para `admin_master`**, o sistema executa obrigatoriamente o fluxo oficial do Asaas.
   - Não existe justificativa padrão/fallback: `justificativa` é obrigatória (`5..500` caracteres após `trim`) tanto no backend TypeScript/Zod quanto independentemente em `public.conciliar_fatura_plataforma_manual`, que permanece segregada da RPC Asaas e exclusiva de `admin_master` via `service_role`.
9. **Retenção permanente do histórico de tentativas Pix e rotação controlada de TXID (Parte 3 + Rodada de Retenção — P1):**
   - Cada tentativa de transferência Pix é registrada em `public.tentativas_transferencia_pix` com unicidade global por `txid_parceiro`, no máximo uma tentativa ativa por pagamento, chaves estrangeiras com **`ON DELETE RESTRICT`** (`pagamento_id` e `empresa_id`) e proibição de `DELETE` físico por privilégios SQL e trigger `BEFORE DELETE` (`tg_impedir_delete_tentativas_transferencia_pix`).
   - **Política de exclusão:** pagamentos e empresas que possuam histórico financeiro/Pix **não podem ser excluídos fisicamente**; qualquer encerramento deve ocorrer apenas por mudança de status / desativação lógica preservando integralmente o histórico contábil e de auditoria.
   - `marcar_pagamento_reconciliacao_pendente` **jamais** sobrescreve um `txid_parceiro` já persistido por outro TXID nem reatribui TXID de tentativa encerrada; conflitos são bloqueados e auditados.
   - A rotação de tentativa (`rotacionar_tentativa_pagamento_pix`) somente é permitida quando a tentativa anterior teve falha definitiva comprovada pelo Asaas (`FAILED` ou `CANCELLED`) com identidade (`id`, `externalReference`, valor) validada; tentativas `PENDING`, `REVERSED`, `REFUNDED`, ambíguas ou incompletas bloqueiam reenvio automático.
10. **Alinhamento oficial de status e eventos de transferência Asaas v3 (Rodada Corretiva):**
    - Documentação oficial consultada:
      - Eventos de webhook para transferências: `https://docs.asaas.com/docs/webhook-para-transferencias`
      - Introdução a transferências: `https://docs.asaas.com/docs/transferencias`
      - Recuperar uma única transferência (`GET /v3/transfers/{id}`): `https://docs.asaas.com/reference/recuperar-uma-unica-transferencia`
    - **Separação estrita de catálogos (`src/lib/asaas.server.ts` e migration `20261209235000`):**
      - **7 status oficiais atuais (`STATUS_TRANSFERENCIA_OFICIAL_ASAAS`):** `PENDING`, `SCHEDULED`, `BANK_PROCESSING`, `BLOCKED`, `DONE`, `CANCELLED`, `FAILED`.
      - **7 eventos oficiais atuais (`EVENTOS_WEBHOOK_TRANSFERENCIA_OFICIAL_ASAAS`):** `TRANSFER_CREATED`, `TRANSFER_PENDING`, `TRANSFER_IN_BANK_PROCESSING`, `TRANSFER_BLOCKED`, `TRANSFER_DONE`, `TRANSFER_FAILED`, `TRANSFER_CANCELLED`.
      - **Camada separada de segurança 2FA e compatibilidade legada (`STATUS_TRANSFERENCIA_COMPATIBILIDADE_ASAAS` / `EVENTOS_WEBHOOK_TRANSFERENCIA_LEGADO_ASAAS`):** `AWAITING_CRITICAL_ACTION_AUTHORIZATION` (autorização de ação crítica 2FA), `IN_PROCESSING`, `CONFIRMED`, `REVERSED`, `REFUNDED`, `TRANSFER_CONFIRMED`, `TRANSFER_REVERSED`.
      - **Marcador interno exclusivo do banco (`STATUS_TENTATIVA_INTERNO_DESCONHECIDO`):** `UNKNOWN` (jamais tratado como status oficial do Asaas).
      - Nomes de eventos (`TRANSFER_*`) nunca são misturados com status de transferência.
    - **Mapeamento Evento ↔ Status Oficial ↔ Estado Interno ↔ Efeito Financeiro:**

| Evento Webhook Asaas | Status Oficial (`GET /v3/transfers/{id}`) | `pagamentos.status` | `tentativas_transferencia_pix` | Efeito Financeiro / Reserva |
| --- | --- | --- | --- | --- |
| `TRANSFER_CREATED` | `PENDING` / `SCHEDULED` | `processando` | `PENDING` / `SCHEDULED` (`ativa = true`) | 0 débito, 0 crédito, 0 estorno; reserva `ativa` |
| `TRANSFER_PENDING` | `PENDING` / `SCHEDULED` | `processando` | `PENDING` / `SCHEDULED` (`ativa = true`, sem regredir `BANK_PROCESSING`/`BLOCKED`/`DONE`) | 0 débito, 0 crédito, 0 estorno; reserva `ativa` |
| `TRANSFER_IN_BANK_PROCESSING` | `BANK_PROCESSING` | `processando` | `BANK_PROCESSING` (`ativa = true`) | 0 débito, 0 crédito, 0 estorno; reserva `ativa` |
| `TRANSFER_BLOCKED` | `BLOCKED` | `processando` (`erro` explicativo de bloqueio) | `BLOCKED` (`ativa = true`, `concluida_em = NULL`) | **0 débito, 0 crédito, 0 estorno; reserva `ativa`; rotação de TXID bloqueada** |
| `TRANSFER_DONE` | `DONE` | `executado` (`erro = NULL`) | `DONE` (`ativa = true`, `concluida_em` preenchido) | 1 débito único (centavos exatos); reserva `consolidada` |
| `TRANSFER_FAILED` | `FAILED` | `falhou` | `FAILED` (`ativa = false`) | 0 débito; reserva `liberada`; libera rotação controlada de TXID |
| `TRANSFER_CANCELLED` | `CANCELLED` | `falhou` | `CANCELLED` (`ativa = false`) | 0 débito; reserva `liberada`; libera rotação controlada de TXID |
| *(compatibilidade 2FA)* | `AWAITING_CRITICAL_ACTION_AUTHORIZATION` | `aguardando_aprovacao` | `AWAITING_CRITICAL_ACTION_AUTHORIZATION` (`ativa = true`) | 0 débito; reserva `ativa` |
| *(legado)* `TRANSFER_CONFIRMED` | `CONFIRMED` | `executado` | `CONFIRMED` (`ativa = true`) | 1 débito único; reserva `consolidada` |
| *(legado)* `TRANSFER_REVERSED` | `REVERSED` / `REFUNDED` | `estornado` | `REVERSED` / `REFUNDED` (`ativa = false`) | 1 crédito único igual ao débito original (se debitado) ou reserva `liberada` |
| *(desconhecido)* | Qualquer outro valor / `UNKNOWN` | `reconciliacao_pendente` | Preservado / `UNKNOWN` | 0 efeitos financeiros; auditoria obrigatória + `revisao_manual` |

    - **Tratamento específico de `BLOCKED`:** transferência bloqueada **não** é concluída (`executado`) e **não** é falha definitiva (`falhou`). Mantém `pagamentos.status = 'processando'` com descrição do bloqueio, `tentativas_transferencia_pix.status_transferencia = 'BLOCKED'` (`ativa = true`), 0 débitos/créditos/estornos, reserva financeira `ativa`, TXID preservado, rotação de TXID estritamente rejeitada (`status_nao_permite_rotacao`) e reenvio automático bloqueado. Permite transição posterior limpa `BLOCKED → DONE` (consolidação) ou `BLOCKED → FAILED`/`CANCELLED` (reversão e liberação de reserva).
    - **Regras de transição, monotonicidade e eventos fora de ordem:**
      - `DONE`/`CONFIRMED` (`executado`) jamais regride por `TRANSFER_PENDING`, `TRANSFER_IN_BANK_PROCESSING` ou `TRANSFER_BLOCKED` atrasado.
      - `BANK_PROCESSING`, `IN_PROCESSING` e `BLOCKED` jamais regredem para `PENDING` ou `SCHEDULED` por `TRANSFER_PENDING` atrasado (e `pagamentos.erro` explicativo de `BLOCKED` é preservado).
      - `falhou` e `estornado` jamais regredem para estado intermediário por evento atrasado.
      - Eventos intermediários nunca executam débito, crédito, estorno ou liberação de reserva — mesmo se `GET /v3/transfers/{id}` já refletir estado terminal, apenas reconhecem no-op (se já consolidado no banco) ou auditam divergência (`revisao_manual`) aguardando evento terminal/reconciliação.
      - Eventos não reconhecidos nunca produzem efeitos financeiros, não lançam exceção não tratada, gravam auditoria (`webhook_evento_nao_reconhecido`) e encerram o lease como `revisao_manual` quando associados a operação financeira.
11. **Auditoria obrigatória e propagação explícita de falha ao marcar reconciliação (Parte 4 + Rodada de Retenção — P1/P2):**
    - `registrarDivergenciaPagamento` valida erro da RPC, `data.ok === true` e `data.inconsistencia_id` válido; qualquer falha lança `ErroAuditoriaFinanceira` sem liberar reserva, sem consolidar, sem disparar segundo Pix e sem entrar em recursão.
    - Falhas secundárias ao executar `marcar_pagamento_reconciliacao_pendente` em `enviarPix` não são mais engolidas: o servidor propaga `ErroReconciliacaoPendente` (preservando erro original e erro secundário), mantendo a reserva ativa, sem debitar e sem disparar novo `POST`.
12. **Webhooks atrasados de tentativas Pix antigas/encerradas após rotação:**
    - Eventos atrasados (intermediários `TRANSFER_CREATED`/`TRANSFER_PENDING`/`TRANSFER_IN_BANK_PROCESSING`/`TRANSFER_BLOCKED` e terminais `TRANSFER_DONE`/`TRANSFER_FAILED`/`TRANSFER_CANCELLED`/`TRANSFER_REVERSED`) referentes a um TXID arquivado (`ativa = false`) são rejeitados tanto no backend quanto no PostgreSQL (`txid_tentativa_encerrada`), mesmo na janela pós-rotação em que `pagamentos.txid_parceiro` está temporariamente nulo — sem alterar a Tentativa #2, sem tocar na reserva ativa, sem gerar débito/crédito indevido, com auditoria persistente e encerramento do lease em `revisao_manual`.
13. **Processo de revisão manual:**
    - Somente após auditoria humana contra o extrato oficial do Asaas (conferindo ID, `externalReference`, status definitivo e valor exato) o operador deve acionar **Verificar no Asaas** (`reconciliarPagamentoPix`) ou executar o procedimento da Seção 8 (sem `DELETE`).

---

## 3. Matriz de Rastreabilidade Completa (ACH-01 a ACH-11 + Pós-Auditoria + Rodada Final)

| ID / Etapa | Risco Mitigado | Arquivos de Código | Funções / RPCs | Migration | Cobertura de Testes |
| --- | --- | --- | --- | --- | --- |
| **ACH-01** | Liquidação não transacional / duplicada de fatura SaaS ou Pix | `src/lib/webhook-asaas.server.ts`, `src/lib/cobranca.functions.ts`, `src/lib/pagamentos.server.ts` | `liquidar_fatura_plataforma_asaas`, `efetivar_pagamento_pix_db` | `20261105130000`, `20261209120000`, `20261209150000`, `20261209180000` | `webhook-asaas.server.test.ts`, `financial-postgres.integration.test.ts` |
| **ACH-02** | Crédito duplicado de funding por corrida de webhook/sync | `src/lib/webhook-asaas.server.ts`, `src/lib/financeiro.functions.ts` | `liquidar_cobranca_funding_asaas(text, numeric, text)` + `idx_movimentos_cobranca_credito` | `20261209120000`, `20261209150000`, `20261209180000` | `financial-postgres.integration.test.ts`, `webhook-asaas.server.test.ts` |
| **ACH-03 / P0** | Confiança em payload, `externalReference` ausente/divergente ou ID remoto divergente | `src/lib/webhook-asaas.server.ts`, `src/lib/financeiro.functions.ts`, `src/lib/asaas.server.ts` | Validação exata de `id`, `externalReference` obrigatória, status e centavos + `registrar_divergencia_financeira` | `20261209180000` | `webhook-asaas.server.test.ts`, `financial-postgres.integration.test.ts`, `pagamentos.server.test.ts` |
| **ACH-04** | Fallback parcial sem transação em falha de RPC | `src/lib/webhook-asaas.server.ts`, `src/lib/cobranca.functions.ts` | Remoção integral de fallback manual em faturas SaaS e cobranças | `20261209120000` | `webhook-asaas.server.test.ts` |
| **ACH-05** | Regressão de estado terminal por evento fora de ordem | `src/lib/webhook-asaas.server.ts`, `src/lib/pagamentos.server.ts` | `tg_validar_transicao_pagamento`, `tg_validar_transicao_cobranca`, `tg_validar_transicao_fatura_plataforma` | `20261209120000`, `20261209150000` | `financial-postgres.integration.test.ts`, `pagamentos.server.test.ts`, `webhook-asaas.server.test.ts` |
| **ACH-06** | Bypass de assinatura de webhook ou reutilização de `ASAAS_API_KEY` | `src/lib/webhook-asaas.server.ts` | `validarTokenWebhookAsaas` (timing-safe, bloqueia igualdade com `ASAAS_API_KEY`) | — | `webhook-asaas.server.test.ts` |
| **ACH-07** | Corrida de idempotência / perda de lease / loops em divergências | `src/lib/webhook-asaas.server.ts`, `src/lib/webhook-idempotencia.ts` | `adquirir_lease_webhook`, `concluir_lease_webhook` (`revisao_manual`, `service_role`) | `20261209120000`, `20261209180000` | `financial-postgres.integration.test.ts`, `webhook-asaas.server.test.ts`, `webhook-idempotencia.test.ts` |
| **ACH-08** | Aprovação de cobrança ainda `PENDING` / não paga no gateway | `src/lib/webhook-asaas.server.ts`, `src/lib/financeiro.functions.ts` | Consulta ativa na API oficial Asaas antes de acionar `service_role` | `20261209150000`, `20261209180000` | `webhook-asaas.server.test.ts` |
| **ACH-09 / P1** | Estorno duplicado, falha tratada como estorno ou estorno com identidade divergente | `src/lib/webhook-asaas.server.ts`, `src/lib/pagamentos.server.ts` | `reverter_transferencia_pagamento_pix(uuid, text, text, text, text, text, text)` + `idx_movimentos_saldo_pagamento_estorno_unique` | `20261209120000`, `20261209150000`, `20261209180000` | `financial-postgres.integration.test.ts`, `webhook-asaas.server.test.ts`, `pagamentos.server.test.ts` |
| **ACH-10** | Engolir erros de persistência retornando HTTP 200 ao Asaas | `src/lib/webhook-asaas.server.ts` | `exigirSemErro`, propagação de HTTP 500 em falhas transitórias | `20261209120000` | `webhook-asaas.server.test.ts` |
| **ACH-11 / P1** | Envio duplicado de Pix, falha silenciosa ao persistir txid ou liberação indevida de reserva | `src/lib/pagamentos.server.ts`, `src/lib/asaas.server.ts` | `registrar_txid_pagamento_pix`, `marcar_pagamento_reconciliacao_pendente`, `buscarTransferenciaConfirmadaNoAsaas`, `monitorar_reservas_saldo_antigas` | `20261209120000`, `20261209150000`, `20261209180000` | `pagamentos.server.test.ts`, `financial-postgres.integration.test.ts` |
| **Etapa 1** | Chamada direta de RPCs de liquidação ou DML direto por `authenticated`/`anon` | `src/lib/financeiro.functions.ts`, `src/lib/saldo.functions.ts`, `src/lib/pagamentos.server.ts` | `REVOKE ALL` / `GRANT EXECUTE` explícitos + remoção de políticas amplas e `REVOKE` de DML | `20261209150000`, `20261209180000` | `financial-postgres.integration.test.ts` |
| **Etapa 3 / P1** | Gasto duplo entre pagamentos distintos e liberação prematura de reserva | `src/lib/pagamentos.server.ts` | `public.reservas_saldo`, lock determinístico por agência, reserva preservada em `processando`/`aguardando_aprovacao` | `20261209150000`, `20261209180000` | `financial-postgres.integration.test.ts`, `pagamentos.server.test.ts` |
| **Etapa 4 / P1** | Consolidação sem valor confirmado ou corrida webhook vs síncrono | `src/lib/webhook-asaas.server.ts`, `src/lib/pagamentos.server.ts` | `efetivar_pagamento_pix_db` (sem `DEFAULT NULL` em `_valor_confirmado_centavos`, obrigatório para `executado`) | `20261209150000`, `20261209180000`, `20261209210000` | `financial-postgres.integration.test.ts`, `webhook-asaas.server.test.ts` |
| **Parte 1 (P0)** | Envio síncrono de Pix consolidando apenas com resposta do POST sem validar identidade oficial via GET | `src/lib/pagamentos.server.ts`, `src/lib/asaas.server.ts` | `enviarPix` → `registrar_txid_pagamento_pix` → `obterTransferenciaAsaas` (`GET /v3/transfers/{id}`) → `efetivar_pagamento_pix_db` | `20261209210000` | `pagamentos.server.test.ts` |
| **Parte 2 (P1)** | Confirmação frouxa de fatura SaaS, busca ambígua/truncada ou sobrecarga legada de 3 argumentos | `src/lib/cobranca.functions.ts`, `src/lib/asaas.server.ts`, `src/lib/webhook-asaas.server.ts` | `buscarCobrancaPorReferencia` (`limit=10`), `validarCobrancaAsaasParaFatura`, `liquidar_fatura_plataforma_asaas(uuid, text, numeric, text)`, `conciliar_fatura_plataforma_manual` | `20261209210000` | `cobranca.functions.test.ts`, `webhook-asaas.server.test.ts`, `financial-postgres.integration.test.ts` |
| **Parte 3 (P1)** | Sobrescrita silenciosa de TXID ou reenvio automático indevido sem histórico de tentativas | `src/lib/pagamentos.server.ts`, `src/lib/webhook-asaas.server.ts` | `public.tentativas_transferencia_pix`, `registrar_txid_pagamento_pix`, `atualizar_status_tentativa_pagamento_pix`, `rotacionar_tentativa_pagamento_pix`, `marcar_pagamento_reconciliacao_pendente` | `20261209210000` | `pagamentos.server.test.ts`, `webhook-asaas.server.test.ts`, `financial-postgres.integration.test.ts` |
| **Parte 4 (P1)** | Falha silenciosa ao gravar divergência financeira em auditoria | `src/lib/pagamentos.server.ts`, `src/lib/cobranca.functions.ts`, `src/lib/webhook-asaas.server.ts` | `ErroAuditoriaFinanceira`, validação explícita de `ok === true` + `inconsistencia_id` em `registrar_divergencia_financeira` | `20261209180000`, `20261209210000` | `pagamentos.server.test.ts`, `cobranca.functions.test.ts`, `webhook-asaas.server.test.ts` |
| **Retenção/Estados (P1/P2)** | Conciliação manual implícita/justificativa padrão, `ON DELETE CASCADE` apagando histórico Pix, divergência de status Asaas, falha silenciosa ao marcar reconciliação e webhooks atrasados de tentativa encerrada | `src/lib/cobranca.functions.ts`, `src/lib/asaas.server.ts`, `src/lib/pagamentos.server.ts`, `src/lib/webhook-asaas.server.ts` | `conciliacaoManual === true` + justificativa `5..500`, `ON DELETE RESTRICT` + trigger `BEFORE DELETE`, `efetivar_pagamento_pix_db` (10 args), `ErroReconciliacaoPendente`, guarda `txid_tentativa_encerrada` | `20261209230000` | `cobranca.functions.test.ts`, `pagamentos.server.test.ts`, `webhook-asaas.server.test.ts`, `financial-postgres.integration.test.ts` |
| **Alinhamento Oficial Asaas v3** | Ausência do status `BLOCKED`, ausência de tratamento para `TRANSFER_CREATED`/`TRANSFER_PENDING`/`TRANSFER_IN_BANK_PROCESSING`/`TRANSFER_BLOCKED`, mistura de status oficiais com legado/`UNKNOWN`, regressões tardias `BANK_PROCESSING` → `PENDING` e eventos desconhecidos sem auditoria | `src/lib/asaas.server.ts`, `src/lib/pagamentos.server.ts`, `src/lib/webhook-asaas.server.ts` | `STATUS_TRANSFERENCIA_OFICIAL_ASAAS` (7), `STATUS_TRANSFERENCIA_COMPATIBILIDADE_ASAAS`, `STATUS_TENTATIVA_INTERNO_DESCONHECIDO`, `EVENTOS_WEBHOOK_TRANSFERENCIA_OFICIAL_ASAAS` (7), `classificarStatusTransferenciaAsaas`, tratamento de eventos intermediários e desconhecidos, CHECK único com `BLOCKED` e monotonicidade em `efetivar_pagamento_pix_db`/`atualizar_status_tentativa_pagamento_pix` | `20261209235000` | `pagamentos.server.test.ts`, `webhook-asaas.server.test.ts`, `financial-postgres.integration.test.ts` |

---

## 4. Inventário Exato de Permissões das RPCs Financeiras

Todas as funções abaixo possuem `REVOKE ALL ON FUNCTION ... FROM PUBLIC, anon, authenticated` explícito nas migrations `20261209150000`, `20261209180000`, `20261209210000`, `20261209230000` e `20261209235000` e verificação interna de role (`auth.role()`) / identidade (`auth.uid()`):

| Função PostgreSQL (Assinatura Exata) | Roles com `EXECUTE` | Validação Interna de Segurança | Finalidade |
| --- | --- | --- | --- |
| `public.liquidar_cobranca_funding_asaas(text, numeric, text)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'`, `_referencia_externa` não nula/vazia === `cobrancas.id`, `parceiro_cobranca_id` exato e centavos exatos | Liquidar cobrança de funding confirmada no Asaas e creditar `movimentos_saldo` |
| `public.liquidar_fatura_plataforma_asaas(uuid, text, numeric, text)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'`, `_parceiro_id` exato, `_referencia_externa` não nula/vazia === `fatura.id` e valor exato em centavos (overload legado de 3 args removido) | Liquidar fatura SaaS (Billing V2) via Asaas e ativar/renovar assinatura |
| `public.conciliar_fatura_plataforma_manual(uuid, uuid, text, numeric, text)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'`, `_ator_id` com papel `admin_master` ativo via `public.tem_papel_plataforma`, `_justificativa` entre `5` e `500` chars após `trim` e valor exato em centavos | Conciliação manual explícita e auditada de fatura SaaS por administrador da plataforma (separada da liquidação Asaas) |
| `public.efetivar_pagamento_pix_db(uuid, uuid, text, text, timestamptz, text, text, text, bigint, text)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'`, `_status_oficial_asaas` válido (incl. `BLOCKED`) e coerente (`BLOCKED` somente com `processando`, jamais `executado`); `_valor_confirmado_centavos` obrigatório para `executado`; bloqueia `txid_tentativa_encerrada`; impõe monotonicidade (`DONE`/`falhou`/`estornado` nunca regredem e `BANK_PROCESSING`/`BLOCKED` não regredem para `PENDING`/`SCHEDULED`); preserva reserva e 0 débitos em intermediários (assinatura única de 10 args) | Consolidação unificada e persistência de estados intermediários/finais de Pix (síncrono pós-GET, reconciliação e webhooks oficiais `TRANSFER_*`) |
| `public.registrar_txid_pagamento_pix(uuid, text)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'`; registra tentativa em `tentativas_transferencia_pix` e bloqueia sobrescrita de `txid` conflitante ou duplicado em outro pagamento com auditoria persistente | Persistir `txid_parceiro` imediatamente após resposta do Asaas com confirmação do banco |
| `public.atualizar_status_tentativa_pagamento_pix(uuid, text, text, text)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'`; aceita `BLOCKED`, rejeita status não suportados e nomes de eventos, bloqueia tentativa encerrada (`txid_tentativa_encerrada`) e impede regressão de `DONE`/`CONFIRMED` ou `BANK_PROCESSING`/`BLOCKED` → `PENDING`/`SCHEDULED` | Atualizar o status oficial e timestamp de consulta de uma tentativa de transferência Pix |
| `public.rotacionar_tentativa_pagamento_pix(uuid, text, text, text, bigint, text)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'`; só encerra a tentativa anterior e abre nova tentativa se o status oficial confirmado for `FAILED` ou `CANCELLED` com `_referencia_externa === _pagamento_id` e valor exato; bloqueia `BLOCKED`/`PENDING`/`SCHEDULED`/`BANK_PROCESSING`/`2FA`/`REVERSED`/`REFUNDED` | Rotacionar tentativa Pix de forma auditável e controlada exclusivamente após falha definitiva oficial |
| `public.reverter_transferencia_pagamento_pix(uuid, text, text, text, text, text, text)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'`, `_txid_confirmado`, `_referencia_externa === _pagamento_id`, bloqueio contra tentativa encerrada (`txid_tentativa_encerrada`), compatibilidade estrita `estornado` ↔ `REVERSED`/`REFUNDED` e `falhou` ↔ `FAILED`/`CANCELLED` (rejeitando `BLOCKED`); atualiza `tentativas_transferencia_pix` | Reverter/estornar transferência Pix com estorno único igual ao débito original |
| `public.marcar_pagamento_reconciliacao_pendente(uuid, text, text)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'`; mantém reserva ativa, preserva `txid_parceiro` e rejeita com auditoria qualquer sobrescrita de `txid_parceiro` ou reatribuição de TXID de tentativa encerrada (`txid_tentativa_encerrada`) | Proteger pagamento em `reconciliacao_pendente` em timeout/5xx ou divergência sem corromper TXID |
| `public.liberar_reserva_pagamento_pix(uuid, text, text)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'`; só libera para `'falhou'` ou `'pendente'` se não houver débito (e sem `txid` para `'pendente'`) | Liberar reserva após rejeição 4xx confirmada ou ausência comprovada por varredura completa no Asaas |
| `public.registrar_divergencia_financeira(text, text, text, jsonb, uuid, text)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'` | Gravar divergência idempotente em `auditoria_inconsistencias_financeiras` e `logs_auditoria` |
| `public.monitorar_reservas_saldo_antigas(integer)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'`; jamais altera status de reserva | Detectar reservas ativas prolongadas e emitir alertas auditáveis |
| `public.adquirir_lease_webhook(text, text, jsonb, integer, integer, text)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'`; trata `processado` e `revisao_manual` como encerrados | Controle de concorrência e idempotência por lease de webhooks |
| `public.concluir_lease_webhook(text, uuid, text, text)` | **Somente `service_role`** | Exige `auth.role() = 'service_role'`; aceita `processado`, `falhou`, `revisao_manual` | Conclusão/falha/revisão manual do lease validando posse do `lease_token` |
| `public.iniciar_processamento_pagamento_pix(uuid)` | **`authenticated`, `service_role`** | Rejeita `anon` e `auth.uid() IS NULL` (exceto `service_role`); valida vínculo ativo + capacidade financeira; lock por agência + reserva atômica | Autorizar início do Pix e reservar saldo atomicamente antes da chamada ao Asaas |
| `public.saldo_empresa(uuid)` | **`authenticated`, `service_role`** | Isolamento por tenant para `authenticated`; desconta `reservas_saldo` ativas | Retornar saldo **disponível** (contábil menos reservas ativas) |
| `public.saldo_contabil_empresa(uuid)` | **`authenticated`, `service_role`** | Mesma regra de tenant/role de `saldo_empresa` | Retornar saldo **contábil** bruto (`movimentos_saldo`) |

### Verificação SQL de permissões e overloads de funções em staging

```sql
SELECT
  p.proname AS funcao,
  pg_get_function_identity_arguments(p.oid) AS assinatura,
  has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
  has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_exec
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'liquidar_cobranca_funding_asaas',
    'liquidar_fatura_plataforma_asaas',
    'conciliar_fatura_plataforma_manual',
    'efetivar_pagamento_pix_db',
    'registrar_txid_pagamento_pix',
    'atualizar_status_tentativa_pagamento_pix',
    'rotacionar_tentativa_pagamento_pix',
    'reverter_transferencia_pagamento_pix',
    'marcar_pagamento_reconciliacao_pendente',
    'liberar_reserva_pagamento_pix',
    'registrar_divergencia_financeira',
    'monitorar_reservas_saldo_antigas',
    'adquirir_lease_webhook',
    'concluir_lease_webhook',
    'iniciar_processamento_pagamento_pix',
    'saldo_empresa',
    'saldo_contabil_empresa'
  )
ORDER BY p.proname, assinatura;
```

**Critério esperado:**
- Exatamente **1 assinatura** por função (nenhum overload antigo de 3 args em `liquidar_fatura_plataforma_asaas`, 4 args em `reverter_transferencia_pagamento_pix` ou 8/9 args em `efetivar_pagamento_pix_db` — somente 10 args com `_status_oficial_asaas text`).
- `public_exec = false` e `anon_exec = false` em 100% das linhas.
- `auth_exec = false` em todas as **14** funções restritas a `service_role`; `auth_exec = true` apenas em `iniciar_processamento_pagamento_pix`, `saldo_empresa` e `saldo_contabil_empresa`.

---

## 5. Inventário de RLS e Privilégios SQL (`GRANT` / `REVOKE`) por Tabela

| Tabela | RLS Ativa | `anon` | `authenticated` | `service_role` | Políticas Ativas para `authenticated` |
| --- | --- | --- | --- | --- | --- |
| `public.movimentos_saldo` | Sim | Nenhum | `SELECT` apenas | Completo | `movimentos_leitura` (somente leitura por empresa/equipe; escrita direta revogada) |
| `public.pagamentos` | Sim | Nenhum | `SELECT` apenas | Completo | `pagamentos_leitura` (escrita direta revogada) |
| `public.cobrancas` | Sim | Nenhum | `SELECT` apenas | Completo | `cobrancas_leitura` (escrita direta revogada) |
| `public.fundings` | Sim | Nenhum | `SELECT` apenas | Completo | `fundings_leitura` (escrita direta revogada) |
| `public.taxas_plataforma` | Sim | Nenhum | `SELECT` apenas | Completo | `taxas_leitura` (escrita direta revogada) |
| `public.faturas_plataforma` | Sim | Nenhum | `SELECT` apenas | Completo | `faturas_leitura` (escrita direta revogada) |
| `public.reservas_saldo` | Sim | Nenhum | `SELECT` apenas | Completo | `reservas_saldo_leitura` (somente leitura por empresa/equipe) |
| `public.tentativas_transferencia_pix` | Sim | Nenhum | `SELECT` apenas | `SELECT, INSERT, UPDATE` (**sem `DELETE`** + trigger `BEFORE DELETE` + FKs `ON DELETE RESTRICT`) | `tentativas_transferencia_pix_leitura` (somente leitura por empresa/equipe; exclusão física proibida em todas as camadas) |
| `public.webhook_eventos` | Sim | Nenhum | Nenhum | Completo | Nenhuma (acesso exclusivo `service_role`) |
| `public.auditoria_inconsistencias_financeiras` | Sim | Nenhum | `SELECT` apenas (`admin_master`) | Completo | `auditoria_inconsistencias_master_leitura` (escrita exclusiva `service_role`) |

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
    'tentativas_transferencia_pix', 'webhook_eventos',
    'auditoria_inconsistencias_financeiras'
  )
  AND grantee IN ('anon', 'authenticated', 'PUBLIC')
GROUP BY table_name, grantee
ORDER BY table_name, grantee;

SELECT tablename, policyname, cmd, roles
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN (
    'movimentos_saldo', 'pagamentos', 'cobrancas', 'fundings',
    'taxas_plataforma', 'faturas_plataforma', 'reservas_saldo',
    'tentativas_transferencia_pix'
  )
ORDER BY tablename, policyname;
```

**Critério esperado:** zero ocorrências de `INSERT`, `UPDATE`, `DELETE` ou `TRUNCATE` para `PUBLIC`, `anon` ou `authenticated`, e apenas políticas `cmd = 'SELECT'` nas 8 tabelas financeiras.

---

## 6. Variáveis de Ambiente Obrigatórias (QA-032 & ACH-06)

- `ASAAS_API_KEY`: chave exclusiva do ambiente (`hmlg`/`sandbox` em homologação; bloqueada se `ASAAS_AMBIENTE=producao`). **Nunca** com prefixo `VITE_`.
- `ASAAS_WEBHOOK_TOKEN`: segredo independente de alta entropia, **obrigatoriamente diferente** de `ASAAS_API_KEY`.
- `ASAAS_AMBIENTE`: `sandbox` em homologação, `producao` em produção.
- `SUPABASE_SERVICE_ROLE_KEY`: presente exclusivamente no servidor (nunca em `VITE_*`, nunca em bundle cliente).

---

## 7. Roteiros de Testes Reais em Homologação (Staging + Asaas Sandbox)

### 7.1 Concorrência por Agência — Pagamentos Distintos (Etapa 3)

Com saldo disponível de **R$ 100,00** e dois pagamentos distintos pendentes (`PAG_A = R$ 70,00`, `PAG_B = R$ 70,00`):

```bash
curl -s -X POST "https://<STAGING_URL>/api/..." -H "Cookie: $COOKIE_AUTH" \
  -H "Content-Type: application/json" -d "{\"pagamentoId\":\"$PAG_A\"}" &
curl -s -X POST "https://<STAGING_URL>/api/..." -H "Cookie: $COOKIE_AUTH" \
  -H "Content-Type: application/json" -d "{\"pagamentoId\":\"$PAG_B\"}" &
wait
```

**Critério:** exatamente 1 reserva criada, o segundo falha por saldo insuficiente e `saldo_empresa` permanece `30.00` (enquanto `processando`, a reserva fica `ativa`; após `TRANSFER_DONE`, a reserva vira `consolidada` com 1 débito em `movimentos_saldo`).

### 7.2 Corrida de 20 Disparos Paralelos para o Mesmo Pagamento e 20 Webhooks Simultâneos

```bash
# 20 disparos paralelos de Pix
seq 1 20 | xargs -I{} -P 20 curl -s -o /dev/null -w "%{http_code}\n" \
  -X POST "https://<STAGING_URL>/api/..." \
  -H "Cookie: $COOKIE_AUTH" \
  -H "Content-Type: application/json" \
  -d "{\"pagamentoId\":\"$PAGAMENTO_ID\"}"

# 20 webhooks simultâneos de cobrança paga
PAYLOAD='{"id":"evt_race_test_001","event":"PAYMENT_RECEIVED","payment":{"id":"pay_sandbox_123","value":100.00}}'
seq 1 20 | xargs -I{} -P 20 curl -s -o /dev/null -w "%{http_code}\n" \
  -X POST "https://<STAGING_URL>/api/public/webhooks/asaas" \
  -H "Content-Type: application/json" \
  -H "asaas-access-token: $ASAAS_WEBHOOK_TOKEN" \
  -d "$PAYLOAD"
```

**Critério:** exatamente 1 transferência/débito e 1 crédito único em `movimentos_saldo`.

### 7.3 Manipulação Direta via Supabase REST/RPC (Etapa 1)

Com JWT real de usuário **autenticado com permissão financeira** contra o PostgREST de staging:

```bash
# 1. Tentar liquidar funding diretamente
curl -i -X POST "$SUPABASE_URL/rest/v1/rpc/liquidar_cobranca_funding_asaas" \
  -H "apikey: $SUPABASE_ANON_KEY" -H "Authorization: Bearer $USER_FINANCEIRO_JWT" \
  -H "Content-Type: application/json" \
  -d '{"_parceiro_cobranca_id":"pay_forjado","_valor_confirmado":99999.00,"_referencia_externa":"00000000-0000-0000-0000-000000000001"}'

# 2. Tentar consolidar Pix diretamente
curl -i -X POST "$SUPABASE_URL/rest/v1/rpc/efetivar_pagamento_pix_db" \
  -H "apikey: $SUPABASE_ANON_KEY" -H "Authorization: Bearer $USER_FINANCEIRO_JWT" \
  -H "Content-Type: application/json" \
  -d "{\"_pagamento_id\":\"$PAG_ID\",\"_empresa_id\":\"$EMPRESA_ID\",\"_status_final\":\"executado\",\"_txid\":\"tr_fake\",\"_executado_em\":\"2026-12-09T12:00:00Z\",\"_erro\":null,\"_chave_pix\":\"a@b.com\",\"_descricao_debito\":\"forjado\",\"_valor_confirmado_centavos\":1000,\"_status_oficial_asaas\":\"DONE\"}"

# 3. Tentar forjar estorno diretamente
curl -i -X POST "$SUPABASE_URL/rest/v1/rpc/reverter_transferencia_pagamento_pix" \
  -H "apikey: $SUPABASE_ANON_KEY" -H "Authorization: Bearer $USER_FINANCEIRO_JWT" \
  -H "Content-Type: application/json" \
  -d "{\"_pagamento_id\":\"$PAG_ID\",\"_status_final\":\"estornado\",\"_motivo\":\"forjado\",\"_descricao_credito\":\"forjado\",\"_txid_confirmado\":\"tr_fake\",\"_referencia_externa\":\"$PAG_ID\",\"_status_oficial_asaas\":\"REVERSED\"}"

# 4. Tentar inserir crédito diretamente em movimentos_saldo
curl -i -X POST "$SUPABASE_URL/rest/v1/movimentos_saldo" \
  -H "apikey: $SUPABASE_ANON_KEY" -H "Authorization: Bearer $USER_FINANCEIRO_JWT" \
  -H "Content-Type: application/json" \
  -d "{\"empresa_id\":\"$EMPRESA_ID\",\"tipo\":\"credito\",\"valor\":50000,\"descricao\":\"injetado\"}"
```

**Critério:** todas retornam HTTP **401/403** (`42501 permission denied`), com 0 linhas afetadas.

### 7.4 Validação de Identidade e Divergências no Asaas Sandbox (Rodada Final)

1. Enviar `TRANSFER_DONE` com `externalReference` ausente/vazia ou apontando para outro pagamento → confirmar que `pagamentos.status` entra/permanece em `reconciliacao_pendente`, 0 débitos criados, reserva mantida ativa, `webhook_eventos.status = 'revisao_manual'` e ocorrência registrada em `auditoria_inconsistencias_financeiras`.
2. Reenviar o mesmo evento divergente → confirmar retorno idempotente sem loop infinito nem alteração de saldo.
3. Executar `SELECT public.monitorar_reservas_saldo_antigas(30)` (como `service_role`) sobre reserva ativa antiga → confirmar geração de alerta em `auditoria_inconsistencias_financeiras` com `reservas_liberadas = 0`.
4. Isolamento multi-tenant entre 2 organizações reais (`Empresa A` vs `Empresa B`): 0 linhas vazadas via RLS (inclusive em `tentativas_transferencia_pix`) e rejeição em todas as server functions cross-tenant.

### 7.5 Fluxo Síncrono POST → GET, Faturas SaaS, Histórico/Rotação de TXID e Auditoria Obrigatória (Rodada de Integridade Asaas)

1. **Envio síncrono Pix (Parte 1 — P0):** disparar um Pix real no Asaas Sandbox e inspecionar os logs/banco confirmando que após `POST /v3/transfers`, o `txid_parceiro` foi gravado em `pagamentos` e `tentativas_transferencia_pix` e validado via `GET /v3/transfers/{id}` antes de qualquer consolidação. Simular divergência/falha no GET em homologação → 0 débitos, reserva mantida ativa, `reconciliacao_pendente` e divergência registrada em `auditoria_inconsistencias_financeiras`.
2. **Fatura SaaS via Asaas + conciliação manual segregada (Parte 2 — P1):**
   - Confirmar fatura SaaS paga no Asaas Sandbox via `confirmarPagamentoFaturaPlano` e via webhook `PAYMENT_RECEIVED` → assinatura ativada com exatamente 1 liquidação.
   - Tentar acionar `conciliar_fatura_plataforma_manual` ou `liquidar_fatura_plataforma_asaas` diretamente com JWT de usuário comum/admin de agência → rejeição `42501 permission denied`.
   - Executar conciliação manual autenticada como `admin_master` com justificativa válida → fatura liquidada com trilha própria em `logs_auditoria` (`conciliacao_manual_fatura_plataforma`), sem chamar `liquidar_fatura_plataforma_asaas`.
3. **Histórico de tentativas e rotação controlada de TXID (Parte 3 — P1):**
   - Confirmar que após tentativa falha (`FAILED` ou `CANCELLED` confirmada no Asaas), o reenvio rotaciona para `numero_tentativa = 2` preservando a tentativa 1 inativa em `tentativas_transferencia_pix`.
   - Confirmar que tentativa com status oficial `PENDING`, `REVERSED` ou `REFUNDED` bloqueia reenvio automático e preserva a tentativa anterior intacta.
   - Confirmar que `marcar_pagamento_reconciliacao_pendente` rejeita sobrescrita de `txid_parceiro` existente por outro TXID e grava auditoria de conflito.
4. **Falha de auditoria obrigatória e falha ao marcar reconciliação (Parte 4 + Rodada de Retenção — P1/P2):** validar que falha ao gravar `registrar_divergencia_financeira` interrompe com `ErroAuditoriaFinanceira`, e que falha secundária em `marcar_pagamento_reconciliacao_pendente` durante `enviarPix` propaga `ErroReconciliacaoPendente` preservando erro original + secundário, sem liberar reserva, sem consolidar e sem disparar segundo Pix.
5. **Retenção permanente, status unificados e webhooks atrasados de tentativa encerrada (Rodada de Retenção — Seções 2, 3, 4 e 6):**
   - Confirmar que `confirmarPagamentoFaturaPlano` sem `conciliacaoManual: true` sempre usa fluxo Asaas (mesmo para `admin_master`) e que `conciliacaoManual: true` exige `justificativa` explícita de `5..500` chars (sem texto padrão).
   - Confirmar em staging que `DELETE FROM public.pagamentos` / `DELETE FROM public.empresas` com tentativas Pix falha com `23503` (`ON DELETE RESTRICT`) e que `DELETE FROM public.tentativas_transferencia_pix` é bloqueado por privilégios e trigger.
   - Confirmar preservação literal de `BANK_PROCESSING`, `IN_PROCESSING`, `SCHEDULED`, `AWAITING_CRITICAL_ACTION_AUTHORIZATION` e `CONFIRMED` em `tentativas_transferencia_pix.status_transferencia`.
   - Confirmar que webhooks atrasados (`TRANSFER_DONE`, `TRANSFER_FAILED`, `TRANSFER_CANCELLED`, `TRANSFER_REVERSED`) da Tentativa #1 após rotação para Tentativa #2 não alteram `txid_parceiro`, reserva ou razão contábil, gravam auditoria e encerram o lease como `revisao_manual`.

### 7.6 Homologação no Asaas Sandbox — Eventos Intermediários, `BLOCKED` e Eventos Fora de Ordem (Rodada Corretiva)

1. **Configuração de eventos no painel Asaas Sandbox:** habilitar todos os 7 eventos oficiais de transferência (`TRANSFER_CREATED`, `TRANSFER_PENDING`, `TRANSFER_IN_BANK_PROCESSING`, `TRANSFER_BLOCKED`, `TRANSFER_DONE`, `TRANSFER_FAILED`, `TRANSFER_CANCELLED`) apontando para `https://<STAGING_URL>/api/public/webhooks/asaas` com `asaas-access-token: $ASAAS_WEBHOOK_TOKEN`.
2. **Fluxo nominal completo com eventos intermediários:** disparar uma transferência Pix em Sandbox e validar nos logs/PostgreSQL que `TRANSFER_CREATED` / `TRANSFER_PENDING` / `TRANSFER_IN_BANK_PROCESSING` consultaram `GET /v3/transfers/{id}`, atualizaram `tentativas_transferencia_pix.status_transferencia` (`PENDING` → `BANK_PROCESSING`), mantiveram 0 débitos e reserva `ativa`, e encerraram `webhook_eventos.status = 'processado'` somente após persistência; por fim, `TRANSFER_DONE` consolidou 1 débito único e reserva `consolidada`.
3. **Fluxo `BLOCKED`:** simular/receber `TRANSFER_BLOCKED` com `GET /v3/transfers/{id}` retornando `status = 'BLOCKED'` → confirmar `pagamentos.status = 'processando'`, `tentativas_transferencia_pix.status_transferencia = 'BLOCKED'` (`ativa = true`, `concluida_em IS NULL`), 0 débitos/créditos/estornos, reserva `ativa`, bloqueio de rotação de TXID e bloqueio de novo `POST`; em seguida validar transição `BLOCKED → DONE` (ou `BLOCKED → FAILED`) conforme resolução oficial.
4. **Eventos fora de ordem e atrasados:**
   - Reenviar `TRANSFER_CREATED` e `TRANSFER_PENDING` após `BANK_PROCESSING` ou `BLOCKED` → confirmar que `status_transferencia` permanece `BANK_PROCESSING`/`BLOCKED` (sem apagar `pagamentos.erro` nem liberar reserva).
   - Reenviar `TRANSFER_CREATED`, `TRANSFER_PENDING`, `TRANSFER_IN_BANK_PROCESSING` e `TRANSFER_BLOCKED` após `TRANSFER_DONE` → confirmar que `pagamentos.status` permanece `executado`, `status_transferencia` permanece `DONE`, 0 novos débitos/estornos e reserva permanece `consolidada`.
   - Reenviar `TRANSFER_CREATED`/`TRANSFER_PENDING`/`TRANSFER_IN_BANK_PROCESSING`/`TRANSFER_BLOCKED` da Tentativa #1 após rotação para Tentativa #2 (tanto na janela `txid_parceiro IS NULL` quanto com Tentativa #2 ativa) → confirmar Tentativa #2 e reserva intactas, divergência em `auditoria_inconsistencias_financeiras` e lease em `revisao_manual`.
5. **Evento não reconhecido:** enviar um payload autenticado com `event = "TRANSFER_FUTURE_UNKNOWN"` → confirmar HTTP 200, 0 efeitos financeiros, registro em `auditoria_inconsistencias_financeiras` (`webhook_evento_nao_reconhecido`) e lease em `revisao_manual`.

#### Separação de Escopo das Evidências (Local vs Homologação Externa)

| Camada de Validação | Escopo Efetivamente Coberto | Substitui Homologação Externa? |
| --- | --- | --- |
| **Testes unitários locais** (`src/lib/webhook-asaas.server.test.ts`, `src/lib/pagamentos.server.test.ts`) | Matriz completa dos 4 eventos intermediários (`TRANSFER_CREATED`, `TRANSFER_PENDING`, `TRANSFER_IN_BANK_PROCESSING`, `TRANSFER_BLOCKED`): recebimento normal, duplicado (idempotência de lease), fora de ordem (`DONE`, `BANK_PROCESSING`, `BLOCKED`), tentativa antiga pós-rotação (ativa e janela `txid_parceiro = null`), divergência de identidade/valor, falha de persistência, perda de lease e preservação de estado/TXID. | **Não** |
| **Testes de integração PostgreSQL/PGlite** (`src/lib/financial-postgres.integration.test.ts`) | Execução real das 7 migrations SQL em PostgreSQL local (PGlite), incluindo `processarWebhookAsaasRequest` ponta a ponta com `TRANSFER_CREATED` atrasado sobre `BANK_PROCESSING`, `BLOCKED`, `DONE` e tentativa antiga pós-rotação contra as RPCs reais (`adquirir_lease_webhook`, `concluir_lease_webhook`, `efetivar_pagamento_pix_db`, `registrar_divergencia_financeira`), verificando tabela `pagamentos`, `tentativas_transferencia_pix`, `reservas_saldo`, `movimentos_saldo` e `webhook_eventos`. | **Não** |
| **Homologação real no Asaas Sandbox** *(etapa externa pendente)* | Envio real de transferências e recebimento real de webhooks assinados pelo Asaas Sandbox (roteiros 7.1–7.6). | **Obrigatória antes de produção** |
| **Validação no Supabase hospedado** *(etapa externa pendente)* | Aplicação e verificação das 7 migrations, RLS, ACLs, triggers e índices no projeto Supabase de staging/produção. | **Obrigatória antes de produção** |

---

## 8. Procedimento Auditável de Recuperação de Inconsistências Históricas (Sem `DELETE`)

Se `public.auditoria_inconsistencias_financeiras` contiver linhas com `resolvido = FALSE`:

1. **NUNCA execute `DELETE` nem `UPDATE` destrutivo em `public.movimentos_saldo` nem em `public.tentativas_transferencia_pix`.**
2. **Inspecione as ocorrências registradas:**
   ```sql
   SELECT id, tipo_inconsistencia, recurso_tipo, recurso_id, quantidade_registros, detalhes, detectado_em
   FROM public.auditoria_inconsistencias_financeiras
   WHERE resolvido = FALSE
   ORDER BY detectado_em ASC;
   ```
3. **Valide contra o extrato oficial do Asaas** (`GET /v3/payments/{id}` ou `GET /v3/transfers/{id}`) conferindo ID exato, `externalReference`, status e valor em centavos.
4. **Emita lançamento compensatório auditável** (somente via `service_role` em janela controlada):
   - Crédito excedente duplicado → inserir movimento compensatório `tipo = 'debito'` referenciando o ID da auditoria.
   - Pagamento `executado` sem débito → confirmar no Asaas e chamar `public.efetivar_pagamento_pix_db(...)` (10 args) com `_valor_confirmado_centavos` e `_status_oficial_asaas` oficiais.
5. **Encerre a pendência de auditoria:**
   ```sql
   UPDATE public.auditoria_inconsistencias_financeiras
   SET resolvido = TRUE,
       detalhes = detalhes || jsonb_build_object(
         'resolvido_em', now(),
         'observacoes', 'Saneado após conferência com extrato oficial Asaas'
       )
   WHERE id = '<AUDITORIA_ID>';
   ```

---

## 9. Plano de Rollback Seguro (`20261209150000`, `20261209180000`, `20261209210000`, `20261209230000` e `20261209235000`)

1. **Nunca execute `DROP TABLE public.reservas_saldo`, `DROP TABLE public.tentativas_transferencia_pix` nem `DROP TABLE public.auditoria_inconsistencias_financeiras`.**
2. **Nunca restaure `ON DELETE CASCADE` em `public.tentativas_transferencia_pix` nem remova o bloqueio de `DELETE` físico.**
3. **Rollback de aplicação:** realizar somente por commit de reversão (nunca `git push --force` nem reescrita de histórico).
4. **Nunca reabrir `GRANT EXECUTE` para `authenticated` ou `anon`** nas RPCs de liquidação, conciliação manual, estorno, persistência/rotação de txid, reconciliação ou lease de webhook.
5. **Auditar reservas ativas antes de qualquer manutenção:**
   ```sql
   SELECT r.id, r.pagamento_id, r.empresa_id, r.valor, r.criado_em, p.status AS status_pagamento, p.txid_parceiro
   FROM public.reservas_saldo r
   JOIN public.pagamentos p ON p.id = r.pagamento_id
   WHERE r.status = 'ativa'
   ORDER BY r.criado_em ASC;
   ```

---

## 10. Checklist de Liberação em Produção (32 Itens)

- [ ] Migrations `20261105130000`, `20261209120000`, `20261209150000`, `20261209180000`, `20261209210000`, `20261209230000` e `20261209235000` aplicadas em staging sem erros.
- [ ] `public.auditoria_inconsistencias_financeiras` auditada com 0 pendências (`resolvido = FALSE`).
- [ ] Consulta SQL da Seção 4 confirma zero overloads antigos (incluindo remoção do overload de 9 args de `efetivar_pagamento_pix_db`), `public_exec = false`, `anon_exec = false` e `auth_exec = false` nas **14** RPCs exclusivas de `service_role`.
- [ ] Consulta SQL da Seção 5 confirma zero privilégios `INSERT/UPDATE/DELETE` para `authenticated`/`anon` nas 8 tabelas financeiras e ausência de `DELETE` (inclusive para `service_role`) em `tentativas_transferencia_pix`.
- [ ] Consulta SQL da Seção 1 confirma exatamente 2 FKs `ON DELETE RESTRICT` (`confdeltype = 'r'`, zero `'c'`) em `tentativas_transferencia_pix`, trigger `tg_impedir_delete_tentativas_transferencia_pix` ativo e exatamente 1 constraint CHECK sobre `status_transferencia` contendo `BLOCKED`.
- [ ] `ASAAS_WEBHOOK_TOKEN` configurado com alta entropia e diferente de `ASAAS_API_KEY`.
- [ ] `ASAAS_AMBIENTE=producao` (ou `ASAAS_ENVIRONMENT=producao`, sem conflito) configurado explicitamente e validado com credencial oficial de produção (`$aact_prod_`).
- [ ] Isolamento fail-closed de ambiente Asaas (`src/lib/asaas.server.ts`, independente de `NODE_ENV`, sem override silencioso para produção) validado pelos testes de matriz completa (`src/lib/asaas.server.test.ts`).
- [ ] `SUPABASE_URL`, `SUPABASE_PROJECT_ID`, `SUPABASE_PUBLISHABLE_KEY` e `SUPABASE_SERVICE_ROLE_KEY` explicitamente configurados e coerentes para o projeto de destino (zero fallback silencioso para `DEFAULT_SUPABASE_URL` no servidor administrativo e em staging/produção).
- [ ] `npm run typecheck`, `npm run lint`, `npm run build` e `npm run scan:secrets` 100% aprovados.
- [ ] `npm run test` 100% verde (unitários + integração PostgreSQL real via PGlite rodando todas as 7 migrations do repositório, sem testes pulados).
- [ ] Teste 7.1 (concorrência de 2 pagamentos distintos excedendo saldo) validado em staging sem saldo negativo.
- [ ] Teste 7.2 (20 disparos no mesmo pagamento e 20 webhooks simultâneos) validado com 1 débito e 1 crédito únicos.
- [ ] Teste 7.3 (manipulação direta via PostgREST/RPC com JWT financeiro e anon) 100% bloqueado com `42501`.
- [ ] Envio síncrono de Pix validado com `POST` → `registrar_txid_pagamento_pix` → `GET /v3/transfers/{id}` obrigatório antes da consolidação.
- [ ] Identidade obrigatória validada em todos os 7 eventos oficiais de transferência (`TRANSFER_CREATED`, `TRANSFER_PENDING`, `TRANSFER_IN_BANK_PROCESSING`, `TRANSFER_BLOCKED`, `TRANSFER_DONE`, `TRANSFER_FAILED`, `TRANSFER_CANCELLED`) e legados (`externalReference` obrigatória, ID retornado === consultado, valor exato em centavos).
- [ ] Fluxo `BLOCKED` validado ponta a ponta: 0 débitos/créditos/estornos, reserva `ativa`, rotação de TXID bloqueada, sem novo disparo de Pix e transição posterior limpa `BLOCKED → DONE` e `BLOCKED → FAILED`.
- [ ] Monotonicidade de eventos fora de ordem validada (`DONE` não regride para `PENDING`/`BLOCKED`; `BANK_PROCESSING`/`BLOCKED` não regredem para `PENDING`/`SCHEDULED`; `falhou` não regride para intermediário).
- [ ] Eventos de webhook não reconhecidos validados com zero efeitos financeiros, auditoria persistente (`webhook_evento_nao_reconhecido`) e `revisao_manual` quando ligados a operação financeira.
- [ ] Referência externa obrigatória validada em funding (webhook + `sincronizarCobranca` + RPC).
- [ ] Faturas SaaS validadas com `liquidar_fatura_plataforma_asaas(uuid, text, numeric, text)` (sem overload legado de 3 args), busca `limit=10` bloqueando ambiguidade/truncamento, conciliação manual exigindo `conciliacaoManual === true` + justificativa explícita `5..500` chars (sem texto padrão) e restrita a `admin_master`.
- [ ] `efetivar_pagamento_pix_db` (10 args) rejeita `executado` sem `_valor_confirmado_centavos`, diferença de 1 centavo, status não suportados (incluindo nomes de eventos `TRANSFER_*`) e pares incoerentes entre status da aplicação e status oficial do Asaas (incluindo `executado` + `BLOCKED`).
- [ ] Preservação literal dos 7 status oficiais (`PENDING`, `SCHEDULED`, `BANK_PROCESSING`, `BLOCKED`, `DONE`, `CANCELLED`, `FAILED`) e da camada separada de segurança/compatibilidade validada em `tentativas_transferencia_pix` sem rebaixamento para `PENDING`.
- [ ] Preservação de reserva validada para `processando` (incluindo `BLOCKED`), `aguardando_aprovacao` e `reconciliacao_pendente`.
- [ ] Histórico `tentativas_transferencia_pix`, retenção permanente (`ON DELETE RESTRICT` + bloqueio de `DELETE`), rotação controlada apenas após `FAILED`/`CANCELLED` e proteção contra sobrescrita de `txid_parceiro` validados em staging.
- [ ] Webhooks atrasados (intermediários e terminais) de tentativa Pix antiga/encerrada após rotação validados sem sobrescrever Tentativa #2, sem liberar reserva, sem debitar/creditar indevidamente e encerrando lease como `revisao_manual`.
- [ ] Falha ao persistir `txid`, ao persistir auditoria (`ErroAuditoriaFinanceira`) ou ao marcar reconciliação (`ErroReconciliacaoPendente`) validada sem segundo disparo de Pix, sem liberar reserva e sem consolidação indevida.
- [ ] Monitoramento `monitorar_reservas_saldo_antigas` validado gerando alerta sem liberação automática.
- [ ] Isolamento multi-tenant entre 2 empresas reais verificado via RLS (incluindo `tentativas_transferencia_pix`) e server functions.
- [ ] Separação Billing V2 verificada (faturas SaaS separadas de funding/Pix, zero taxa percentual legada).
- [ ] Homologação real executada em Staging Supabase + Asaas Sandbox (nota: os testes automatizados em PGlite/Vitest validam código e PostgreSQL real localmente, mas **não substituem** a execução dos roteiros da Seção 7 em Staging + Asaas Sandbox antes de produção).
- [ ] Plano de rollback revisado (sem `DELETE` de histórico, sem restaurar `ON DELETE CASCADE`, sem `DROP` de `tentativas_transferencia_pix`/`reservas_saldo` e sem reescrita de histórico git).

---

## 11. Relatório de Execução — Auditoria Final e Homologação Financeira

- **Data e horário da última rodada:** `2026-12-10 11:51 PST` (`2026-12-10T19:51Z`).
- **Estado do repositório neste ambiente:** diretório `.git` ausente em `/app/applet`; branch `main`, SHA de commit e push remoto não puderam ser consultados nem executados a partir deste contêiner.
- **Stack validada localmente:** `Node.js v22.23.5`, `TypeScript 5.8.3`, `Vitest 5.0.3`, `Vite 8.4.2`, `rolldown 1.4.0`, `zod 4.6.7`, `@electric-sql/pglite 0.6.3`, `@supabase/supabase-js 2.112.3`.

### A. Testes locais

> **Nota de escopo:** os resultados abaixo comprovam integridade de código, build, lockfile, dependências, segurança estática e execução das migrations em PostgreSQL local (PGlite). **Não substituem** a homologação externa em Supabase Staging e Asaas Sandbox.

| Verificação local | Comando executado | Resultado |
| --- | --- | --- |
| Instalação limpa e determinística | `npm ci` | **APROVADO** (exit `0`; `package-lock.json` ressincronizado após correção de drift de `@electric-sql/pglite@0.6.3`) |
| Lint | `npm run lint` | **APROVADO** (`0` erros, `6` warnings pré-existentes de `react-refresh` em componentes UI) |
| TypeScript | `npm run typecheck` | **APROVADO** (`0` erros) |
| Build de produção | `npm run build` | **APROVADO** (`vite@8.4.2` + `rolldown@1.4.0`) |
| Suíte automatizada (inclui PGlite) | `npm run test` | **APROVADO** (**31/31 arquivos**, **283/283 testes aprovados**, `0` falhas, `0` ignorados) |
| Varredura de segredos/PII | `npm run scan:secrets` | **APROVADO** (`0` achados) |
| Auditoria de dependências | `npm audit` | **REDUZIDO DE 19 PARA 5** (`0` críticas, `1` alta client-side sem patch publicado, `4` moderadas dev-only) |

#### Endurecimentos de código e segurança validados localmente

1. **Isolamento Asaas (P0 — `src/lib/asaas.server.ts`, `src/lib/plataforma.functions.ts`):** validação fail-closed 100% independente de `NODE_ENV`, sem override silencioso para produção e executada antes do `fetch` (`src/lib/asaas.server.test.ts` — 16/16 aprovados).
2. **Isolamento Supabase no servidor (P1 — `src/integrations/supabase/config.ts`, `client.server.ts`, `auth-middleware.ts`, `authenticated.server.ts`, `public.server.ts`, `client.ts`):** proibição total de fallback silencioso para projeto padrão no servidor (`resolveSupabaseAdminConfig`) e em ambientes `staging`/`production`, rejeição de chaves administrativas no cliente público e verificação de coerência URL × JWT `ref` × `SUPABASE_PROJECT_ID` (`src/integrations/supabase/config.test.ts` — 13/13 aprovados).
3. **Autorização financeira e cron timing-safe (`src/lib/cobranca.functions.ts`, `src/routes/api/internal/processar-pagamentos.ts`):** `selecionarPlanoEmpresa` exige `financeiro.gerenciar`; `/api/internal/processar-pagamentos` usa `authenticateCronRequest` (SHA-256 + `timingSafeEqual`).
4. **Sanitização de filtros compostos PostgREST `.or()` (`src/lib/suporte.functions.ts`, `src/lib/webhook-asaas.server.ts`):**
   - `localizarEmpresasSuporte` remove metacaracteres de sintaxe PostgREST (`[,()%*\\'"\`]`) antes de montar o filtro `.or(...)`.
   - `PAYMENT_OVERDUE` em `src/lib/webhook-asaas.server.ts` valida `payment.id` contra `/^[a-zA-Z0-9_-]{1,120}$/` e `externalReference` contra formato estrito de UUID antes de montar `.or(...)`, evitando injeção de cláusulas de filtro e falhas `22P02` de cast UUID.
5. **Auditoria estática das 33 migrations SQL (`supabase/migrations/`):**
   - **42/42 tabelas** possuem `ENABLE ROW LEVEL SECURITY` (`0` tabelas sem RLS).
   - **0 funções `SECURITY DEFINER`** sem `SET search_path`.
   - As **7 migrations financeiras críticas** (`20261105130000` a `20261209235000`) executam integralmente em PostgreSQL local (PGlite), validando `service_role` exclusivo nas RPCs financeiras, `ON DELETE RESTRICT`, trigger `BEFORE DELETE` em `tentativas_transferencia_pix`, reserva de saldo e monotonicidade de status Pix (incluindo `BLOCKED` e eventos atrasados `TRANSFER_CREATED`).

#### Auditoria de dependências (`npm audit`) — Antes e Depois

- **Antes:** **19 vulnerabilidades** (`2` críticas, `6` altas, `11` moderadas) e `npm ci` quebrado por drift de `@electric-sql/pglite@0.6.3` no `package-lock.json`.
- **Correções controladas aplicadas (sem `npm audit fix --force`):**
  - Dependências diretas atualizadas: `zod` → `^4.6.7` (com ajuste de `z.ZodIssueCode.custom` → `"custom"` em `src/lib/cobranca.functions.ts`), `vite` → `8.4.2` (removido override obsoleto `rolldown: 1.2.1` para resolver `rolldown@1.4.0`), `typescript-eslint` → `^8.75.0`.
  - Overrides SemVer compatíveis adicionados em `package.json`: `cross-spawn@^7.1.2`, `shell-quote@^1.12.0`, `launch-editor@^2.14.2`, `source-map-js@^1.3.0`, `ws@^8.23.2`.
  - Chave duplicada `"description"` removida de `package.json` e `package-lock.json` regenerado com verificação estrita via `npm ci`.
- **Vulnerabilidades eliminadas (14 no total):** `cross-spawn` (Crítica → `7.1.2`), `shell-quote` (Crítica → `1.12.0`), `launch-editor` (Alta → `2.14.2`), `source-map-js` (Alta → `1.3.0`), `ws` (Alta → `8.23.2`), `vite` (Alta → `8.4.2`), `zod` (Alta → `4.6.7`), `typescript-eslint` / `minimatch` (Moderada → `8.75.0`).
- **Vulnerabilidades residuais (5 no total — `0` críticas, `1` alta, `4` moderadas):**

| Pacote | Severidade | Versão instalada | Versão corrigida | Caminho | Exposição / Impacto financeiro | Decisão |
| --- | --- | --- | --- | --- | --- | --- |
| `xlsx` (`GHSA-4r6h-8v6p-xvw6`, `GHSA-5pgg-2g8v-p4x9`) | **Alta** | `0.18.5` | **Nenhuma no registro npm** | Direta (`xlsx`) | Uso **exclusivamente client-side** em `src/routes/_authenticated/freelancers.tsx` (importação/exportação de planilhas por usuário autenticado com recurso `importacao_excel`). Sem execução no servidor, sem acesso a razão contábil, webhooks, Pix ou credenciais. | **Risco residual documentado** — planejar substituição dedicada (ex.: `exceljs`) em PR específico sem regressão funcional. |
| `esbuild` via `@esbuild-kit/*` (`GHSA-67mh-4wv8-2f99`) | **Moderada** (4 nós na cadeia) | `0.18.20` | Sem patch não-destrutivo (`drizzle-kit` sugeriria downgrade breaking para `0.18.1`) | `drizzle-kit@0.31.11 > @esbuild-kit/esm-loader > @esbuild-kit/core-utils > esbuild` | **Apenas `devDependencies` (CLI de dev/migração)**; não empacotado nem executado em produção; alerta refere-se ao dev server local do `esbuild`. | **Aceito como residual dev-only** — não aplicar `--force` destrutivo; atualizar quando `drizzle-kit` migrar o loader. |

### B. CI

- **Alteração aplicada em `.github/workflows/ci.yml`:** substituído o bloco permissivo `if [ -f package-lock.json ]; then npm ci || npm install; else npm install; fi` por `run: npm ci` estrito, garantindo que qualquer drift entre `package.json` e `package-lock.json` quebre o pipeline imediatamente.
- **Etapas configuradas no workflow:** `npm ci` → `npm run lint` → `npm run build` → `npm run typecheck` → `npm run scan:secrets` → `npm run test` (incluindo testes de integração PostgreSQL/PGlite).
- **Validação local equivalente ao CI:** **APROVADA** (todas as 6 etapas executadas com sucesso local e `exit 0`).
- **Execução real no GitHub Actions após commit/push:** **PENDENTE** — diretório `.git`, credenciais de push e CLI `gh` não estão disponíveis neste contêiner; deve ser conferida no GitHub Actions imediatamente após o commit e push na branch `main`.

### C. Supabase Staging

- **Status:** **NÃO EXECUTADO / BLOQUEADO POR AUSÊNCIA DE ACESSO E IDENTIFICAÇÃO DE STAGING.**
- **Diagnóstico do ambiente:** `SUPABASE_URL`, `VITE_SUPABASE_URL`, `SUPABASE_PROJECT_ID`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ACCESS_TOKEN` e `SUPABASE_DB_URL` encontram-se ausentes (`UNSET`); CLIs `supabase` e `psql` não estão instalados neste contêiner.
- **Ações respeitadas:** nenhuma migration foi aplicada remotamente, nenhum projeto foi acessado sem confirmação inequívoca de staging e nenhuma evidência externa foi simulada ou inferida a partir de testes locais.
- **Pendências obrigatórias em Staging:**
  1. Confirmar `project_ref` exclusivo de Staging (distinto de produção).
  2. Executar `supabase db push --dry-run` e validar `supabase_migrations.schema_migrations` (atenção especial aos 2 arquivos históricos de 8 dígitos `20261027_ponto_publico_policies.sql` e `20261028_ponto_publico_rpc_definer.sql`, sem renomeá-los).
  3. Aplicar as 33 migrations em Staging, verificar catálogo (`pg_tables`, `pg_proc`, `pg_trigger`, `pg_constraint`) e executar os testes reais de RLS/ACL via PostgREST (`anon`/`authenticated` vs `service_role`).

### D. Asaas Sandbox

- **Status:** **NÃO EXECUTADO / BLOQUEADO POR AUSÊNCIA DE CREDENCIAIS SANDBOX E ENDPOINT DE STAGING.**
- **Diagnóstico do ambiente:** `ASAAS_AMBIENTE`, `ASAAS_ENVIRONMENT`, `ASAAS_API_KEY`, `ASAAS_WEBHOOK_TOKEN`, `CRON_SECRET` e `APP_ENV` encontram-se ausentes (`UNSET`).
- **Ações respeitadas:** nenhuma chamada externa foi executada contra Asaas (nem produção nem Sandbox) e nenhum ID de cobrança, transferência ou webhook foi fabricado.
- **Pendências obrigatórias em Sandbox:**
  1. Configurar `ASAAS_AMBIENTE=sandbox`, chave `$aact_hmlg_*` válida e `ASAAS_WEBHOOK_TOKEN` exclusivo em Staging.
  2. Registrar URL pública de Staging (`/api/public/webhooks/asaas`) no painel do Asaas Sandbox.
  3. Executar os Cenários A–F da Seção 7 com cobrança de funding real em Sandbox, transferência Pix real em Sandbox, webhooks reais (`PAYMENT_RECEIVED`, `TRANSFER_CREATED`, `TRANSFER_PENDING`, `TRANSFER_IN_BANK_PROCESSING`, `TRANSFER_DONE`, falha/cancelamento, duplicados e atrasados) e conciliação direta entre extrato Sandbox e tabelas do Staging.
  4. Documentar a limitação de gatilho artificial de `TRANSFER_BLOCKED` em Sandbox caso a conta de testes não possua fluxo de validação externa de saque habilitado.

### E. Pendências e Veredicto Final

1. **Publicar alterações e verificar CI remoto:** realizar commit e push das alterações locais (`.github/workflows/ci.yml`, `package.json`, `package-lock.json`, `src/lib/cobranca.functions.ts`, `src/lib/suporte.functions.ts`, `src/lib/webhook-asaas.server.ts`, `docs/HOMOLOGACAO_FINANCEIRA.md`) na branch `main` e confirmar execução verde do GitHub Actions com `npm ci` estrito.
2. **Executar homologação controlada em Supabase Staging:** aplicar e validar migrations, RLS, ACLs `service_role`, triggers e retenção de histórico no banco real de Staging.
3. **Executar homologação controlada no Asaas Sandbox:** validar cobrança de funding, transferência Pix, entrega real de webhooks e conciliação ponta a ponta contra o banco de Staging.
4. **Planejar substituição de `xlsx@0.18.5` (Severidade Alta, sem patch npm):** substituir SheetJS npm no componente client-side `src/routes/_authenticated/freelancers.tsx` (ex.: `exceljs`) em PR dedicado com testes de importação/exportação.
5. **Monitorar alerta dev-only `drizzle-kit -> esbuild` (Severidade Moderada):** atualizar quando o ecossistema `drizzle-kit` remover a dependência transitiva de `esbuild@0.18.20`.

- **VEREDITO FINAL:** **NÃO HOMOLOGADO**
- **Justificativa objetiva:** todas as verificações técnicas locais (hardening do CI para `npm ci` estrito, redução de vulnerabilidades de 19 para 5 com **0 críticas**, endurecimento de filtros PostgREST `.or()`, auditoria RLS/`search_path` das 33 migrations, `npm ci`, `lint`, `typecheck`, `build`, `scan:secrets` e 283/283 testes incluindo PostgreSQL via PGlite) foram aprovadas. Contudo, **faltam acessos, credenciais e evidências reais de integração externa** em Supabase Staging, Asaas Sandbox e execução remota do GitHub Actions para comprovar o funcionamento ponta a ponta fora do ambiente local.



