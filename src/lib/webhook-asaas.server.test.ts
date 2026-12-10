/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, vi } from "vitest";

import type { TransferenciaAsaas } from "./asaas.server.ts";
import {
  processarWebhookAsaasRequest,
  validarTokenWebhookAsaas,
  type CobrancaOficialAsaas,
} from "./webhook-asaas.server.ts";

const VALID_TOKEN = "whsec_ja_test_token_2026_exclusivo";
const API_KEY = "$aact_prod_chave_api_diferente";

function criarRequestWebhook(body: unknown, token: string | null = VALID_TOKEN): Request {
  const headers = new Headers({ "content-type": "application/json" });
  if (token !== null) headers.set("asaas-access-token", token);
  return new Request("https://app.swali.test/api/public/webhooks/asaas", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

type MockDbConfig = {
  rpcHandlers?: Record<
    string,
    (args: any) => Promise<{ data: any; error: any }> | { data: any; error: any }
  >;
  faturaById?: any;
  faturaByRef?: any;
  cobrancaByParceiroId?: any;
  pagamentoById?: any;
  updateErrors?: Record<string, { message: string } | null>;
};

function criarMockSupabaseAdmin(config: MockDbConfig = {}) {
  const rpcCalls: Array<{ fn: string; args: any }> = [];
  const tableCalls: Array<{
    table: string;
    op: string;
    payload?: any;
    filters: Array<{ method: string; args: any[] }>;
  }> = [];

  const rpc = vi.fn(async (fn: string, args: any) => {
    rpcCalls.push({ fn, args });
    if (config.rpcHandlers?.[fn]) {
      return await config.rpcHandlers[fn](args);
    }
    if (fn === "adquirir_lease_webhook") {
      return {
        data: { acao: "processar", lease_token: "lease-token-1", tentativas: 1 },
        error: null,
      };
    }
    if (fn === "concluir_lease_webhook") {
      return { data: { ok: true, status: args._status }, error: null };
    }
    if (fn === "registrar_divergencia_financeira") {
      return { data: { ok: true, inconsistencia_id: "inc_wh_1" }, error: null };
    }
    return { data: { ok: true }, error: null };
  });

  const from = vi.fn((table: string) => {
    const filters: Array<{ method: string; args: any[] }> = [];
    let op = "select";
    let payload: any;

    const record = () => {
      tableCalls.push({ table, op, payload, filters: [...filters] });
    };

    const builder: any = {
      select: (...args: any[]) => {
        op = "select";
        filters.push({ method: "select", args });
        return builder;
      },
      insert: (data: any) => {
        op = "insert";
        payload = data;
        record();
        return Promise.resolve({ data: null, error: null });
      },
      update: (data: any) => {
        op = "update";
        payload = data;
        return builder;
      },
      eq: (col: string, val: any) => {
        filters.push({ method: "eq", args: [col, val] });
        return builder;
      },
      or: (expr: string) => {
        filters.push({ method: "or", args: [expr] });
        return builder;
      },
      not: (col: string, operator: string, value: any) => {
        filters.push({ method: "not", args: [col, operator, value] });
        return builder;
      },
      maybeSingle: async () => {
        record();
        if (table === "faturas_plataforma") {
          const eqId = filters.find((f) => f.method === "eq" && f.args[0] === "id");
          if (eqId) return { data: config.faturaById ?? null, error: null };
          return { data: config.faturaByRef ?? null, error: null };
        }
        if (table === "cobrancas") {
          return { data: config.cobrancaByParceiroId ?? null, error: null };
        }
        if (table === "pagamentos") {
          return { data: config.pagamentoById ?? null, error: null };
        }
        return { data: null, error: null };
      },
      then: (resolve: any, reject: any) => {
        record();
        const err = config.updateErrors?.[table] ?? null;
        return Promise.resolve({ data: null, error: err }).then(resolve, reject);
      },
    };

    return builder;
  });

  return { supabaseAdmin: { rpc, from }, rpcCalls, tableCalls };
}

describe("Webhook Asaas endurecido (ACH-01..ACH-10 e Etapa 4)", () => {
  describe("ACH-06: Autenticação timing-safe e separação de credenciais", () => {
    it("rejeita token ausente, vazio, divergente ou igual à ASAAS_API_KEY", () => {
      expect(validarTokenWebhookAsaas(null, VALID_TOKEN, API_KEY)).toBe(false);
      expect(validarTokenWebhookAsaas("", VALID_TOKEN, API_KEY)).toBe(false);
      expect(validarTokenWebhookAsaas("token-incorreto", VALID_TOKEN, API_KEY)).toBe(false);
      expect(validarTokenWebhookAsaas(API_KEY, API_KEY, API_KEY)).toBe(false);
      expect(validarTokenWebhookAsaas(VALID_TOKEN, VALID_TOKEN, API_KEY)).toBe(true);
    });

    it("retorna 401 sem tocar no banco quando o cabeçalho é inválido", async () => {
      const { supabaseAdmin, rpcCalls } = criarMockSupabaseAdmin();
      const res = await processarWebhookAsaasRequest(
        criarRequestWebhook({ event: "PAYMENT_RECEIVED" }, "token-invalido"),
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn(),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(res.status).toBe(401);
      expect(rpcCalls).toHaveLength(0);
    });
  });

  describe("ACH-07: Lease atômico de idempotência", () => {
    it("retorna 200 sem efeitos financeiros quando evento já foi processado ou está em processamento", async () => {
      for (const acao of ["ja_processado", "em_processamento"]) {
        const { supabaseAdmin, rpcCalls } = criarMockSupabaseAdmin({
          rpcHandlers: {
            adquirir_lease_webhook: () => ({ data: { acao }, error: null }),
          },
        });
        const obterCobrancaAsaas = vi.fn();

        const res = await processarWebhookAsaasRequest(
          criarRequestWebhook({
            id: "evt_duplicado_1",
            event: "PAYMENT_RECEIVED",
            payment: { id: "pay_1", value: 1000 },
          }),
          {
            supabaseAdmin,
            obterCobrancaAsaas,
            obterTransferenciaAsaas: vi.fn(),
            webhookToken: VALID_TOKEN,
            asaasApiKey: API_KEY,
          },
        );

        expect(res.status).toBe(200);
        expect(obterCobrancaAsaas).not.toHaveBeenCalled();
        expect(rpcCalls.map((c) => c.fn)).toEqual(["adquirir_lease_webhook"]);
      }
    });

    it("retorna 500 quando limite de tentativas é excedido ou lease é perdido na conclusão", async () => {
      const mockLimite = criarMockSupabaseAdmin({
        rpcHandlers: {
          adquirir_lease_webhook: () => ({ data: { acao: "limite_excedido" }, error: null }),
        },
      });
      const resLimite = await processarWebhookAsaasRequest(
        criarRequestWebhook({ id: "evt_lim", event: "PAYMENT_RECEIVED" }),
        {
          supabaseAdmin: mockLimite.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn(),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resLimite.status).toBe(500);

      const mockLeasePerdido = criarMockSupabaseAdmin({
        rpcHandlers: {
          concluir_lease_webhook: (args) =>
            args._status === "processado"
              ? { data: { ok: false, motivo: "lease_perdido" }, error: null }
              : { data: { ok: true }, error: null },
        },
      });
      const resPerdido = await processarWebhookAsaasRequest(
        criarRequestWebhook({ id: "evt_lost", event: "PAYMENT_CREATED" }),
        {
          supabaseAdmin: mockLeasePerdido.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn(),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resPerdido.status).toBe(500);
    });
  });

  describe("ACH-01 & ACH-04: Fatura SaaS fail-closed e sem fallback não transacional", () => {
    const faturaAberta = {
      id: "fat_001",
      status: "em_aberto",
      total: 499.0,
      empresa_id: "emp_001",
      referencia_provedor: "pay_saas_001",
    };

    it("falha fechada (500) se a API oficial do Asaas estiver indisponível", async () => {
      const { supabaseAdmin, rpcCalls, tableCalls } = criarMockSupabaseAdmin({
        faturaById: faturaAberta,
      });

      const res = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_saas_api_down",
          event: "PAYMENT_RECEIVED",
          payment: { id: "pay_saas_001", externalReference: "fat_001", value: 499 },
        }),
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn().mockRejectedValue(new Error("Asaas timeout 504")),
          obterTransferenciaAsaas: vi.fn(),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(res.status).toBe(500);
      expect(rpcCalls.some((c) => c.fn === "liquidar_fatura_plataforma_asaas")).toBe(false);
      expect(tableCalls.some((t) => t.op === "update" && t.table === "faturas_plataforma")).toBe(
        false,
      );
      expect(
        rpcCalls.some((c) => c.fn === "concluir_lease_webhook" && c.args._status === "falhou"),
      ).toBe(true);
    });

    it("nunca executa fallback manual quando a RPC liquidar_fatura_plataforma_asaas falha", async () => {
      const { supabaseAdmin, tableCalls } = criarMockSupabaseAdmin({
        faturaById: faturaAberta,
        rpcHandlers: {
          liquidar_fatura_plataforma_asaas: () => ({
            data: null,
            error: { message: "deadlock detected" },
          }),
        },
      });

      const res = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_saas_rpc_fail",
          event: "PAYMENT_RECEIVED",
          payment: { id: "pay_saas_001", externalReference: "fat_001", value: 499 },
        }),
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn().mockResolvedValue({
            id: "pay_saas_001",
            status: "RECEIVED",
            value: 499,
            externalReference: "fat_001",
          } satisfies CobrancaOficialAsaas),
          obterTransferenciaAsaas: vi.fn(),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(res.status).toBe(500);
      expect(tableCalls.some((t) => t.op === "update")).toBe(false);
    });

    it("registra alerta de auditoria e NÃO liquida quando valor confirmado diverge da fatura", async () => {
      const { supabaseAdmin, tableCalls } = criarMockSupabaseAdmin({
        faturaById: faturaAberta,
        rpcHandlers: {
          liquidar_fatura_plataforma_asaas: () => ({
            data: null,
            error: { message: "Valor pago (R$ 1.00) diverge do total da fatura (R$ 499.00)." },
          }),
        },
      });

      const res = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_saas_divergente",
          event: "PAYMENT_RECEIVED",
          payment: { id: "pay_saas_001", externalReference: "fat_001", value: 1 },
        }),
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn().mockResolvedValue({
            id: "pay_saas_001",
            status: "RECEIVED",
            value: 1,
            externalReference: "fat_001",
          }),
          obterTransferenciaAsaas: vi.fn(),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(res.status).toBe(200);
      expect(tableCalls.some((t) => t.op === "update" && t.table === "faturas_plataforma")).toBe(
        false,
      );
      expect(
        tableCalls.some(
          (t) =>
            t.op === "insert" &&
            t.table === "logs_auditoria" &&
            t.payload?.acao === "fatura_plataforma_valor_divergente_alerta",
        ),
      ).toBe(true);
    });
  });

  describe("ACH-02, ACH-03 & ACH-08: Funding de cliente atômico e validado via API Asaas", () => {
    it("confirma na API do Asaas e delega exclusivamente à RPC liquidar_cobranca_funding_asaas com valor oficial", async () => {
      const { supabaseAdmin, rpcCalls, tableCalls } = criarMockSupabaseAdmin({
        cobrancaByParceiroId: { id: "cob_001", status: "pendente" },
        rpcHandlers: {
          liquidar_cobranca_funding_asaas: () => ({
            data: { ok: true, idempotente: false, valor_creditado: 2500 },
            error: null,
          }),
        },
      });

      const obterCobrancaAsaas = vi.fn().mockResolvedValue({
        id: "pay_fund_001",
        status: "RECEIVED",
        value: 2500,
        externalReference: "cob_001",
      } satisfies CobrancaOficialAsaas);

      const res = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_funding_ok",
          event: "PAYMENT_RECEIVED",
          payment: { id: "pay_fund_001", value: 999999 },
        }),
        {
          supabaseAdmin,
          obterCobrancaAsaas,
          obterTransferenciaAsaas: vi.fn(),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(res.status).toBe(200);
      expect(obterCobrancaAsaas).toHaveBeenCalledWith("pay_fund_001");

      const chamadaRpc = rpcCalls.find((c) => c.fn === "liquidar_cobranca_funding_asaas");
      expect(chamadaRpc?.args).toEqual({
        _parceiro_cobranca_id: "pay_fund_001",
        _valor_confirmado: 2500,
        _referencia_externa: "cob_001",
      });
      expect(tableCalls.some((t) => t.table === "movimentos_saldo")).toBe(false);
    });

    it("não liquida cobrança de funding quando API oficial retorna status PENDING", async () => {
      const { supabaseAdmin, rpcCalls } = criarMockSupabaseAdmin({
        cobrancaByParceiroId: { id: "cob_002", status: "pendente" },
      });

      const res = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_funding_pending",
          event: "PAYMENT_RECEIVED",
          payment: { id: "pay_fund_002", value: 500 },
        }),
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn().mockResolvedValue({
            id: "pay_fund_002",
            status: "PENDING",
            value: 500,
          }),
          obterTransferenciaAsaas: vi.fn(),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(res.status).toBe(200);
      expect(rpcCalls.some((c) => c.fn === "liquidar_cobranca_funding_asaas")).toBe(false);
    });
  });

  describe("Etapa 4, ACH-05 & ACH-10: Consolidação unificada de TRANSFER_DONE, eventos fora de ordem e falhas", () => {
    it("TRANSFER_DONE confirma transferência na API oficial do Asaas e chama efetivar_pagamento_pix_db (nunca UPDATE direto)", async () => {
      const { supabaseAdmin, rpcCalls, tableCalls } = criarMockSupabaseAdmin({
        rpcHandlers: {
          efetivar_pagamento_pix_db: () => ({
            data: { ok: true, status: "executado", debito_verificado: true },
            error: null,
          }),
        },
      });

      const obterTransferenciaAsaas = vi.fn().mockResolvedValue({
        id: "tr_oficial_99",
        status: "DONE",
        value: 350.25,
        externalReference: "pag_002",
      } satisfies TransferenciaAsaas);

      const res = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_done_unificado",
          event: "TRANSFER_DONE",
          transfer: { id: "tr_oficial_99", externalReference: "pag_002" },
        }),
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas,
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(res.status).toBe(200);
      expect(obterTransferenciaAsaas).toHaveBeenCalledWith("tr_oficial_99");
      const chamadaCons = rpcCalls.find((c) => c.fn === "efetivar_pagamento_pix_db");
      expect(chamadaCons?.args).toMatchObject({
        _pagamento_id: "pag_002",
        _status_final: "executado",
        _txid: "tr_oficial_99",
        _valor_confirmado_centavos: 35025,
      });
      // Nunca altera pagamentos diretamente fora da RPC transacional unificada
      expect(tableCalls.some((t) => t.table === "pagamentos" && t.op === "update")).toBe(false);
    });

    it("TRANSFER_DONE propaga erro 500 se efetivar_pagamento_pix_db falhar (ACH-10)", async () => {
      const { supabaseAdmin } = criarMockSupabaseAdmin({
        rpcHandlers: {
          efetivar_pagamento_pix_db: () => ({
            data: null,
            error: { message: "db connection reset" },
          }),
        },
      });

      const res = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_done_err",
          event: "TRANSFER_DONE",
          transfer: { id: "tr_2", externalReference: "pag_002" },
        }),
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_2",
            status: "DONE",
            value: 100,
            externalReference: "pag_002",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(res.status).toBe(500);
    });

    it("PAYMENT_OVERDUE aplica guarda contra sobrescrita de cobranças e faturas já pagas/canceladas", async () => {
      const { supabaseAdmin, tableCalls } = criarMockSupabaseAdmin();

      const res = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_overdue_late",
          event: "PAYMENT_OVERDUE",
          payment: { id: "pay_old_1", externalReference: "fat_old_1" },
        }),
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn(),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(res.status).toBe(200);

      const updCobranca = tableCalls.find((t) => t.table === "cobrancas" && t.op === "update");
      expect(updCobranca?.filters).toContainEqual({
        method: "not",
        args: ["status", "in", "(pago,cancelado)"],
      });

      const updFatura = tableCalls.find(
        (t) => t.table === "faturas_plataforma" && t.op === "update",
      );
      expect(updFatura?.filters).toContainEqual({
        method: "not",
        args: ["status", "in", "(pago,paga,cancelada)"],
      });
    });

    it("TRANSFER_REVERSED valida no Asaas e usa exclusivamente RPC transacional propagando erro 500 se falhar", async () => {
      const { supabaseAdmin, rpcCalls, tableCalls } = criarMockSupabaseAdmin({
        rpcHandlers: {
          reverter_transferencia_pagamento_pix: () => ({
            data: null,
            error: { message: "serialization failure" },
          }),
        },
      });

      const res = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_rev_fail",
          event: "TRANSFER_REVERSED",
          transfer: { id: "tr_1", externalReference: "pag_001", failReason: "Chave encerrada" },
        }),
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_1",
            status: "REVERSED",
            value: 100,
            externalReference: "pag_001",
            failReason: "Chave encerrada",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(res.status).toBe(500);
      expect(
        rpcCalls.some(
          (c) =>
            c.fn === "reverter_transferencia_pagamento_pix" &&
            c.args._txid_confirmado === "tr_1" &&
            c.args._referencia_externa === "pag_001" &&
            c.args._status_oficial_asaas === "REVERSED",
        ),
      ).toBe(true);
      expect(tableCalls.some((t) => t.table === "movimentos_saldo")).toBe(false);
      expect(tableCalls.some((t) => t.table === "pagamentos" && t.op === "update")).toBe(false);
    });
  });

  describe("Rodada Final P0: Identidade exata em transferências Pix e cobranças de funding", () => {
    it("Cenário 1: TRANSFER_DONE sem externalReference na API oficial é rejeitado, auditado e encerrado como revisao_manual", async () => {
      const { supabaseAdmin, rpcCalls } = criarMockSupabaseAdmin();

      const res = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_tr_no_ref",
          event: "TRANSFER_DONE",
          transfer: { id: "tr_sem_ref" },
        }),
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_sem_ref",
            status: "DONE",
            value: 200,
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("revisao_manual");
      expect(rpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
      expect(
        rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "transferencia_referencia_ausente",
        ),
      ).toBe(true);
      expect(
        rpcCalls.some(
          (c) => c.fn === "concluir_lease_webhook" && c.args._status === "revisao_manual",
        ),
      ).toBe(true);
    });

    it("Cenário 2: TRANSFER_DONE com externalReference vazia/espaços é rejeitado e auditado sem debitar", async () => {
      const { supabaseAdmin, rpcCalls } = criarMockSupabaseAdmin();

      const res = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_tr_empty_ref",
          event: "TRANSFER_CONFIRMED",
          transfer: { id: "tr_vazia", externalReference: "   " },
        }),
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_vazia",
            status: "CONFIRMED",
            value: 150,
            externalReference: "   ",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("revisao_manual");
      expect(rpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
      expect(
        rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "transferencia_referencia_ausente",
        ),
      ).toBe(true);
    });

    it("Cenário 3: TRANSFER_DONE com externalReference pertencente a outro pagamento bloqueia liquidação e protege pagamento", async () => {
      const { supabaseAdmin, rpcCalls } = criarMockSupabaseAdmin();

      const res = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_tr_wrong_ref",
          event: "TRANSFER_DONE",
          transfer: { id: "tr_outro_pag", externalReference: "pag_A" },
        }),
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_outro_pag",
            status: "DONE",
            value: 350,
            externalReference: "pag_B_outro",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("revisao_manual");
      expect(rpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
      expect(
        rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "transferencia_referencia_divergente",
        ),
      ).toBe(true);
      expect(
        rpcCalls.some(
          (c) => c.fn === "concluir_lease_webhook" && c.args._status === "revisao_manual",
        ),
      ).toBe(true);
    });

    it("Cenário 4: TRANSFER_DONE cujo ID retornado pela API diverge do ID consultado bloqueia liquidação e registra divergência", async () => {
      const { supabaseAdmin, rpcCalls } = criarMockSupabaseAdmin();

      const res = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_tr_id_mismatch",
          event: "TRANSFER_DONE",
          transfer: { id: "tr_consultado", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_outro_id_api",
            status: "DONE",
            value: 350,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("revisao_manual");
      expect(rpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
      expect(
        rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "transferencia_id_divergente",
        ),
      ).toBe(true);
    });

    it("Cenário 5: TRANSFER_DONE com valor divergente (ou rejeitado pela RPC) protege pagamento em reconciliacao_pendente e fecha como revisao_manual", async () => {
      const { supabaseAdmin, rpcCalls } = criarMockSupabaseAdmin({
        rpcHandlers: {
          efetivar_pagamento_pix_db: () => ({
            data: {
              ok: false,
              motivo: "valor_divergente",
              erro: "Valor confirmado no provedor diverge do valor do pagamento.",
            },
            error: null,
          }),
        },
      });

      const res = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_tr_val_div",
          event: "TRANSFER_DONE",
          transfer: { id: "tr_val_1", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_val_1",
            status: "DONE",
            value: 349.99,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("revisao_manual");
      expect(
        rpcCalls.some(
          (c) =>
            c.fn === "marcar_pagamento_reconciliacao_pendente" &&
            c.args._pagamento_id === "pag_001",
        ),
      ).toBe(true);
      expect(
        rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "webhook_transfer_done_valor_divergente",
        ),
      ).toBe(true);
      expect(
        rpcCalls.some(
          (c) => c.fn === "concluir_lease_webhook" && c.args._status === "revisao_manual",
        ),
      ).toBe(true);
    });

    it("Cenário 6: TRANSFER_DONE com status oficial PENDING/BANK_PROCESSING não consolida pagamento e vai para revisao_manual", async () => {
      const { supabaseAdmin, rpcCalls } = criarMockSupabaseAdmin();

      const res = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_tr_not_done",
          event: "TRANSFER_DONE",
          transfer: { id: "tr_proc", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_proc",
            status: "BANK_PROCESSING",
            value: 350,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("revisao_manual");
      expect(rpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
      expect(
        rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "transferencia_status_nao_concluido",
        ),
      ).toBe(true);
    });

    it("Cenário 7: TRANSFER_REVERSED com externalReference divergente ou ausente NÃO estorna nem libera reserva", async () => {
      const { supabaseAdmin, rpcCalls } = criarMockSupabaseAdmin();

      const res = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_rev_bad_ref",
          event: "TRANSFER_REVERSED",
          transfer: { id: "tr_rev_bad", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_rev_bad",
            status: "REVERSED",
            value: 350,
            externalReference: "pag_OUTRO",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("revisao_manual");
      expect(rpcCalls.some((c) => c.fn === "reverter_transferencia_pagamento_pix")).toBe(false);
      expect(
        rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "reversao_referencia_divergente",
        ),
      ).toBe(true);
    });

    it("Cenário 8: TRANSFER_FAILED com identidade divergente (ID ou status incompatível ou sem ID) não reverte nem libera reserva", async () => {
      // 8a: ID divergente retornado pela API
      const mockId = criarMockSupabaseAdmin();
      const resId = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_fail_bad_id",
          event: "TRANSFER_FAILED",
          transfer: { id: "tr_fail_1", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockId.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_fail_OUTRO",
            status: "FAILED",
            value: 350,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resId.status).toBe(200);
      expect(await resId.text()).toBe("revisao_manual");
      expect(mockId.rpcCalls.some((c) => c.fn === "reverter_transferencia_pagamento_pix")).toBe(
        false,
      );
      expect(
        mockId.rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "reversao_id_divergente",
        ),
      ).toBe(true);

      // 8b: Evento TRANSFER_FAILED mas API oficial diz REVERSED (status incompatível)
      const mockStatus = criarMockSupabaseAdmin();
      const resStatus = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_fail_wrong_status",
          event: "TRANSFER_FAILED",
          transfer: { id: "tr_fail_2", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockStatus.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_fail_2",
            status: "REVERSED",
            value: 350,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resStatus.status).toBe(200);
      expect(await resStatus.text()).toBe("revisao_manual");
      expect(mockStatus.rpcCalls.some((c) => c.fn === "reverter_transferencia_pagamento_pix")).toBe(
        false,
      );
      expect(
        mockStatus.rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "reversao_status_incompativel",
        ),
      ).toBe(true);
    });

    it("Cenário 12: PAYMENT_RECEIVED de funding com ID remoto divergente ou externalReference ausente/divergente é bloqueado antes da RPC", async () => {
      const casos = [
        {
          id: "evt_fund_id_div",
          oficial: {
            id: "pay_OUTRO",
            status: "RECEIVED",
            value: 1000,
            externalReference: "cob_001",
          },
          tipoEsperado: "cobranca_id_remoto_divergente",
        },
        {
          id: "evt_fund_ref_null",
          oficial: { id: "pay_fund_1", status: "RECEIVED", value: 1000 },
          tipoEsperado: "cobranca_referencia_ausente",
        },
        {
          id: "evt_fund_ref_div",
          oficial: {
            id: "pay_fund_1",
            status: "RECEIVED",
            value: 1000,
            externalReference: "cob_OUTRA",
          },
          tipoEsperado: "cobranca_referencia_divergente",
        },
      ];

      for (const caso of casos) {
        const { supabaseAdmin, rpcCalls } = criarMockSupabaseAdmin({
          cobrancaByParceiroId: {
            id: "cob_001",
            empresa_id: "emp_001",
            status: "aguardando_pagamento",
            valor: 1000,
            parceiro_cobranca_id: "pay_fund_1",
          },
        });

        const res = await processarWebhookAsaasRequest(
          criarRequestWebhook({
            id: caso.id,
            event: "PAYMENT_RECEIVED",
            payment: { id: "pay_fund_1", value: 1000 },
          }),
          {
            supabaseAdmin,
            obterCobrancaAsaas: vi.fn().mockResolvedValue(caso.oficial),
            obterTransferenciaAsaas: vi.fn(),
            webhookToken: VALID_TOKEN,
            asaasApiKey: API_KEY,
          },
        );

        expect(res.status).toBe(200);
        expect(await res.text()).toBe("revisao_manual");
        expect(rpcCalls.some((c) => c.fn === "liquidar_cobranca_funding_asaas")).toBe(false);
        expect(
          rpcCalls.some(
            (c) =>
              c.fn === "registrar_divergencia_financeira" &&
              c.args._tipo_inconsistencia === caso.tipoEsperado,
          ),
        ).toBe(true);
      }
    });

    it("Parte 2 & Parte 3: webhook SaaS envia _referencia_externa obrigatória (4 args) e conflito de TXID fecha como revisao_manual sem sobrescrever TXID", async () => {
      // 1) Fatura SaaS recebe 4 argumentos obrigatórios (incluindo _referencia_externa)
      const mockSaas = criarMockSupabaseAdmin({
        faturaById: {
          id: "fat_001",
          status: "em_aberto",
          total: 499.0,
          empresa_id: "emp_001",
          referencia_provedor: "pay_saas_001",
        },
        rpcHandlers: {
          liquidar_fatura_plataforma_asaas: () => ({
            data: { ok: true, ja_paga: false, tipo_liquidacao: "asaas" },
            error: null,
          }),
        },
      });

      const resSaas = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_saas_4args",
          event: "PAYMENT_RECEIVED",
          payment: { id: "pay_saas_001", externalReference: "fat_001", value: 499 },
        }),
        {
          supabaseAdmin: mockSaas.supabaseAdmin,
          obterCobrancaAsaas: vi.fn().mockResolvedValue({
            id: "pay_saas_001",
            status: "RECEIVED",
            value: 499,
            externalReference: "fat_001",
          } satisfies CobrancaOficialAsaas),
          obterTransferenciaAsaas: vi.fn(),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(resSaas.status).toBe(200);
      expect(mockSaas.rpcCalls).toContainEqual({
        fn: "liquidar_fatura_plataforma_asaas",
        args: {
          _fatura_id: "fat_001",
          _parceiro_id: "pay_saas_001",
          _valor: 499,
          _referencia_externa: "fat_001",
        },
      });

      // 2) Conflito de TXID retornado por marcar_pagamento_reconciliacao_pendente fecha lease como revisao_manual (HTTP 200)
      const mockConflito = criarMockSupabaseAdmin({
        rpcHandlers: {
          efetivar_pagamento_pix_db: () => ({
            data: {
              ok: false,
              motivo: "valor_divergente",
              erro: "Valor confirmado diverge.",
            },
            error: null,
          }),
          marcar_pagamento_reconciliacao_pendente: () => ({
            data: {
              ok: false,
              motivo: "txid_divergente",
              conflito_txid: true,
              txid_preservado: "tr_original_1",
              erro: "TXID conflitante rejeitado; TXID original preservado.",
            },
            error: null,
          }),
        },
      });

      const resConflito = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_tr_conflito_txid",
          event: "TRANSFER_DONE",
          transfer: { id: "tr_conflito_2", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockConflito.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_conflito_2",
            status: "DONE",
            value: 349.99,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(resConflito.status).toBe(200);
      expect(await resConflito.text()).toBe("revisao_manual");
      expect(
        mockConflito.rpcCalls.some(
          (c) => c.fn === "concluir_lease_webhook" && c.args._status === "revisao_manual",
        ),
      ).toBe(true);
    });
  });

  describe("Rodada de Retenção e Alinhamento — Seções 4 e 6: _status_oficial_asaas e Webhooks Atrasados de Tentativa Antiga", () => {
    it("TRANSFER_CONFIRMED envia _status_oficial_asaas='CONFIRMED' (sem converter para DONE/PENDING)", async () => {
      const { supabaseAdmin, rpcCalls } = criarMockSupabaseAdmin({
        rpcHandlers: {
          efetivar_pagamento_pix_db: () => ({
            data: { ok: true, status: "executado", status_oficial_asaas: "CONFIRMED" },
            error: null,
          }),
        },
      });

      const res = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_tr_confirmed_atual",
          event: "TRANSFER_CONFIRMED",
          transfer: { id: "tr_tentativa_2", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_tentativa_2",
            status: "CONFIRMED",
            value: 350,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("ok");
      expect(rpcCalls.find((c) => c.fn === "efetivar_pagamento_pix_db")?.args).toMatchObject({
        _pagamento_id: "pag_001",
        _txid: "tr_tentativa_2",
        _status_final: "executado",
        _status_oficial_asaas: "CONFIRMED",
        _valor_confirmado_centavos: 35000,
      });
    });

    it("Seção 6: webhook atrasado TRANSFER_DONE da tentativa #1 após rotação NÃO altera tentativa #2, registra divergência e encerra em revisao_manual", async () => {
      const { supabaseAdmin, rpcCalls } = criarMockSupabaseAdmin({
        rpcHandlers: {
          efetivar_pagamento_pix_db: () => ({
            data: {
              ok: false,
              motivo: "txid_tentativa_encerrada",
              erro: "Evento referente a tentativa Pix anterior já encerrada; tentativa atual e reserva preservadas.",
            },
            error: null,
          }),
        },
      });

      const res = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_late_done_t1",
          event: "TRANSFER_DONE",
          transfer: { id: "tr_tentativa_1", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_tentativa_1",
            status: "DONE",
            value: 350,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("revisao_manual");
      // Não pode corromper o estado/TXID da tentativa #2 via marcar_pagamento_reconciliacao_pendente
      expect(rpcCalls.some((c) => c.fn === "marcar_pagamento_reconciliacao_pendente")).toBe(false);
      expect(
        rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "webhook_transfer_done_txid_tentativa_encerrada",
        ),
      ).toBe(true);
      expect(
        rpcCalls.some(
          (c) => c.fn === "concluir_lease_webhook" && c.args._status === "revisao_manual",
        ),
      ).toBe(true);
    });

    it("Seção 6: webhooks atrasados TRANSFER_FAILED, TRANSFER_CANCELLED e TRANSFER_REVERSED da tentativa #1 após rotação NÃO revertem nem liberam reserva da tentativa #2", async () => {
      const eventosAntigos: Array<{
        id: string;
        event: "TRANSFER_FAILED" | "TRANSFER_CANCELLED" | "TRANSFER_REVERSED";
        statusOficial: string;
      }> = [
        { id: "evt_late_fail_t1", event: "TRANSFER_FAILED", statusOficial: "FAILED" },
        { id: "evt_late_cancel_t1", event: "TRANSFER_CANCELLED", statusOficial: "CANCELLED" },
        { id: "evt_late_rev_t1", event: "TRANSFER_REVERSED", statusOficial: "REVERSED" },
      ];

      for (const caso of eventosAntigos) {
        const { supabaseAdmin, rpcCalls } = criarMockSupabaseAdmin({
          pagamentoById: {
            id: "pag_001",
            valor: 350,
            status: "processando",
            txid_parceiro: "tr_tentativa_2",
          },
        });

        const res = await processarWebhookAsaasRequest(
          criarRequestWebhook({
            id: caso.id,
            event: caso.event,
            transfer: { id: "tr_tentativa_1", externalReference: "pag_001" },
          }),
          {
            supabaseAdmin,
            obterCobrancaAsaas: vi.fn(),
            obterTransferenciaAsaas: vi.fn().mockResolvedValue({
              id: "tr_tentativa_1",
              status: caso.statusOficial,
              value: 350,
              externalReference: "pag_001",
            }),
            webhookToken: VALID_TOKEN,
            asaasApiKey: API_KEY,
          },
        );

        expect(res.status).toBe(200);
        expect(await res.text()).toBe("revisao_manual");
        expect(rpcCalls.some((c) => c.fn === "reverter_transferencia_pagamento_pix")).toBe(false);
        expect(rpcCalls.some((c) => c.fn === "marcar_pagamento_reconciliacao_pendente")).toBe(
          false,
        );
        expect(
          rpcCalls.some(
            (c) =>
              c.fn === "registrar_divergencia_financeira" &&
              c.args._tipo_inconsistencia === "reversao_txid_tentativa_antiga",
          ),
        ).toBe(true);
      }
    });

    it("Seção 6: webhook atrasado da tentativa encerrada durante janela pós-rotação (txid_parceiro null) é bloqueado pela RPC com txid_tentativa_encerrada e evento repetido é ignorado por idempotência", async () => {
      // 1) Durante janela pós-rotação, RPC retorna txid_tentativa_encerrada
      const mockJanela = criarMockSupabaseAdmin({
        pagamentoById: {
          id: "pag_001",
          valor: 350,
          status: "processando",
          txid_parceiro: null,
        },
        rpcHandlers: {
          reverter_transferencia_pagamento_pix: () => ({
            data: {
              ok: false,
              motivo: "txid_tentativa_encerrada",
              erro: "Tentativa anterior encerrada.",
            },
            error: null,
          }),
        },
      });

      const resJanela = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_late_janela_t1",
          event: "TRANSFER_FAILED",
          transfer: { id: "tr_tentativa_1", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockJanela.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_tentativa_1",
            status: "FAILED",
            value: 350,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(resJanela.status).toBe(200);
      expect(await resJanela.text()).toBe("revisao_manual");
      expect(
        mockJanela.rpcCalls.some((c) => c.fn === "marcar_pagamento_reconciliacao_pendente"),
      ).toBe(false);
      expect(
        mockJanela.rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "webhook_reversao_txid_tentativa_encerrada",
        ),
      ).toBe(true);

      // 2) Reenvio repetido do mesmo evento da tentativa anterior → lease já encerrado retorna HTTP 200 sem efeitos
      const mockRepetido = criarMockSupabaseAdmin({
        rpcHandlers: {
          adquirir_lease_webhook: () => ({
            data: { acao: "ja_processado", status_atual: "revisao_manual" },
            error: null,
          }),
        },
      });
      const obterTransferencia = vi.fn();

      const resRep = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_late_janela_t1",
          event: "TRANSFER_FAILED",
          transfer: { id: "tr_tentativa_1", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockRepetido.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: obterTransferencia,
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(resRep.status).toBe(200);
      expect(obterTransferencia).not.toHaveBeenCalled();
      expect(mockRepetido.rpcCalls).toHaveLength(1);
    });
  });

  describe("Rodada Corretiva — Eventos Intermediários Oficiais, BLOCKED, Transições e Eventos Desconhecidos (E.2, E.3 e E.4)", () => {
    it("E.2: processa TRANSFER_CREATED, TRANSFER_PENDING, TRANSFER_IN_BANK_PROCESSING e TRANSFER_BLOCKED consultando GET oficial, persistindo status real e encerrando lease somente após persistência", async () => {
      const casos: Array<{
        event:
          | "TRANSFER_CREATED"
          | "TRANSFER_PENDING"
          | "TRANSFER_IN_BANK_PROCESSING"
          | "TRANSFER_BLOCKED";
        statusOficial: "PENDING" | "BANK_PROCESSING" | "BLOCKED";
      }> = [
        { event: "TRANSFER_CREATED", statusOficial: "PENDING" },
        { event: "TRANSFER_PENDING", statusOficial: "PENDING" },
        { event: "TRANSFER_IN_BANK_PROCESSING", statusOficial: "BANK_PROCESSING" },
        { event: "TRANSFER_BLOCKED", statusOficial: "BLOCKED" },
      ];

      for (const caso of casos) {
        const { supabaseAdmin, rpcCalls } = criarMockSupabaseAdmin({
          pagamentoById: {
            id: "pag_001",
            valor: 350,
            status: "processando",
            txid_parceiro: "tr_interm_001",
          },
        });
        const obterTransferenciaAsaas = vi.fn().mockResolvedValue({
          id: "tr_interm_001",
          status: caso.statusOficial,
          value: 350,
          externalReference: "pag_001",
          failReason: caso.statusOficial === "BLOCKED" ? "Análise de compliance" : null,
        });

        const res = await processarWebhookAsaasRequest(
          criarRequestWebhook({
            id: `evt_${caso.event.toLowerCase()}`,
            event: caso.event,
            transfer: {
              id: "tr_interm_001",
              externalReference: "pag_001",
              status: caso.statusOficial,
            },
          }),
          {
            supabaseAdmin,
            obterCobrancaAsaas: vi.fn(),
            obterTransferenciaAsaas,
            webhookToken: VALID_TOKEN,
            asaasApiKey: API_KEY,
          },
        );

        expect(res.status).toBe(200);
        expect(await res.text()).toBe("ok");
        expect(obterTransferenciaAsaas).toHaveBeenCalledWith("tr_interm_001");

        const idxEfet = rpcCalls.findIndex((c) => c.fn === "efetivar_pagamento_pix_db");
        const idxLease = rpcCalls.findIndex(
          (c) => c.fn === "concluir_lease_webhook" && c.args._status === "processado",
        );
        expect(idxEfet).toBeGreaterThan(0);
        expect(idxLease).toBeGreaterThan(idxEfet);

        expect(rpcCalls[idxEfet]?.args).toMatchObject({
          _pagamento_id: "pag_001",
          _status_final: "processando",
          _status_oficial_asaas: caso.statusOficial,
          _txid: "tr_interm_001",
          _executado_em: null,
          _valor_confirmado_centavos: 35000,
        });
        if (caso.statusOficial === "BLOCKED") {
          expect(rpcCalls[idxEfet]?.args._erro).toBe("Análise de compliance");
        }
        // Jamais gerar reversão, liberação de reserva ou rotação em evento intermediário
        expect(rpcCalls.some((c) => c.fn === "reverter_transferencia_pagamento_pix")).toBe(false);
        expect(rpcCalls.some((c) => c.fn === "liberar_reserva_pagamento_pix")).toBe(false);
        expect(rpcCalls.some((c) => c.fn === "rotacionar_tentativa_pagamento_pix")).toBe(false);
      }
    });

    it("E.4 (1 e 2): transições BLOCKED -> DONE e BLOCKED -> FAILED via webhook concluem corretamente", async () => {
      // BLOCKED -> DONE
      const mockDone = criarMockSupabaseAdmin({
        pagamentoById: {
          id: "pag_001",
          valor: 350,
          status: "processando",
          txid_parceiro: "tr_blk_flow",
        },
      });
      const resBlk = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_blk_1",
          event: "TRANSFER_BLOCKED",
          transfer: { id: "tr_blk_flow", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockDone.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_blk_flow",
            status: "BLOCKED",
            value: 350,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resBlk.status).toBe(200);

      const resDone = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_done_after_blk",
          event: "TRANSFER_DONE",
          transfer: { id: "tr_blk_flow", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockDone.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_blk_flow",
            status: "DONE",
            value: 350,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resDone.status).toBe(200);
      const efetCalls = mockDone.rpcCalls.filter((c) => c.fn === "efetivar_pagamento_pix_db");
      expect(efetCalls).toHaveLength(2);
      expect(efetCalls[0]?.args).toMatchObject({
        _status_final: "processando",
        _status_oficial_asaas: "BLOCKED",
      });
      expect(efetCalls[1]?.args).toMatchObject({
        _status_final: "executado",
        _status_oficial_asaas: "DONE",
      });

      // BLOCKED -> FAILED
      const mockFail = criarMockSupabaseAdmin({
        pagamentoById: {
          id: "pag_001",
          valor: 350,
          status: "processando",
          txid_parceiro: "tr_blk_fail",
        },
      });
      const resFail = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_fail_after_blk",
          event: "TRANSFER_FAILED",
          transfer: { id: "tr_blk_fail", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockFail.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_blk_fail",
            status: "FAILED",
            value: 350,
            externalReference: "pag_001",
            failReason: "Falha após bloqueio",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resFail.status).toBe(200);
      expect(
        mockFail.rpcCalls.find((c) => c.fn === "reverter_transferencia_pagamento_pix")?.args,
      ).toMatchObject({
        _status_final: "falhou",
        _status_oficial_asaas: "FAILED",
        _txid_confirmado: "tr_blk_fail",
      });
    });

    it("E.4 (3 e 4): TRANSFER_DONE já processado + TRANSFER_PENDING ou TRANSFER_BLOCKED atrasado nunca regride estado nem gera débito/estorno", async () => {
      for (const lateEvt of ["TRANSFER_PENDING", "TRANSFER_BLOCKED"] as const) {
        const { supabaseAdmin, rpcCalls } = criarMockSupabaseAdmin({
          pagamentoById: {
            id: "pag_001",
            valor: 350,
            status: "executado",
            txid_parceiro: "tr_already_done",
          },
        });

        // GET oficial já mostra DONE enquanto webhook intermediário atrasado chega
        const res = await processarWebhookAsaasRequest(
          criarRequestWebhook({
            id: `evt_late_${lateEvt.toLowerCase()}`,
            event: lateEvt,
            transfer: { id: "tr_already_done", externalReference: "pag_001" },
          }),
          {
            supabaseAdmin,
            obterCobrancaAsaas: vi.fn(),
            obterTransferenciaAsaas: vi.fn().mockResolvedValue({
              id: "tr_already_done",
              status: "DONE",
              value: 350,
              externalReference: "pag_001",
            }),
            webhookToken: VALID_TOKEN,
            asaasApiKey: API_KEY,
          },
        );

        expect(res.status).toBe(200);
        expect(await res.text()).toBe("ok");
        // Nenhum débito, reversão ou alteração de estado sobre o pagamento já executado
        expect(rpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
        expect(rpcCalls.some((c) => c.fn === "reverter_transferencia_pagamento_pix")).toBe(false);
        expect(rpcCalls.some((c) => c.fn === "marcar_pagamento_reconciliacao_pendente")).toBe(
          false,
        );
      }
    });

    it("E.4 (7): evento intermediário atrasado (TRANSFER_PENDING, TRANSFER_IN_BANK_PROCESSING, TRANSFER_BLOCKED) da tentativa #1 após rotação NÃO altera tentativa #2, reserva ou razão contábil", async () => {
      for (const caso of [
        { event: "TRANSFER_PENDING", status: "PENDING" },
        { event: "TRANSFER_IN_BANK_PROCESSING", status: "BANK_PROCESSING" },
        { event: "TRANSFER_BLOCKED", status: "BLOCKED" },
      ] as const) {
        const { supabaseAdmin, rpcCalls } = criarMockSupabaseAdmin({
          pagamentoById: {
            id: "pag_001",
            valor: 350,
            status: "processando",
            txid_parceiro: "tr_tentativa_2",
          },
        });

        const res = await processarWebhookAsaasRequest(
          criarRequestWebhook({
            id: `evt_old_t1_${caso.event.toLowerCase()}`,
            event: caso.event,
            transfer: { id: "tr_tentativa_1", externalReference: "pag_001" },
          }),
          {
            supabaseAdmin,
            obterCobrancaAsaas: vi.fn(),
            obterTransferenciaAsaas: vi.fn().mockResolvedValue({
              id: "tr_tentativa_1",
              status: caso.status,
              value: 350,
              externalReference: "pag_001",
            }),
            webhookToken: VALID_TOKEN,
            asaasApiKey: API_KEY,
          },
        );

        expect(res.status).toBe(200);
        expect(await res.text()).toBe("revisao_manual");
        expect(rpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
        expect(rpcCalls.some((c) => c.fn === "marcar_pagamento_reconciliacao_pendente")).toBe(
          false,
        );
        expect(
          rpcCalls.some(
            (c) =>
              c.fn === "registrar_divergencia_financeira" &&
              c.args._tipo_inconsistencia === "transferencia_intermediaria_txid_tentativa_antiga",
          ),
        ).toBe(true);
        expect(
          rpcCalls.some(
            (c) => c.fn === "concluir_lease_webhook" && c.args._status === "revisao_manual",
          ),
        ).toBe(true);
      }
    });

    it("E.4 (8, 9 e 10): evento intermediário com externalReference divergente, valor divergente ou ID oficial divergente bloqueia persistência e encaminha para revisão manual", async () => {
      // 8) externalReference divergente
      const mockRef = criarMockSupabaseAdmin({
        pagamentoById: {
          id: "pag_001",
          valor: 350,
          status: "processando",
          txid_parceiro: "tr_div_ref",
        },
      });
      const resRef = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_interm_div_ref",
          event: "TRANSFER_BLOCKED",
          transfer: { id: "tr_div_ref", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockRef.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_div_ref",
            status: "BLOCKED",
            value: 350,
            externalReference: "pag_OUTRO",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resRef.status).toBe(200);
      expect(await resRef.text()).toBe("revisao_manual");
      expect(mockRef.rpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
      expect(
        mockRef.rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "transferencia_intermediaria_referencia_divergente",
        ),
      ).toBe(true);

      // 9) Valor divergente
      const mockVal = criarMockSupabaseAdmin({
        pagamentoById: {
          id: "pag_001",
          valor: 350,
          status: "processando",
          txid_parceiro: "tr_div_val",
        },
      });
      const resVal = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_interm_div_val",
          event: "TRANSFER_IN_BANK_PROCESSING",
          transfer: { id: "tr_div_val", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockVal.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_div_val",
            status: "BANK_PROCESSING",
            value: 350.01,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resVal.status).toBe(200);
      expect(await resVal.text()).toBe("revisao_manual");
      expect(mockVal.rpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
      expect(
        mockVal.rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "transferencia_intermediaria_valor_divergente",
        ),
      ).toBe(true);

      // 10) ID oficial retornado pela API !== ID consultado
      const mockId = criarMockSupabaseAdmin({
        pagamentoById: {
          id: "pag_001",
          valor: 350,
          status: "processando",
          txid_parceiro: "tr_consultado",
        },
      });
      const resId = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_interm_div_id",
          event: "TRANSFER_PENDING",
          transfer: { id: "tr_consultado", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockId.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_OUTRO_ID",
            status: "PENDING",
            value: 350,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resId.status).toBe(200);
      expect(await resId.text()).toBe("revisao_manual");
      expect(mockId.rpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
      expect(
        mockId.rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "transferencia_intermediaria_id_divergente",
        ),
      ).toBe(true);
    });

    it("E.4 (11 e 12): falha de persistência ou perda de lease antes da conclusão retorna HTTP 500 e nunca conclui lease como processado", async () => {
      // 11) Falha de persistência na RPC intermediária
      const mockPersistFail = criarMockSupabaseAdmin({
        pagamentoById: {
          id: "pag_001",
          valor: 350,
          status: "processando",
          txid_parceiro: "tr_err_db",
        },
        rpcHandlers: {
          efetivar_pagamento_pix_db: () => ({
            data: null,
            error: { message: "deadlock detected" },
          }),
        },
      });
      const resErrDb = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_interm_err_db",
          event: "TRANSFER_BLOCKED",
          transfer: { id: "tr_err_db", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockPersistFail.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_err_db",
            status: "BLOCKED",
            value: 350,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resErrDb.status).toBe(500);
      expect(
        mockPersistFail.rpcCalls.some(
          (c) => c.fn === "concluir_lease_webhook" && c.args._status === "processado",
        ),
      ).toBe(false);
      expect(
        mockPersistFail.rpcCalls.some(
          (c) => c.fn === "concluir_lease_webhook" && c.args._status === "falhou",
        ),
      ).toBe(true);

      // 12) Perda do lease antes da conclusão
      const mockLeaseLost = criarMockSupabaseAdmin({
        pagamentoById: {
          id: "pag_001",
          valor: 350,
          status: "processando",
          txid_parceiro: "tr_lease_lost",
        },
        rpcHandlers: {
          concluir_lease_webhook: (args) => {
            if (args._status === "processado") {
              return { data: { ok: false, motivo: "lease_perdido" }, error: null };
            }
            return { data: { ok: false }, error: null };
          },
        },
      });
      const resLost = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_interm_lease_lost",
          event: "TRANSFER_IN_BANK_PROCESSING",
          transfer: { id: "tr_lease_lost", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockLeaseLost.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_lease_lost",
            status: "BANK_PROCESSING",
            value: 350,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resLost.status).toBe(500);
    });

    it("Seção 6: eventos não reconhecidos não produzem efeito financeiro, gravam auditoria persistente e encaminham operação financeira para revisão manual sem travar a fila", async () => {
      // Evento não reconhecido ligado a uma transferência financeira
      const mockFin = criarMockSupabaseAdmin();
      const obterTransferencia = vi.fn();
      const resFin = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_unknown_transfer_future",
          event: "TRANSFER_AWAITING_MANUAL_REVIEW",
          transfer: { id: "tr_unknown_evt", externalReference: "pag_001", status: "SOMETHING" },
        }),
        {
          supabaseAdmin: mockFin.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: obterTransferencia,
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(resFin.status).toBe(200);
      expect(await resFin.text()).toBe("revisao_manual");
      expect(obterTransferencia).not.toHaveBeenCalled();
      expect(mockFin.rpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
      expect(mockFin.rpcCalls.some((c) => c.fn === "reverter_transferencia_pagamento_pix")).toBe(
        false,
      );
      expect(
        mockFin.rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "webhook_evento_nao_reconhecido",
        ),
      ).toBe(true);
      expect(
        mockFin.rpcCalls.some(
          (c) => c.fn === "concluir_lease_webhook" && c.args._status === "revisao_manual",
        ),
      ).toBe(true);

      // Evento não reconhecido sem vínculo financeiro (não trava fila, audita e encerra lease)
      const mockNonFin = criarMockSupabaseAdmin();
      const resNonFin = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_unknown_account_info",
          event: "ACCOUNT_STATUS_CHANGED",
        }),
        {
          supabaseAdmin: mockNonFin.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn(),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(resNonFin.status).toBe(200);
      expect(await resNonFin.text()).toBe("ok");
      expect(
        mockNonFin.rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "webhook_evento_nao_reconhecido",
        ),
      ).toBe(true);
      expect(
        mockNonFin.rpcCalls.some(
          (c) => c.fn === "concluir_lease_webhook" && c.args._status === "processado",
        ),
      ).toBe(true);
    });

    it("Rodada Final — TRANSFER_CREATED atrasado não regride DONE, BANK_PROCESSING, BLOCKED nem tentativa atual pós-rotação e não provoca efeitos financeiros", async () => {
      // 1) DONE (executado) + TRANSFER_CREATED atrasado (API oficial já confirma DONE)
      const mockDoneApiDone = criarMockSupabaseAdmin({
        pagamentoById: {
          id: "pag_001",
          valor: 350,
          status: "executado",
          txid_parceiro: "tr_tc_done",
        },
      });
      const resDoneApiDone = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_tc_late_done_1",
          event: "TRANSFER_CREATED",
          transfer: { id: "tr_tc_done", externalReference: "pag_001", status: "PENDING" },
        }),
        {
          supabaseAdmin: mockDoneApiDone.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_tc_done",
            status: "DONE",
            value: 350,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resDoneApiDone.status).toBe(200);
      expect(await resDoneApiDone.text()).toBe("ok");
      expect(mockDoneApiDone.rpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(
        false,
      );
      expect(
        mockDoneApiDone.rpcCalls.some((c) => c.fn === "reverter_transferencia_pagamento_pix"),
      ).toBe(false);
      expect(mockDoneApiDone.rpcCalls.some((c) => c.fn === "liberar_reserva_pagamento_pix")).toBe(
        false,
      );
      expect(
        mockDoneApiDone.rpcCalls.some((c) => c.fn === "rotacionar_tentativa_pagamento_pix"),
      ).toBe(false);
      expect(
        mockDoneApiDone.rpcCalls.some(
          (c) => c.fn === "concluir_lease_webhook" && c.args._status === "processado",
        ),
      ).toBe(true);

      // 2) DONE (executado) + TRANSFER_CREATED atrasado com API temporariamente defasada (PENDING):
      //    delega para efetivar_pagamento_pix_db sem _executado_em e respeita retorno regressao_ignorada
      const mockDoneApiLag = criarMockSupabaseAdmin({
        pagamentoById: {
          id: "pag_001",
          valor: 350,
          status: "executado",
          txid_parceiro: "tr_tc_done_lag",
        },
        rpcHandlers: {
          efetivar_pagamento_pix_db: () => ({
            data: {
              ok: true,
              status: "executado",
              status_oficial_asaas: "DONE",
              regressao_ignorada: true,
              ja_executado: true,
              debito_inserido: false,
            },
            error: null,
          }),
        },
      });
      const resDoneApiLag = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_tc_late_done_lag",
          event: "TRANSFER_CREATED",
          transfer: { id: "tr_tc_done_lag", externalReference: "pag_001", status: "PENDING" },
        }),
        {
          supabaseAdmin: mockDoneApiLag.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_tc_done_lag",
            status: "PENDING",
            value: 350,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resDoneApiLag.status).toBe(200);
      expect(await resDoneApiLag.text()).toBe("ok");
      expect(
        mockDoneApiLag.rpcCalls.find((c) => c.fn === "efetivar_pagamento_pix_db")?.args,
      ).toMatchObject({
        _pagamento_id: "pag_001",
        _status_final: "processando",
        _status_oficial_asaas: "PENDING",
        _txid: "tr_tc_done_lag",
        _executado_em: null,
        _valor_confirmado_centavos: 35000,
      });
      expect(
        mockDoneApiLag.rpcCalls.some((c) => c.fn === "reverter_transferencia_pagamento_pix"),
      ).toBe(false);
      expect(
        mockDoneApiLag.rpcCalls.some(
          (c) => c.fn === "concluir_lease_webhook" && c.args._status === "processado",
        ),
      ).toBe(true);

      // 3) BANK_PROCESSING e BLOCKED + TRANSFER_CREATED atrasado:
      //    consulta oficial prevalece (sem jamais rebaixar para PENDING quando GET retorna estado avançado)
      for (const statusAvancado of ["BANK_PROCESSING", "BLOCKED"] as const) {
        const mockAvancado = criarMockSupabaseAdmin({
          pagamentoById: {
            id: "pag_001",
            valor: 350,
            status: "processando",
            txid_parceiro: `tr_tc_${statusAvancado.toLowerCase()}`,
          },
        });
        const resAvancado = await processarWebhookAsaasRequest(
          criarRequestWebhook({
            id: `evt_tc_over_${statusAvancado.toLowerCase()}`,
            event: "TRANSFER_CREATED",
            transfer: {
              id: `tr_tc_${statusAvancado.toLowerCase()}`,
              externalReference: "pag_001",
              status: "PENDING",
            },
          }),
          {
            supabaseAdmin: mockAvancado.supabaseAdmin,
            obterCobrancaAsaas: vi.fn(),
            obterTransferenciaAsaas: vi.fn().mockResolvedValue({
              id: `tr_tc_${statusAvancado.toLowerCase()}`,
              status: statusAvancado,
              value: 350,
              externalReference: "pag_001",
              failReason: statusAvancado === "BLOCKED" ? "Bloqueio em análise" : null,
            }),
            webhookToken: VALID_TOKEN,
            asaasApiKey: API_KEY,
          },
        );
        expect(resAvancado.status).toBe(200);
        expect(await resAvancado.text()).toBe("ok");
        expect(
          mockAvancado.rpcCalls.find((c) => c.fn === "efetivar_pagamento_pix_db")?.args,
        ).toMatchObject({
          _status_final: "processando",
          _status_oficial_asaas: statusAvancado,
          _executado_em: null,
        });
        expect(
          mockAvancado.rpcCalls.some((c) => c.fn === "reverter_transferencia_pagamento_pix"),
        ).toBe(false);
        expect(mockAvancado.rpcCalls.some((c) => c.fn === "liberar_reserva_pagamento_pix")).toBe(
          false,
        );
        expect(
          mockAvancado.rpcCalls.some((c) => c.fn === "rotacionar_tentativa_pagamento_pix"),
        ).toBe(false);
      }

      // 4) TRANSFER_IN_BANK_PROCESSING atrasado sobre DONE (fecha matriz dos 4 eventos sobre DONE)
      const mockInBankDone = criarMockSupabaseAdmin({
        pagamentoById: {
          id: "pag_001",
          valor: 350,
          status: "executado",
          txid_parceiro: "tr_inbank_done",
        },
      });
      const resInBankDone = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_inbank_late_done",
          event: "TRANSFER_IN_BANK_PROCESSING",
          transfer: { id: "tr_inbank_done", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockInBankDone.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_inbank_done",
            status: "DONE",
            value: 350,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resInBankDone.status).toBe(200);
      expect(await resInBankDone.text()).toBe("ok");
      expect(mockInBankDone.rpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);

      // 5) Tentativa antiga após rotação de TXID + TRANSFER_CREATED atrasado:
      //    5a) Tentativa #2 já vinculada em txid_parceiro
      const mockOldT1 = criarMockSupabaseAdmin({
        pagamentoById: {
          id: "pag_001",
          valor: 350,
          status: "processando",
          txid_parceiro: "tr_tentativa_2",
        },
      });
      const resOldT1 = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_tc_old_t1_rot",
          event: "TRANSFER_CREATED",
          transfer: { id: "tr_tentativa_1", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockOldT1.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_tentativa_1",
            status: "PENDING",
            value: 350,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resOldT1.status).toBe(200);
      expect(await resOldT1.text()).toBe("revisao_manual");
      expect(mockOldT1.rpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
      expect(
        mockOldT1.rpcCalls.some((c) => c.fn === "marcar_pagamento_reconciliacao_pendente"),
      ).toBe(false);
      expect(
        mockOldT1.rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "transferencia_intermediaria_txid_tentativa_antiga",
        ),
      ).toBe(true);
      expect(
        mockOldT1.rpcCalls.some(
          (c) => c.fn === "concluir_lease_webhook" && c.args._status === "revisao_manual",
        ),
      ).toBe(true);

      //    5b) Janela pós-rotação (txid_parceiro = null) bloqueada pela RPC com txid_tentativa_encerrada
      const mockOldWindow = criarMockSupabaseAdmin({
        pagamentoById: {
          id: "pag_001",
          valor: 350,
          status: "processando",
          txid_parceiro: null,
        },
        rpcHandlers: {
          efetivar_pagamento_pix_db: () => ({
            data: {
              ok: false,
              motivo: "txid_tentativa_encerrada",
              erro: "Evento referente a tentativa Pix anterior já encerrada.",
            },
            error: null,
          }),
        },
      });
      const resOldWindow = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_tc_old_t1_window",
          event: "TRANSFER_CREATED",
          transfer: { id: "tr_tentativa_1", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockOldWindow.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_tentativa_1",
            status: "PENDING",
            value: 350,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resOldWindow.status).toBe(200);
      expect(await resOldWindow.text()).toBe("revisao_manual");
      expect(
        mockOldWindow.rpcCalls.some((c) => c.fn === "marcar_pagamento_reconciliacao_pendente"),
      ).toBe(false);
      expect(
        mockOldWindow.rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia ===
              "webhook_transfer_intermediario_txid_tentativa_encerrada",
        ),
      ).toBe(true);
    });

    it("Rodada Final — Matriz dos 4 eventos intermediários: recebimento duplicado (idempotência de lease), divergência de identidade/valor, falha de persistência e perda de lease em TRANSFER_CREATED", async () => {
      // 1) Recebimento duplicado (idempotência via lease já encerrado) para TODOS os 4 eventos intermediários
      for (const evento of [
        "TRANSFER_CREATED",
        "TRANSFER_PENDING",
        "TRANSFER_IN_BANK_PROCESSING",
        "TRANSFER_BLOCKED",
      ] as const) {
        const mockDup = criarMockSupabaseAdmin({
          rpcHandlers: {
            adquirir_lease_webhook: () => ({
              data: { acao: "ja_processado", status_atual: "processado" },
              error: null,
            }),
          },
        });
        const obterTransferencia = vi.fn();

        const resDup = await processarWebhookAsaasRequest(
          criarRequestWebhook({
            id: `evt_dup_${evento.toLowerCase()}`,
            event: evento,
            transfer: { id: "tr_dup_interm", externalReference: "pag_001" },
          }),
          {
            supabaseAdmin: mockDup.supabaseAdmin,
            obterCobrancaAsaas: vi.fn(),
            obterTransferenciaAsaas: obterTransferencia,
            webhookToken: VALID_TOKEN,
            asaasApiKey: API_KEY,
          },
        );
        expect(resDup.status).toBe(200);
        expect(obterTransferencia).not.toHaveBeenCalled();
        expect(mockDup.rpcCalls).toHaveLength(1);
        expect(mockDup.rpcCalls[0]?.fn).toBe("adquirir_lease_webhook");
      }

      // 2) TRANSFER_CREATED com divergência de identidade (externalReference) e valor
      const mockDivRef = criarMockSupabaseAdmin({
        pagamentoById: {
          id: "pag_001",
          valor: 350,
          status: "processando",
          txid_parceiro: "tr_tc_div_ref",
        },
      });
      const resDivRef = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_tc_div_ref",
          event: "TRANSFER_CREATED",
          transfer: { id: "tr_tc_div_ref", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockDivRef.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_tc_div_ref",
            status: "PENDING",
            value: 350,
            externalReference: "pag_OUTRO",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resDivRef.status).toBe(200);
      expect(await resDivRef.text()).toBe("revisao_manual");
      expect(mockDivRef.rpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
      expect(
        mockDivRef.rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "transferencia_intermediaria_referencia_divergente",
        ),
      ).toBe(true);

      const mockDivVal = criarMockSupabaseAdmin({
        pagamentoById: {
          id: "pag_001",
          valor: 350,
          status: "processando",
          txid_parceiro: "tr_tc_div_val",
        },
      });
      const resDivVal = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_tc_div_val",
          event: "TRANSFER_CREATED",
          transfer: { id: "tr_tc_div_val", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockDivVal.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_tc_div_val",
            status: "PENDING",
            value: 350.05,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resDivVal.status).toBe(200);
      expect(await resDivVal.text()).toBe("revisao_manual");
      expect(mockDivVal.rpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
      expect(
        mockDivVal.rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "transferencia_intermediaria_valor_divergente",
        ),
      ).toBe(true);

      // 3) TRANSFER_CREATED com falha de persistência na RPC -> HTTP 500 e lease liberado como 'falhou'
      const mockErrDb = criarMockSupabaseAdmin({
        pagamentoById: {
          id: "pag_001",
          valor: 350,
          status: "processando",
          txid_parceiro: "tr_tc_err_db",
        },
        rpcHandlers: {
          efetivar_pagamento_pix_db: () => ({
            data: null,
            error: { message: "serialization failure" },
          }),
        },
      });
      const resErrDb = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_tc_err_db",
          event: "TRANSFER_CREATED",
          transfer: { id: "tr_tc_err_db", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockErrDb.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_tc_err_db",
            status: "PENDING",
            value: 350,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resErrDb.status).toBe(500);
      expect(
        mockErrDb.rpcCalls.some(
          (c) => c.fn === "concluir_lease_webhook" && c.args._status === "processado",
        ),
      ).toBe(false);
      expect(
        mockErrDb.rpcCalls.some(
          (c) => c.fn === "concluir_lease_webhook" && c.args._status === "falhou",
        ),
      ).toBe(true);

      // 4) TRANSFER_CREATED com perda/expiração do lease antes da conclusão -> HTTP 500
      const mockLeaseLost = criarMockSupabaseAdmin({
        pagamentoById: {
          id: "pag_001",
          valor: 350,
          status: "processando",
          txid_parceiro: "tr_tc_lease_lost",
        },
        rpcHandlers: {
          concluir_lease_webhook: (args) =>
            args._status === "processado"
              ? { data: { ok: false, motivo: "lease_perdido" }, error: null }
              : { data: { ok: false }, error: null },
        },
      });
      const resLeaseLost = await processarWebhookAsaasRequest(
        criarRequestWebhook({
          id: "evt_tc_lease_lost",
          event: "TRANSFER_CREATED",
          transfer: { id: "tr_tc_lease_lost", externalReference: "pag_001" },
        }),
        {
          supabaseAdmin: mockLeaseLost.supabaseAdmin,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_tc_lease_lost",
            status: "PENDING",
            value: 350,
            externalReference: "pag_001",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resLeaseLost.status).toBe(500);
    });
  });
});
