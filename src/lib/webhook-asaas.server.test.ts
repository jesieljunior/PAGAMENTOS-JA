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
            externalReference: "pag_001",
            failReason: "Chave encerrada",
          }),
          webhookToken: VALID_TOKEN,
          asaasApiKey: API_KEY,
        },
      );

      expect(res.status).toBe(500);
      expect(rpcCalls.some((c) => c.fn === "reverter_transferencia_pagamento_pix")).toBe(true);
      expect(tableCalls.some((t) => t.table === "movimentos_saldo")).toBe(false);
      expect(tableCalls.some((t) => t.table === "pagamentos" && t.op === "update")).toBe(false);
    });
  });
});
