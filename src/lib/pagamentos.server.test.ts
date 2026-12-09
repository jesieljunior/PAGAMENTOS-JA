/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, vi } from "vitest";

import {
  AsaasError,
  validarAmbienteCredencialAsaas,
  type TransferenciaAsaas,
} from "./asaas.server.ts";
import {
  enviarPix,
  reconciliarPagamentoPix,
  validarTransicaoPagamento,
} from "./pagamentos.server.ts";

function criarPagamentoFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "pag_001",
    valor: 350.0,
    status: "pendente",
    tentativas: 0,
    txid_parceiro: null,
    fechamento_id: "fech_001",
    chave_idempotencia: "idem-pag-001",
    fechamentos: {
      escala_id: "esc_001",
      escalas: {
        freelancers: { nome: "Ana Silva", chave_pix: "ana@pix.test" },
        equipes: {
          evento_id: "ev_001",
          eventos: { nome: "Festival Sul", empresa_id: "emp_001" },
        },
      },
    },
    ...overrides,
  };
}

function criarMockSupabasePix(opcoes: {
  pagamento: any;
  saldo?: number;
  rpcHandlers?: Record<string, (args: any) => any>;
}) {
  const rpcCalls: Array<{ fn: string; args: any }> = [];
  const updates: Array<{ table: string; data: any }> = [];

  const rpc = vi.fn(async (fn: string, args: any) => {
    rpcCalls.push({ fn, args });
    if (opcoes.rpcHandlers?.[fn]) {
      return await opcoes.rpcHandlers[fn](args);
    }
    if (fn === "empresa_fiscal_validada") return { data: true, error: null };
    if (fn === "saldo_empresa") return { data: opcoes.saldo ?? 1000, error: null };
    if (fn === "iniciar_processamento_pagamento_pix") {
      return { data: { ok: true, valor: opcoes.pagamento.valor }, error: null };
    }
    if (fn === "efetivar_pagamento_pix_db") return { data: { ok: true }, error: null };
    if (fn === "marcar_pagamento_reconciliacao_pendente")
      return { data: { ok: true }, error: null };
    if (fn === "reverter_transferencia_pagamento_pix") return { data: { ok: true }, error: null };
    return { data: { ok: true }, error: null };
  });

  const from = vi.fn((table: string) => {
    const builder: any = {
      select: () => builder,
      update: (data: any) => {
        updates.push({ table, data });
        return builder;
      },
      eq: () => builder,
      in: () => builder,
      maybeSingle: async () => ({ data: opcoes.pagamento, error: null }),
      then: (resolve: any, reject: any) =>
        Promise.resolve({ data: null, error: null }).then(resolve, reject),
    };
    return builder;
  });

  return { supabase: { rpc, from }, rpcCalls, updates };
}

describe("Pagamentos Pix: Reconciliação, Máquina de Estados e Ambiente (ACH-05, ACH-11, QA-032)", () => {
  describe("ACH-11: Separação entre falha confirmada e reconciliação pendente", () => {
    it("marca como 'falhou' quando Asaas devolve rejeição definitiva 4xx antes da criação", async () => {
      const { supabase, rpcCalls, updates } = criarMockSupabasePix({
        pagamento: criarPagamentoFixture(),
      });

      await expect(
        enviarPix(supabase, "pag_001", "emp_001", {
          exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
          buscarTransferenciasPorReferencia: vi.fn().mockResolvedValue([]),
          transferirPix: vi
            .fn()
            .mockRejectedValue(new AsaasError("Chave Pix inválida no DICT.", 400)),
        }),
      ).rejects.toThrow(/Chave Pix inválida/);

      expect(updates).toContainEqual({
        table: "pagamentos",
        data: { status: "falhou", erro: "Chave Pix inválida no DICT." },
      });
      expect(rpcCalls.some((c) => c.fn === "marcar_pagamento_reconciliacao_pendente")).toBe(false);
    });

    it("marca como 'reconciliacao_pendente' em timeout/5xx/erro de rede (resultado desconhecido)", async () => {
      const { supabase, rpcCalls, updates } = criarMockSupabasePix({
        pagamento: criarPagamentoFixture(),
      });

      await expect(
        enviarPix(supabase, "pag_001", "emp_001", {
          exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
          buscarTransferenciasPorReferencia: vi.fn().mockResolvedValue([]),
          transferirPix: vi.fn().mockRejectedValue(new AsaasError("Gateway Timeout", 504)),
        }),
      ).rejects.toThrow(/Gateway Timeout/);

      const recCall = rpcCalls.find((c) => c.fn === "marcar_pagamento_reconciliacao_pendente");
      expect(recCall).toBeDefined();
      expect(recCall?.args._pagamento_id).toBe("pag_001");
      expect(updates.some((u) => u.data?.status === "falhou")).toBe(false);
    });

    it("marca como 'reconciliacao_pendente' preservando txid se efetivar_pagamento_pix_db falhar pós-Asaas", async () => {
      const { supabase, rpcCalls } = criarMockSupabasePix({
        pagamento: criarPagamentoFixture(),
        rpcHandlers: {
          efetivar_pagamento_pix_db: () => ({
            data: null,
            error: { message: "connection lost during commit" },
          }),
        },
      });

      await expect(
        enviarPix(supabase, "pag_001", "emp_001", {
          exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
          buscarTransferenciasPorReferencia: vi.fn().mockResolvedValue([]),
          transferirPix: vi.fn().mockResolvedValue({
            id: "tr_asaas_777",
            status: "DONE",
            value: 350,
          } satisfies TransferenciaAsaas),
        }),
      ).rejects.toThrow(/connection lost/);

      const recCall = rpcCalls.find((c) => c.fn === "marcar_pagamento_reconciliacao_pendente");
      expect(recCall?.args._txid).toBe("tr_asaas_777");
    });

    it("bloqueia novo envio direto para pagamento em reconciliacao_pendente", async () => {
      const { supabase } = criarMockSupabasePix({
        pagamento: criarPagamentoFixture({ status: "reconciliacao_pendente" }),
      });
      const transferirPix = vi.fn();

      await expect(
        enviarPix(supabase, "pag_001", "emp_001", {
          exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
          transferirPix,
        }),
      ).rejects.toThrow(/aguarda reconciliação no Asaas/);

      expect(transferirPix).not.toHaveBeenCalled();
    });

    it("em retentativa, consulta Asaas por externalReference e reutiliza transferência ativa sem disparar segundo Pix", async () => {
      const { supabase, rpcCalls } = criarMockSupabasePix({
        pagamento: criarPagamentoFixture({ status: "pendente", tentativas: 1 }),
      });

      const transferirPix = vi.fn();
      const buscarTransferenciasPorReferencia = vi
        .fn()
        .mockResolvedValue([
          { id: "tr_ja_criada", status: "DONE", value: 350 } satisfies TransferenciaAsaas,
        ]);

      const res = await enviarPix(supabase, "pag_001", "emp_001", {
        exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
        buscarTransferenciasPorReferencia,
        transferirPix,
      });

      expect(buscarTransferenciasPorReferencia).toHaveBeenCalledWith("pag_001");
      expect(transferirPix).not.toHaveBeenCalled();
      expect(res).toEqual({ ok: true, txid: "tr_ja_criada", status: "executado", taxa: 0 });
      expect(
        rpcCalls.some(
          (c) => c.fn === "efetivar_pagamento_pix_db" && c.args._txid === "tr_ja_criada",
        ),
      ).toBe(true);
    });
  });

  describe("reconciliarPagamentoPix", () => {
    it("liquida como executado quando o Asaas confirma transferência DONE", async () => {
      const { supabase, rpcCalls } = criarMockSupabasePix({
        pagamento: criarPagamentoFixture({ status: "reconciliacao_pendente" }),
      });

      const res = await reconciliarPagamentoPix(supabase, "pag_001", "emp_001", {
        buscarTransferenciasPorReferencia: vi
          .fn()
          .mockResolvedValue([{ id: "tr_done_1", status: "DONE", value: 350 }]),
      });

      expect(res.status).toBe("executado");
      expect(res.txid).toBe("tr_done_1");
      expect(
        rpcCalls.some(
          (c) => c.fn === "efetivar_pagamento_pix_db" && c.args._status_final === "executado",
        ),
      ).toBe(true);
    });

    it("estorna e recompõe saldo quando o Asaas indica REVERSED", async () => {
      const { supabase, rpcCalls } = criarMockSupabasePix({
        pagamento: criarPagamentoFixture({ status: "reconciliacao_pendente" }),
      });

      const res = await reconciliarPagamentoPix(supabase, "pag_001", "emp_001", {
        buscarTransferenciasPorReferencia: vi
          .fn()
          .mockResolvedValue([
            { id: "tr_rev_1", status: "REVERSED", failReason: "Conta encerrada" },
          ]),
      });

      expect(res.status).toBe("estornado");
      expect(
        rpcCalls.some(
          (c) =>
            c.fn === "reverter_transferencia_pagamento_pix" && c.args._status_final === "estornado",
        ),
      ).toBe(true);
    });

    it("libera para pendente quando o Asaas confirma ausência de transferências", async () => {
      const { supabase, updates } = criarMockSupabasePix({
        pagamento: criarPagamentoFixture({ status: "reconciliacao_pendente" }),
      });

      const res = await reconciliarPagamentoPix(supabase, "pag_001", "emp_001", {
        buscarTransferenciasPorReferencia: vi.fn().mockResolvedValue([]),
      });

      expect(res.status).toBe("pendente");
      expect(res.txid).toBeNull();
      expect(updates.some((u) => u.table === "pagamentos" && u.data?.status === "pendente")).toBe(
        true,
      );
    });
  });

  describe("QA-045..QA-050: Matriz de transições da máquina de estados de pagamentos", () => {
    it("bloqueia regressões a partir de executado, estornado, falhou e reconciliacao_pendente", () => {
      expect(validarTransicaoPagamento("executado", "pendente")).not.toBeNull();
      expect(validarTransicaoPagamento("executado", "processando")).not.toBeNull();
      expect(validarTransicaoPagamento("executado", "falhou")).not.toBeNull();
      expect(validarTransicaoPagamento("executado", "estornado")).toBeNull();

      expect(validarTransicaoPagamento("estornado", "executado")).not.toBeNull();
      expect(validarTransicaoPagamento("estornado", "pendente")).not.toBeNull();

      expect(validarTransicaoPagamento("falhou", "executado")).not.toBeNull();
      expect(
        validarTransicaoPagamento("falhou", "executado", { txidConfirmado: "tr_123" }),
      ).toBeNull();

      expect(validarTransicaoPagamento("reconciliacao_pendente", "processando")).not.toBeNull();
      expect(validarTransicaoPagamento("reconciliacao_pendente", "pendente")).toBeNull();
      expect(validarTransicaoPagamento("reconciliacao_pendente", "executado")).toBeNull();
    });
  });

  describe("QA-032: Separação de ambiente sandbox vs produção no Asaas", () => {
    it("bloqueia chave sandbox configurada em ambiente de produção", () => {
      expect(() =>
        validarAmbienteCredencialAsaas("$aact_hmlg_chave_sandbox", "producao", "production"),
      ).toThrow(/sandbox.*produção/i);
      expect(() =>
        validarAmbienteCredencialAsaas("sandbox_key_123", "production", "production"),
      ).toThrow(/sandbox.*produção/i);
      expect(() =>
        validarAmbienteCredencialAsaas("$aact_prod_chave_real", "producao", "production"),
      ).not.toThrow();
      expect(() =>
        validarAmbienteCredencialAsaas("$aact_hmlg_chave_sandbox", "sandbox", "development"),
      ).not.toThrow();
    });
  });
});
