# Guia de Homologação Financeira e Segurança (ACH-01 a ACH-11)

Este guia documenta os passos obrigatórios para validar em banco real (staging/homologação) todas as blindagens financeiras, de concorrência, máquina de estados e integração Asaas implementadas no projeto.

---

## 1. Aplicação da Migration SQL Versionada

Aplique a migration `supabase/migrations/20261209120000_financial_hardening_ach01_ach11.sql` no ambiente de homologação/produção via Supabase CLI ou SQL Editor:

```bash
supabase db push
```

Verifique após a aplicação:
1. Enum `public.status_pagamento` contém `'reconciliacao_pendente'`.
2. Índice único parcial `idx_movimentos_cobranca_credito` existe em `public.movimentos_saldo`.
3. Funções `adquirir_lease_webhook`, `concluir_lease_webhook`, `liquidar_cobranca_funding_asaas` e `marcar_pagamento_reconciliacao_pendente` existem com permissões restritas (`service_role` para webhook e funding).
4. Triggers `tg_guard_pagamentos_state_machine`, `tg_guard_cobrancas_state_machine` e `tg_guard_faturas_plataforma_state_machine` estão ativos.

---

## 2. Variáveis de Ambiente Obrigatórias (QA-032 & ACH-06)

Confirme no servidor de homologação/produção:
- `ASAAS_API_KEY`: chave exclusiva do ambiente (o código bloqueia chaves `hmlg`/`sandbox` se `ASAAS_AMBIENTE=producao`).
- `ASAAS_WEBHOOK_TOKEN`: segredo independente de alta entropia, **obrigatoriamente diferente** de `ASAAS_API_KEY`.
- `ASAAS_AMBIENTE`: `sandbox` em homologação, `producao` em produção.
- `SUPABASE_SERVICE_ROLE_KEY`: presente apenas no backend (nunca com prefixo `VITE_`).

---

## 3. Testes de Concorrência Real em Staging

### 3.1 Corrida de 20 disparos paralelos de Pix para o mesmo pagamento (ACH-01 / ACH-11)

Com um pagamento `pendente` de R$ 10,00 e saldo suficiente na agência de homologação:

```bash
# Substitua COOKIE_AUTH e PAGAMENTO_ID pelos valores da sessão de homologação
seq 1 20 | xargs -I{} -P 20 curl -s -o /dev/null -w "%{http_code}\n" \
  -X POST "https://<STAGING_URL>/api/..." \
  -H "Cookie: $COOKIE_AUTH" \
  -H "Content-Type: application/json" \
  -d "{\"pagamentoId\":\"$PAGAMENTO_ID\"}"
```

**Critério de aprovação:**
- Exatamente **1** execução conclui a transferência no Asaas.
- Na tabela `movimentos_saldo`, existe no máximo **1** registro `tipo = 'debito'` para `pagamento_id = $PAGAMENTO_ID`.
- O saldo da agência é debitado exatamente uma vez.

### 3.2 Corrida de 20 webhooks simultâneos para a mesma cobrança paga (ACH-02 / ACH-07)

```bash
PAYLOAD='{"id":"evt_race_test_001","event":"PAYMENT_RECEIVED","payment":{"id":"pay_sandbox_123","value":100.00}}'

seq 1 20 | xargs -I{} -P 20 curl -s -o /dev/null -w "%{http_code}\n" \
  -X POST "https://<STAGING_URL>/api/public/webhooks/asaas" \
  -H "Content-Type: application/json" \
  -H "asaas-access-token: $ASAAS_WEBHOOK_TOKEN" \
  -d "$PAYLOAD"
```

**Critério de aprovação:**
- Apenas 1 requisição adquire `acao = 'processar'` em `adquirir_lease_webhook`.
- Existe exatamente **1** linha em `movimentos_saldo` com `tipo = 'credito'` e `cobranca_id = <ID>` (garantido também pelo índice `idx_movimentos_cobranca_credito`).

---

## 4. Isolamento Multi-Tenant com RLS Real (2 Tenants)

Crie dois usuários autenticados pertencentes a organizações distintas (`Empresa A` e `Empresa B`):
1. Logado como **Empresa A**, tente ler/atualizar `cobrancas`, `pagamentos`, `movimentos_saldo`, `fechamentos` e `faturas_plataforma` da **Empresa B** usando o client autenticado do Supabase.
2. Tente invocar `sincronizarCobranca`, `executarPagamentoPix` e `reconciliarPagamentoPixFn` passando IDs pertencentes à **Empresa B**.

**Critério de aprovação:**
- Todas as leituras retornam 0 linhas.
- Todas as mutações e server functions são rejeitadas por ownership/RLS.
- Nenhuma conta de plataforma (`contexto = 'plataforma'`) herda capacidades de tenant por vínculo legado.

---

## 5. Validação no Asaas Sandbox

1. **Webhook sem token / token errado**: deve retornar `401 Unauthorized` sem gravar linha em `webhook_eventos`.
2. **Webhook com valor adulterado**: envie `PAYMENT_RECEIVED` com `value: 99999` para uma cobrança de `R$ 50,00` realmente paga no Sandbox → a liquidação usa o valor oficial retornado por `GET /v3/payments/{id}` e rejeita se divergir do valor salvo no banco, gravando alerta em `logs_auditoria`.
3. **Evento fora de ordem (`PAYMENT_OVERDUE` após `PAYMENT_RECEIVED`)**: cobrança e fatura SaaS permanecem em status `pago`/`paga` (protegidas no código e no trigger do PostgreSQL).
4. **Reconciliação de Pix (`reconciliacao_pendente`)**: simule timeout na comunicação com Asaas, confirme que o pagamento aparece no filtro **Reconciliação pendente** da tela **Financeiro & Pix** sem botão de reenvio cego, e acione **Verificar no Asaas** para conciliar o estado real.

---

## 6. Checklist de Liberação em Produção (15 Itens)

- [ ] Migration `20261209120000_financial_hardening_ach01_ach11.sql` aplicada sem erros.
- [ ] `ASAAS_WEBHOOK_TOKEN` configurado com valor forte e distinto de `ASAAS_API_KEY`.
- [ ] `ASAAS_AMBIENTE=producao` configurado e validado com credencial de produção.
- [ ] `npx tsc --noEmit` aprovado sem erros.
- [ ] `npx vitest run` 100% verde (incluindo `moeda.test.ts`, `webhook-idempotencia.test.ts`, `webhook-asaas.server.test.ts` e `pagamentos.server.test.ts`).
- [ ] `npm run build` e `npm run lint` aprovados sem erros.
- [ ] Teste de concorrência de 20 chamadas paralelas de Pix validado com débito único.
- [ ] Teste de concorrência de 20 webhooks simultâneos validado com crédito único.
- [ ] Teste de divergência de valor no webhook validado (bloqueado + alerta em `logs_auditoria`).
- [ ] Teste de evento fora de ordem (`PAYMENT_OVERDUE` sobre cobrança/fatura paga) validado sem regressão.
- [ ] Fluxo de reconciliação (`Verificar no Asaas`) validado na interface Financeiro & Pix.
- [ ] Isolamento multi-tenant entre 2 organizações reais verificado via RLS e server functions.
- [ ] Separação Billing V2 verificada (faturas SaaS separadas de funding/repasses Pix, zero taxa percentual legada).
- [ ] Monitoramento configurado para alertas em `logs_auditoria` (`*_alerta`) e eventos `webhook_eventos` com `status = 'falhou'`.
- [ ] Plano de rollback revisado (sem reescrita de histórico git).
