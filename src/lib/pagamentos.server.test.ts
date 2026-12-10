/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, vi } from "vitest";

import {
  AsaasError,
  buscarTransferenciaConfirmadaNoAsaas,
  EVENTOS_WEBHOOK_TRANSFERENCIA_INTERMEDIARIOS_ASAAS,
  EVENTOS_WEBHOOK_TRANSFERENCIA_LEGADO_ASAAS,
  EVENTOS_WEBHOOK_TRANSFERENCIA_OFICIAL_ASAAS,
  STATUS_TENTATIVA_INTERNO_DESCONHECIDO,
  STATUS_TRANSFERENCIA_COMPATIBILIDADE_ASAAS,
  STATUS_TRANSFERENCIA_OFICIAL_ASAAS,
  validarAmbienteCredencialAsaas,
  type TransferenciaAsaas,
} from "./asaas.server.ts";
import {
  classificarStatusTransferenciaAsaas,
  ErroAuditoriaFinanceira,
  ErroReconciliacaoPendente,
  enviarPix,
  monitorarReservasProlongadas,
  reconciliarPagamentoPix,
  registrarDivergenciaPagamento,
  validarTransicaoPagamento,
} from "./pagamentos.server.ts";

function criarPagamentoFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "pag_001",
    valor: 350.0,
    status: "pendente",
    tentativas: 0,
    txid_parceiro: null,
    parceiro_transferencia_id: null,
    criado_em: "2026-12-09T10:00:00.000Z",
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

function criarMockSupabasePair(opcoes: {
  pagamento: any;
  rpcHandlers?: Record<string, (args: any) => any>;
}) {
  const userRpcCalls: Array<{ fn: string; args: any }> = [];
  const adminRpcCalls: Array<{ fn: string; args: any }> = [];
  const adminUpdates: Array<{ table: string; data: any }> = [];

  const createRpc = (bucket: Array<{ fn: string; args: any }>) =>
    vi.fn(async (fn: string, args: any) => {
      bucket.push({ fn, args });
      if (opcoes.rpcHandlers?.[fn]) {
        return await opcoes.rpcHandlers[fn](args);
      }
      if (fn === "empresa_fiscal_validada") return { data: true, error: null };
      if (fn === "iniciar_processamento_pagamento_pix") {
        return {
          data: {
            ok: true,
            reserva_id: "res_1",
            valor: opcoes.pagamento.valor,
            valor_centavos: 35000,
          },
          error: null,
        };
      }
      if (fn === "efetivar_pagamento_pix_db") return { data: { ok: true }, error: null };
      if (fn === "registrar_txid_pagamento_pix") {
        return { data: { ok: true, txid: args._txid, persistido: true }, error: null };
      }
      if (fn === "registrar_divergencia_financeira") {
        return { data: { ok: true, inconsistencia_id: "inc_1" }, error: null };
      }
      if (fn === "marcar_pagamento_reconciliacao_pendente")
        return { data: { ok: true, status: "reconciliacao_pendente" }, error: null };
      if (fn === "liberar_reserva_pagamento_pix")
        return {
          data: { ok: true, status: args._status_final, reservas_liberadas: 1 },
          error: null,
        };
      if (fn === "reverter_transferencia_pagamento_pix") return { data: { ok: true }, error: null };
      if (fn === "rotacionar_tentativa_pagamento_pix") {
        return {
          data: {
            ok: true,
            pronto_para_nova_tentativa: true,
            txid_anterior_arquivado: args._txid_anterior,
            proxima_tentativa_numero: 2,
          },
          error: null,
        };
      }
      return { data: { ok: true }, error: null };
    });

  const makeFrom = (updatesBucket?: Array<{ table: string; data: any }>) =>
    vi.fn((table: string) => {
      const builder: any = {
        select: () => builder,
        update: (data: any) => {
          updatesBucket?.push({ table, data });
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

  return {
    supabaseUser: { rpc: createRpc(userRpcCalls), from: makeFrom() },
    supabaseAdmin: { rpc: createRpc(adminRpcCalls), from: makeFrom(adminUpdates) },
    userRpcCalls,
    adminRpcCalls,
    adminUpdates,
  };
}

describe("Pagamentos Pix & Reconciliação Documentada Asaas (Etapas 2, 3, 4 e 5)", () => {
  describe("Etapa 2.1: buscarTransferenciaConfirmadaNoAsaas (ID direto + paginação completa + validação estrita)", () => {
    it("consulta GET /transfers/{id} diretamente quando transferenciaId está persistido", async () => {
      const obterPorId = vi.fn().mockResolvedValue({
        id: "tr_123",
        status: "DONE",
        value: 350,
        externalReference: "pag_001",
        pixAddressKey: "ana@pix.test",
      } satisfies TransferenciaAsaas);
      const listarPaginado = vi.fn();

      const res = await buscarTransferenciaConfirmadaNoAsaas(
        {
          pagamentoId: "pag_001",
          valorEsperadoCentavos: 35000,
          chavePixEsperada: "ana@pix.test",
          transferenciaId: "tr_123",
        },
        { obterTransferenciaAsaas: obterPorId, listarTransferenciasAsaasPaginado: listarPaginado },
      );

      expect(obterPorId).toHaveBeenCalledWith("tr_123");
      expect(listarPaginado).not.toHaveBeenCalled();
      expect(res.status).toBe("encontrada");
      if (res.status === "encontrada") {
        expect(res.valorCentavos).toBe(35000);
      }
    });

    it("Cenário 12: rejeita transferência com externalReference de outro pagamento (mesmo com mesmo valor)", async () => {
      const res = await buscarTransferenciaConfirmadaNoAsaas(
        {
          pagamentoId: "pag_001",
          valorEsperadoCentavos: 35000,
          chavePixEsperada: "ana@pix.test",
          transferenciaId: "tr_outro",
        },
        {
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_outro",
            status: "DONE",
            value: 350,
            externalReference: "pag_OUTRO_999",
          }),
        },
      );

      expect(res.status).toBe("ambigua");
      if (res.status === "ambigua") {
        expect(res.motivo).toMatch(/Referência externa divergente/i);
      }
    });

    it("Cenário 13: rejeita transferência encontrada com valor divergente", async () => {
      const res = await buscarTransferenciaConfirmadaNoAsaas(
        {
          pagamentoId: "pag_001",
          valorEsperadoCentavos: 35000,
          chavePixEsperada: "ana@pix.test",
        },
        {
          listarTransferenciasAsaasPaginado: vi.fn().mockResolvedValue({
            data: [
              {
                id: "tr_val_err",
                status: "DONE",
                value: 349.99,
                externalReference: "pag_001",
                pixAddressKey: "ana@pix.test",
              },
            ],
            hasMore: false,
          }),
        },
      );

      expect(res.status).toBe("ambigua");
      if (res.status === "ambigua") {
        expect(res.motivo).toMatch(/diverge do pagamento/i);
      }
    });

    it("rejeita transferência cujo destinatário Pix diverge do colaborador", async () => {
      const res = await buscarTransferenciaConfirmadaNoAsaas(
        {
          pagamentoId: "pag_001",
          valorEsperadoCentavos: 35000,
          chavePixEsperada: "ana@pix.test",
        },
        {
          listarTransferenciasAsaasPaginado: vi.fn().mockResolvedValue({
            data: [
              {
                id: "tr_dest_err",
                status: "DONE",
                value: 350,
                externalReference: "pag_001",
                pixAddressKey: "invasor@pix.test",
              },
            ],
            hasMore: false,
          }),
        },
      );

      expect(res.status).toBe("ambigua");
      if (res.status === "ambigua") {
        expect(res.motivo).toMatch(/Destinatário Pix/i);
      }
    });

    it("Cenário 14 e 16: percorre TODAS as páginas e só retorna inexistente quando hasMore=false sem correspondência", async () => {
      const listarPaginado = vi
        .fn()
        .mockResolvedValueOnce({
          data: [{ id: "tr_a", status: "DONE", value: 350, externalReference: "pag_999" }],
          hasMore: true,
        })
        .mockResolvedValueOnce({
          data: [{ id: "tr_b", status: "DONE", value: 350, externalReference: "pag_888" }],
          hasMore: false,
        });

      const res = await buscarTransferenciaConfirmadaNoAsaas(
        {
          pagamentoId: "pag_001",
          valorEsperadoCentavos: 35000,
          chavePixEsperada: "ana@pix.test",
        },
        { listarTransferenciasAsaasPaginado: listarPaginado },
      );

      expect(listarPaginado).toHaveBeenCalledTimes(2);
      expect(res).toEqual({
        status: "inexistente",
        consultaCompleta: true,
        paginasVerificadas: 2,
      });
    });

    it("Cenário 15: retorna incompleta quando paginação excede teto ou falha na rede", async () => {
      const resTeto = await buscarTransferenciaConfirmadaNoAsaas(
        {
          pagamentoId: "pag_001",
          valorEsperadoCentavos: 35000,
          maxPaginas: 2,
        },
        {
          listarTransferenciasAsaasPaginado: vi.fn().mockResolvedValue({
            data: [{ id: "tr_x", status: "DONE", value: 10, externalReference: "outro" }],
            hasMore: true,
          }),
        },
      );
      expect(resTeto.status).toBe("incompleta");
      expect(resTeto.consultaCompleta).toBe(false);

      const resRede = await buscarTransferenciaConfirmadaNoAsaas(
        {
          pagamentoId: "pag_001",
          valorEsperadoCentavos: 35000,
        },
        {
          listarTransferenciasAsaasPaginado: vi
            .fn()
            .mockRejectedValue(new AsaasError("Timeout", 504)),
        },
      );
      expect(resRede.status).toBe("incompleta");
      expect(resRede.consultaCompleta).toBe(false);
    });
  });

  describe("ACH-11 & Etapas 1, 3, 5: Orquestração enviarPix com reserva e service_role", () => {
    it("libera reserva e marca 'falhou' via service_role em rejeição confirmada 4xx antes do envio", async () => {
      const { supabaseUser, supabaseAdmin, userRpcCalls, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture(),
      });

      await expect(
        enviarPix(supabaseUser, "pag_001", "emp_001", {
          supabaseAdmin,
          exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
          transferirPix: vi
            .fn()
            .mockRejectedValue(new AsaasError("Chave Pix inválida no DICT.", 400)),
        }),
      ).rejects.toThrow(/Chave Pix inválida/);

      expect(userRpcCalls.some((c) => c.fn === "iniciar_processamento_pagamento_pix")).toBe(true);
      // Liberação de reserva executada via service_role (supabaseAdmin), nunca pelo user client
      expect(adminRpcCalls).toContainEqual({
        fn: "liberar_reserva_pagamento_pix",
        args: {
          _pagamento_id: "pag_001",
          _status_final: "falhou",
          _motivo: "Chave Pix inválida no DICT.",
        },
      });
      expect(adminRpcCalls.some((c) => c.fn === "marcar_pagamento_reconciliacao_pendente")).toBe(
        false,
      );
    });

    it("Cenário 11: em timeout/5xx marca reconciliacao_pendente via service_role mantendo reserva ativa", async () => {
      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture(),
      });

      await expect(
        enviarPix(supabaseUser, "pag_001", "emp_001", {
          supabaseAdmin,
          exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
          transferirPix: vi.fn().mockRejectedValue(new AsaasError("Gateway Timeout", 504)),
        }),
      ).rejects.toThrow(/Gateway Timeout/);

      expect(adminRpcCalls.some((c) => c.fn === "marcar_pagamento_reconciliacao_pendente")).toBe(
        true,
      );
      expect(adminRpcCalls.some((c) => c.fn === "liberar_reserva_pagamento_pix")).toBe(false);
    });

    it("persiste txid imediatamente via RPC confirmada após POST /transfers, consulta GET oficial e preserva em reconciliacao_pendente se efetivação falhar", async () => {
      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture(),
        rpcHandlers: {
          efetivar_pagamento_pix_db: () => ({
            data: null,
            error: { message: "connection lost during commit" },
          }),
        },
      });

      const buscarTransferenciaConfirmada = vi.fn().mockResolvedValue({
        status: "encontrada",
        consultaCompleta: true,
        valorCentavos: 35000,
        transferencia: {
          id: "tr_asaas_777",
          status: "DONE",
          value: 350,
          externalReference: "pag_001",
          pixAddressKey: "ana@pix.test",
        },
      });

      await expect(
        enviarPix(supabaseUser, "pag_001", "emp_001", {
          supabaseAdmin,
          exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
          buscarTransferenciaConfirmada,
          transferirPix: vi.fn().mockResolvedValue({
            id: "tr_asaas_777",
            status: "DONE",
            value: 350,
            externalReference: "pag_001",
          } satisfies TransferenciaAsaas),
        }),
      ).rejects.toThrow(/connection lost/);

      expect(buscarTransferenciaConfirmada).toHaveBeenCalledWith(
        expect.objectContaining({
          pagamentoId: "pag_001",
          transferenciaId: "tr_asaas_777",
          valorEsperadoCentavos: 35000,
        }),
      );
      expect(
        adminRpcCalls.some(
          (c) =>
            c.fn === "registrar_txid_pagamento_pix" &&
            c.args._pagamento_id === "pag_001" &&
            c.args._txid === "tr_asaas_777",
        ),
      ).toBe(true);
      const recCall = adminRpcCalls.find((c) => c.fn === "marcar_pagamento_reconciliacao_pendente");
      expect(recCall?.args._txid).toBe("tr_asaas_777");
      expect(adminRpcCalls.some((c) => c.fn === "liberar_reserva_pagamento_pix")).toBe(false);
    });

    it("em retentativa, reutiliza transferência encontrada sem disparar segundo Pix e passa valor em centavos", async () => {
      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({ status: "pendente", tentativas: 1 }),
      });

      const transferirPix = vi.fn();
      const buscarTransferenciaConfirmada = vi.fn().mockResolvedValue({
        status: "encontrada",
        consultaCompleta: true,
        valorCentavos: 35000,
        transferencia: {
          id: "tr_ja_criada",
          status: "DONE",
          value: 350,
          externalReference: "pag_001",
        },
      });

      const res = await enviarPix(supabaseUser, "pag_001", "emp_001", {
        supabaseAdmin,
        exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
        buscarTransferenciaConfirmada,
        transferirPix,
      });

      expect(transferirPix).not.toHaveBeenCalled();
      expect(res).toEqual({ ok: true, txid: "tr_ja_criada", status: "executado", taxa: 0 });
      expect(
        adminRpcCalls.some(
          (c) =>
            c.fn === "efetivar_pagamento_pix_db" &&
            c.args._txid === "tr_ja_criada" &&
            c.args._valor_confirmado_centavos === 35000,
        ),
      ).toBe(true);
    });

    it("rejeita valor com mais de 2 casas decimais antes de qualquer reserva ou chamada ao Asaas (Etapa 5)", async () => {
      const { supabaseUser, supabaseAdmin, userRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({ valor: 350.999 }),
      });
      const transferirPix = vi.fn();

      await expect(
        enviarPix(supabaseUser, "pag_001", "emp_001", {
          supabaseAdmin,
          transferirPix,
        }),
      ).rejects.toThrow(/padrão seguro em centavos/i);

      expect(userRpcCalls).toHaveLength(0);
      expect(transferirPix).not.toHaveBeenCalled();
    });
  });

  describe("reconciliarPagamentoPix (Etapa 2.3)", () => {
    it("Cenário 15: mantém reconciliacao_pendente (e reserva ativa) se consulta for incompleta ou ambígua", async () => {
      for (const busca of [
        {
          status: "incompleta" as const,
          consultaCompleta: false as const,
          motivo: "Timeout pag 2",
        },
        {
          status: "ambigua" as const,
          consultaCompleta: true,
          candidatas: [],
          motivo: "Valor divergente",
        },
      ]) {
        const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
          pagamento: criarPagamentoFixture({ status: "reconciliacao_pendente" }),
        });

        const res = await reconciliarPagamentoPix(supabaseUser, "pag_001", "emp_001", {
          supabaseAdmin,
          buscarTransferenciaConfirmada: vi.fn().mockResolvedValue(busca),
        });

        expect(res.status).toBe("reconciliacao_pendente");
        expect(adminRpcCalls.some((c) => c.fn === "liberar_reserva_pagamento_pix")).toBe(false);
        expect(adminRpcCalls.some((c) => c.fn === "marcar_pagamento_reconciliacao_pendente")).toBe(
          true,
        );
      }
    });

    it("Cenário 16: libera reserva para pendente SOMENTE após consulta completa confirmar ausência", async () => {
      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({ status: "reconciliacao_pendente" }),
      });

      const res = await reconciliarPagamentoPix(supabaseUser, "pag_001", "emp_001", {
        supabaseAdmin,
        buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
          status: "inexistente",
          consultaCompleta: true,
          paginasVerificadas: 3,
        }),
      });

      expect(res.status).toBe("pendente");
      expect(
        adminRpcCalls.some(
          (c) => c.fn === "liberar_reserva_pagamento_pix" && c.args._status_final === "pendente",
        ),
      ).toBe(true);
    });

    it("consolida como executado via service_role quando Asaas confirma DONE com valor exato", async () => {
      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({ status: "reconciliacao_pendente" }),
      });

      const res = await reconciliarPagamentoPix(supabaseUser, "pag_001", "emp_001", {
        supabaseAdmin,
        buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
          status: "encontrada",
          consultaCompleta: true,
          valorCentavos: 35000,
          transferencia: {
            id: "tr_done_1",
            status: "DONE",
            value: 350,
            externalReference: "pag_001",
          },
        }),
      });

      expect(res.status).toBe("executado");
      expect(res.txid).toBe("tr_done_1");
      expect(
        adminRpcCalls.some(
          (c) =>
            c.fn === "efetivar_pagamento_pix_db" &&
            c.args._status_final === "executado" &&
            c.args._valor_confirmado_centavos === 35000,
        ),
      ).toBe(true);
    });

    it("estorna via service_role quando Asaas confirma REVERSED", async () => {
      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({ status: "reconciliacao_pendente" }),
      });

      const res = await reconciliarPagamentoPix(supabaseUser, "pag_001", "emp_001", {
        supabaseAdmin,
        buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
          status: "encontrada",
          consultaCompleta: true,
          valorCentavos: 35000,
          transferencia: {
            id: "tr_rev_1",
            status: "REVERSED",
            value: 350,
            externalReference: "pag_001",
            failReason: "Conta encerrada",
          },
        }),
      });

      expect(res.status).toBe("estornado");
      expect(
        adminRpcCalls.some(
          (c) =>
            c.fn === "reverter_transferencia_pagamento_pix" && c.args._status_final === "estornado",
        ),
      ).toBe(true);
    });
  });

  describe("QA-045..QA-050 & QA-032: Máquina de estados e ambiente Asaas", () => {
    it("bloqueia regressões e exige txid para status executado", () => {
      expect(validarTransicaoPagamento("executado", "pendente")).not.toBeNull();
      expect(validarTransicaoPagamento("executado", "processando")).not.toBeNull();
      expect(validarTransicaoPagamento("executado", "falhou")).not.toBeNull();
      expect(validarTransicaoPagamento("executado", "estornado")).toBeNull();
      expect(
        validarTransicaoPagamento("estornado", "executado", { txidConfirmado: "tr_1" }),
      ).not.toBeNull();
      expect(validarTransicaoPagamento("pendente", "executado")).not.toBeNull();
      expect(
        validarTransicaoPagamento("reconciliacao_pendente", "executado", {
          txidConfirmado: "tr_1",
        }),
      ).toBeNull();
    });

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
    });
  });

  describe("Rodada Final P1: Persistência confirmada de txid, 404/ID divergente, estados completos de reconciliação e reservas antigas", () => {
    it("Cenário 4 (consulta direta): buscarTransferenciaConfirmadaNoAsaas rejeita ID retornado divergente do ID consultado", async () => {
      const res = await buscarTransferenciaConfirmadaNoAsaas(
        {
          pagamentoId: "pag_001",
          valorEsperadoCentavos: 35000,
          transferenciaId: "tr_esperado",
        },
        {
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_OUTRO_ID",
            status: "DONE",
            value: 350,
            externalReference: "pag_001",
          }),
        },
      );

      expect(res.status).toBe("ambigua");
      if (res.status === "ambigua") {
        expect(res.motivo).toMatch(/diverge do ID consultado/i);
      }
    });

    it("Cenário 24: 404 para txid já persistido retorna incompleta (NUNCA inexistente) e reconciliação mantém reserva com auditoria", async () => {
      const resBusca = await buscarTransferenciaConfirmadaNoAsaas(
        {
          pagamentoId: "pag_001",
          valorEsperadoCentavos: 35000,
          transferenciaId: "tr_persistido_404",
        },
        {
          obterTransferenciaAsaas: vi
            .fn()
            .mockRejectedValue(new AsaasError("Transfer not found", 404)),
        },
      );
      expect(resBusca.status).toBe("incompleta");
      expect(resBusca.consultaCompleta).toBe(false);

      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({
          status: "reconciliacao_pendente",
          txid_parceiro: "tr_persistido_404",
        }),
      });

      const resRec = await reconciliarPagamentoPix(supabaseUser, "pag_001", "emp_001", {
        supabaseAdmin,
        buscarTransferenciaConfirmada: vi.fn().mockResolvedValue(resBusca),
      });

      expect(resRec.status).toBe("reconciliacao_pendente");
      expect(adminRpcCalls.some((c) => c.fn === "liberar_reserva_pagamento_pix")).toBe(false);
      expect(
        adminRpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "reconciliacao_txid_persistido_indisponivel",
        ),
      ).toBe(true);
    });

    it("Cenário 21: falha na persistência confirmada do txid aborta sem criar novo Pix, registra auditoria e mantém reserva ativa", async () => {
      const transferirPix = vi.fn().mockResolvedValue({
        id: "tr_criado_sem_persist",
        status: "DONE",
        value: 350,
        externalReference: "pag_001",
      } satisfies TransferenciaAsaas);

      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture(),
        rpcHandlers: {
          registrar_txid_pagamento_pix: () => ({
            data: null,
            error: { message: "write timeout on pagamentos" },
          }),
        },
      });

      await expect(
        enviarPix(supabaseUser, "pag_001", "emp_001", {
          supabaseAdmin,
          exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
          transferirPix,
        }),
      ).rejects.toThrow(/não foi possível confirmar a persistência local do txid/i);

      expect(transferirPix).toHaveBeenCalledTimes(1);
      expect(adminRpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
      expect(adminRpcCalls.some((c) => c.fn === "liberar_reserva_pagamento_pix")).toBe(false);
      expect(
        adminRpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "falha_persistencia_txid_pix",
        ),
      ).toBe(true);
      expect(
        adminRpcCalls.some(
          (c) =>
            c.fn === "marcar_pagamento_reconciliacao_pendente" &&
            c.args._txid === "tr_criado_sem_persist",
        ),
      ).toBe(true);
    });

    it("Cenários 23 e 25: reconciliação trata PENDING, AWAITING_CRITICAL_ACTION_AUTHORIZATION, FAILED e divergência de identidade/valor", async () => {
      // PENDING / BANK_PROCESSING -> chama efetivar_pagamento_pix_db com 'processando' (reserva preservada)
      const mockProc = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({ status: "reconciliacao_pendente" }),
      });
      const resProc = await reconciliarPagamentoPix(mockProc.supabaseUser, "pag_001", "emp_001", {
        supabaseAdmin: mockProc.supabaseAdmin,
        buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
          status: "encontrada",
          consultaCompleta: true,
          valorCentavos: 35000,
          transferencia: {
            id: "tr_bank_proc",
            status: "BANK_PROCESSING",
            value: 350,
            externalReference: "pag_001",
          },
        }),
      });
      expect(resProc.status).toBe("processando");
      expect(
        mockProc.adminRpcCalls.some(
          (c) => c.fn === "efetivar_pagamento_pix_db" && c.args._status_final === "processando",
        ),
      ).toBe(true);
      expect(mockProc.adminRpcCalls.some((c) => c.fn === "liberar_reserva_pagamento_pix")).toBe(
        false,
      );

      // AWAITING_CRITICAL_ACTION_AUTHORIZATION -> 'aguardando_aprovacao' (reserva preservada)
      const mock2fa = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({ status: "reconciliacao_pendente" }),
      });
      const res2fa = await reconciliarPagamentoPix(mock2fa.supabaseUser, "pag_001", "emp_001", {
        supabaseAdmin: mock2fa.supabaseAdmin,
        buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
          status: "encontrada",
          consultaCompleta: true,
          valorCentavos: 35000,
          transferencia: {
            id: "tr_2fa",
            status: "AWAITING_CRITICAL_ACTION_AUTHORIZATION",
            value: 350,
            externalReference: "pag_001",
          },
        }),
      });
      expect(res2fa.status).toBe("aguardando_aprovacao");
      expect(
        mock2fa.adminRpcCalls.some(
          (c) =>
            c.fn === "efetivar_pagamento_pix_db" && c.args._status_final === "aguardando_aprovacao",
        ),
      ).toBe(true);

      // FAILED -> reverter_transferencia_pagamento_pix com 7 args (status_final='falhou', status_oficial='FAILED')
      const mockFail = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({ status: "reconciliacao_pendente" }),
      });
      const resFail = await reconciliarPagamentoPix(mockFail.supabaseUser, "pag_001", "emp_001", {
        supabaseAdmin: mockFail.supabaseAdmin,
        buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
          status: "encontrada",
          consultaCompleta: true,
          valorCentavos: 35000,
          transferencia: {
            id: "tr_fail_9",
            status: "FAILED",
            value: 350,
            externalReference: "pag_001",
            failReason: "Conta bloqueada",
          },
        }),
      });
      expect(resFail.status).toBe("falhou");
      expect(
        mockFail.adminRpcCalls.some(
          (c) =>
            c.fn === "reverter_transferencia_pagamento_pix" &&
            c.args._status_final === "falhou" &&
            c.args._txid_confirmado === "tr_fail_9" &&
            c.args._referencia_externa === "pag_001" &&
            c.args._status_oficial_asaas === "FAILED",
        ),
      ).toBe(true);

      // Ambiguidade/divergência -> registra auditoria persistente e mantém reconciliacao_pendente
      const mockAmb = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({ status: "reconciliacao_pendente" }),
      });
      const resAmb = await reconciliarPagamentoPix(mockAmb.supabaseUser, "pag_001", "emp_001", {
        supabaseAdmin: mockAmb.supabaseAdmin,
        buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
          status: "ambigua",
          consultaCompleta: true,
          candidatas: [
            { id: "tr_div", status: "DONE", value: 300, externalReference: "pag_OUTRO" },
          ],
          motivo: "Referência externa divergente",
        }),
      });
      expect(resAmb.status).toBe("reconciliacao_pendente");
      expect(
        mockAmb.adminRpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "reconciliacao_identidade_divergente",
        ),
      ).toBe(true);
    });

    it("Cenário 26: monitorarReservasProlongadas emite alertas sem liberar nenhuma reserva automaticamente", async () => {
      const { supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture(),
        rpcHandlers: {
          monitorar_reservas_saldo_antigas: () => ({
            data: {
              ok: true,
              limite_minutos: 30,
              alertas_registrados: 1,
              reservas_liberadas: 0,
              reservas: [
                {
                  reserva_id: "res_old_1",
                  pagamento_id: "pag_001",
                  empresa_id: "emp_001",
                  valor_centavos: 35000,
                  status_pagamento: "reconciliacao_pendente",
                  txid_parceiro: null,
                  idade_segundos: 3600,
                },
              ],
            },
            error: null,
          }),
        },
      });

      const res = await monitorarReservasProlongadas(supabaseAdmin, 30);
      expect(res.ok).toBe(true);
      expect(res.alertasRegistrados).toBe(1);
      expect(res.reservasLiberadas).toBe(0);
      expect(res.reservas).toHaveLength(1);
      expect(
        adminRpcCalls.some(
          (c) => c.fn === "monitorar_reservas_saldo_antigas" && c.args._limite_minutos === 30,
        ),
      ).toBe(true);
    });
  });

  describe("Rodada Atual — Parte 1 (P0): Confirmação oficial obrigatória GET /v3/transfers/{id} no envio síncrono de Pix", () => {
    it("1 e 10. POST cria transferência -> persiste TXID -> GET oficial confirma DONE com identidade/valor exatos -> consolida único débito", async () => {
      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture(),
      });
      const ordemChamadas: string[] = [];

      const transferirPix = vi.fn(async () => {
        ordemChamadas.push("POST:/transfers");
        return { id: "tr_sync_ok_1", status: "PENDING" } satisfies TransferenciaAsaas;
      });
      const obterTransferenciaAsaas = vi.fn(async (id: string) => {
        ordemChamadas.push(`GET:/transfers/${id}`);
        return {
          id: "tr_sync_ok_1",
          status: "DONE",
          value: 350,
          externalReference: "pag_001",
          pixAddressKey: "ana@pix.test",
        } satisfies TransferenciaAsaas;
      });

      const res = await enviarPix(supabaseUser, "pag_001", "emp_001", {
        supabaseAdmin,
        exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
        transferirPix,
        buscarTransferenciaConfirmada: (params) =>
          buscarTransferenciaConfirmadaNoAsaas(params, { obterTransferenciaAsaas }),
      });

      expect(res).toEqual({ ok: true, txid: "tr_sync_ok_1", status: "executado", taxa: 0 });
      expect(ordemChamadas).toEqual(["POST:/transfers", "GET:/transfers/tr_sync_ok_1"]);
      expect(transferirPix).toHaveBeenCalledTimes(1);
      expect(obterTransferenciaAsaas).toHaveBeenCalledWith("tr_sync_ok_1");

      const nomesRpc = adminRpcCalls.map((c) => c.fn);
      expect(nomesRpc.indexOf("registrar_txid_pagamento_pix")).toBeLessThan(
        nomesRpc.indexOf("efetivar_pagamento_pix_db"),
      );
      expect(adminRpcCalls.filter((c) => c.fn === "efetivar_pagamento_pix_db")).toHaveLength(1);
      expect(adminRpcCalls.find((c) => c.fn === "efetivar_pagamento_pix_db")?.args).toMatchObject({
        _pagamento_id: "pag_001",
        _txid: "tr_sync_ok_1",
        _status_final: "executado",
        _valor_confirmado_centavos: 35000,
      });
    });

    it("2, 3, 4 e 5. GET pós-criação com ID divergente, externalReference vazia, referência de outro pagamento ou valor divergente bloqueia consolidação, preserva reserva e audita", async () => {
      const casos = [
        {
          nome: "ID divergente",
          getResp: {
            id: "tr_OUTRO_999",
            status: "DONE",
            value: 350,
            externalReference: "pag_001",
            pixAddressKey: "ana@pix.test",
          },
        },
        {
          nome: "externalReference vazia",
          getResp: {
            id: "tr_sync_bad",
            status: "DONE",
            value: 350,
            externalReference: "   ",
            pixAddressKey: "ana@pix.test",
          },
        },
        {
          nome: "externalReference de outro pagamento",
          getResp: {
            id: "tr_sync_bad",
            status: "DONE",
            value: 350,
            externalReference: "pag_OUTRO",
            pixAddressKey: "ana@pix.test",
          },
        },
        {
          nome: "valor divergente",
          getResp: {
            id: "tr_sync_bad",
            status: "DONE",
            value: 349.99,
            externalReference: "pag_001",
            pixAddressKey: "ana@pix.test",
          },
        },
      ];

      for (const caso of casos) {
        const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
          pagamento: criarPagamentoFixture(),
        });
        const transferirPix = vi.fn().mockResolvedValue({
          id: "tr_sync_bad",
          status: "DONE",
          value: 350,
          externalReference: "pag_001",
        } satisfies TransferenciaAsaas);

        await expect(
          enviarPix(supabaseUser, "pag_001", "emp_001", {
            supabaseAdmin,
            exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
            transferirPix,
            buscarTransferenciaConfirmada: (params) =>
              buscarTransferenciaConfirmadaNoAsaas(params, {
                obterTransferenciaAsaas: vi.fn().mockResolvedValue(caso.getResp),
              }),
          }),
        ).rejects.toThrow(/Confirmação oficial da transferência tr_sync_bad falhou/i);

        expect(transferirPix).toHaveBeenCalledTimes(1);
        expect(adminRpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
        expect(adminRpcCalls.some((c) => c.fn === "liberar_reserva_pagamento_pix")).toBe(false);
        expect(
          adminRpcCalls.some(
            (c) =>
              c.fn === "registrar_divergencia_financeira" &&
              c.args._tipo_inconsistencia === "pagamento_pix_identidade_divergente_pos_criacao",
          ),
        ).toBe(true);
        expect(
          adminRpcCalls.some(
            (c) =>
              c.fn === "marcar_pagamento_reconciliacao_pendente" && c.args._txid === "tr_sync_bad",
          ),
        ).toBe(true);
      }
    });

    it("6. GET pós-criação retorna PENDING -> efetiva como 'processando' preservando reserva ativa (sem débito antecipado)", async () => {
      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture(),
      });

      const res = await enviarPix(supabaseUser, "pag_001", "emp_001", {
        supabaseAdmin,
        exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
        transferirPix: vi.fn().mockResolvedValue({
          id: "tr_pending_1",
          status: "PENDING",
          value: 350,
          externalReference: "pag_001",
        }),
        buscarTransferenciaConfirmada: (params) =>
          buscarTransferenciaConfirmadaNoAsaas(params, {
            obterTransferenciaAsaas: vi.fn().mockResolvedValue({
              id: "tr_pending_1",
              status: "PENDING",
              value: 350,
              externalReference: "pag_001",
              pixAddressKey: "ana@pix.test",
            }),
          }),
      });

      expect(res).toEqual({ ok: true, txid: "tr_pending_1", status: "processando", taxa: 0 });
      expect(
        adminRpcCalls.find((c) => c.fn === "efetivar_pagamento_pix_db")?.args._status_final,
      ).toBe("processando");
      expect(adminRpcCalls.some((c) => c.fn === "liberar_reserva_pagamento_pix")).toBe(false);
    });

    it("7 e 8. GET pós-criação retorna 404 ou erro de rede -> preserva TXID, mantém reserva, marca reconciliacao_pendente e NÃO dispara segundo POST", async () => {
      for (const erroGet of [
        new AsaasError("Not found", 404),
        new AsaasError("Gateway Timeout", 504),
      ]) {
        const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
          pagamento: criarPagamentoFixture(),
        });
        const transferirPix = vi.fn().mockResolvedValue({
          id: "tr_net_err",
          status: "DONE",
          value: 350,
          externalReference: "pag_001",
        });

        await expect(
          enviarPix(supabaseUser, "pag_001", "emp_001", {
            supabaseAdmin,
            exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
            transferirPix,
            buscarTransferenciaConfirmada: (params) =>
              buscarTransferenciaConfirmadaNoAsaas(params, {
                obterTransferenciaAsaas: vi.fn().mockRejectedValue(erroGet),
              }),
          }),
        ).rejects.toThrow(/Confirmação oficial da transferência tr_net_err falhou/i);

        expect(transferirPix).toHaveBeenCalledTimes(1);
        expect(adminRpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
        expect(adminRpcCalls.some((c) => c.fn === "liberar_reserva_pagamento_pix")).toBe(false);
        expect(
          adminRpcCalls.some(
            (c) =>
              c.fn === "registrar_divergencia_financeira" &&
              c.args._tipo_inconsistencia === "pagamento_pix_confirmacao_pos_criacao_incompleta",
          ),
        ).toBe(true);
        expect(
          adminRpcCalls.some(
            (c) =>
              c.fn === "marcar_pagamento_reconciliacao_pendente" && c.args._txid === "tr_net_err",
          ),
        ).toBe(true);
      }
    });
  });

  describe("Rodada Atual — Parte 3 (P1): Retentativa controlada com rotação de tentativa e proteção contra sobrescrita de TXID", () => {
    it("retentativa após FAILED ou CANCELLED oficial executa rotacionar_tentativa_pagamento_pix antes de criar nova tentativa", async () => {
      for (const statusAnterior of ["FAILED", "CANCELLED"] as const) {
        const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
          pagamento: criarPagamentoFixture({
            status: "falhou",
            tentativas: 1,
            txid_parceiro: "tr_ant_1",
          }),
        });

        const transferirPix = vi.fn().mockResolvedValue({
          id: "tr_nova_2",
          status: "DONE",
          value: 350,
          externalReference: "pag_001",
        });

        const buscarTransferenciaConfirmada = vi
          .fn()
          .mockResolvedValueOnce({
            status: "encontrada",
            consultaCompleta: true,
            valorCentavos: 35000,
            transferencia: {
              id: "tr_ant_1",
              status: statusAnterior,
              value: 350,
              externalReference: "pag_001",
              failReason: "Recusada anteriormente",
            },
          })
          .mockResolvedValueOnce({
            status: "encontrada",
            consultaCompleta: true,
            valorCentavos: 35000,
            transferencia: {
              id: "tr_nova_2",
              status: "DONE",
              value: 350,
              externalReference: "pag_001",
            },
          });

        const res = await enviarPix(supabaseUser, "pag_001", "emp_001", {
          supabaseAdmin,
          exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
          transferirPix,
          buscarTransferenciaConfirmada,
        });

        expect(res).toEqual({ ok: true, txid: "tr_nova_2", status: "executado", taxa: 0 });
        expect(transferirPix).toHaveBeenCalledTimes(1);
        expect(
          adminRpcCalls.some(
            (c) =>
              c.fn === "rotacionar_tentativa_pagamento_pix" &&
              c.args._txid_anterior === "tr_ant_1" &&
              c.args._status_oficial_anterior === statusAnterior &&
              c.args._valor_confirmado_centavos === 35000,
          ),
        ).toBe(true);
        expect(
          adminRpcCalls.some(
            (c) => c.fn === "registrar_txid_pagamento_pix" && c.args._txid === "tr_nova_2",
          ),
        ).toBe(true);
      }
    });

    it("retentativa quando tentativa anterior está REVERSED/REFUNDED encaminha para estorno e NUNCA cria nova tentativa", async () => {
      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({
          status: "falhou",
          tentativas: 1,
          txid_parceiro: "tr_rev_old",
        }),
      });
      const transferirPix = vi.fn();

      await expect(
        enviarPix(supabaseUser, "pag_001", "emp_001", {
          supabaseAdmin,
          exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
          transferirPix,
          buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
            status: "encontrada",
            consultaCompleta: true,
            valorCentavos: 35000,
            transferencia: {
              id: "tr_rev_old",
              status: "REVERSED",
              value: 350,
              externalReference: "pag_001",
              failReason: "Conta fechada",
            },
          }),
        }),
      ).rejects.toThrow(/estornada no Asaas; nova tentativa automática bloqueada/i);

      expect(transferirPix).not.toHaveBeenCalled();
      expect(adminRpcCalls.some((c) => c.fn === "rotacionar_tentativa_pagamento_pix")).toBe(false);
      expect(
        adminRpcCalls.some(
          (c) =>
            c.fn === "reverter_transferencia_pagamento_pix" &&
            c.args._status_final === "estornado" &&
            c.args._status_oficial_asaas === "REVERSED",
        ),
      ).toBe(true);
      // Não sobrescreve status 'estornado' para 'reconciliacao_pendente' no catch
      expect(adminRpcCalls.some((c) => c.fn === "marcar_pagamento_reconciliacao_pendente")).toBe(
        false,
      );
    });

    it("retentativa quando consulta anterior falha ou é ambígua registra auditoria obrigatória e bloqueia novo POST", async () => {
      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({
          status: "falhou",
          tentativas: 1,
          txid_parceiro: "tr_ant_inc",
        }),
      });
      const transferirPix = vi.fn();

      await expect(
        enviarPix(supabaseUser, "pag_001", "emp_001", {
          supabaseAdmin,
          exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
          transferirPix,
          buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
            status: "incompleta",
            consultaCompleta: false,
            motivo: "Timeout na consulta de tr_ant_inc",
          }),
        }),
      ).rejects.toThrow(/Timeout na consulta/i);

      expect(transferirPix).not.toHaveBeenCalled();
      expect(adminRpcCalls.some((c) => c.fn === "liberar_reserva_pagamento_pix")).toBe(false);
      expect(
        adminRpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "pagamento_pix_retentativa_consulta_incompleta",
        ),
      ).toBe(true);
    });
  });

  describe("Rodada Atual — Parte 4 (P1): Persistência obrigatória da auditoria financeira (zero silenciamento)", () => {
    it("registrarDivergenciaPagamento lança ErroAuditoriaFinanceira em erro RPC, data.ok !== true ou ausência de inconsistencia_id", async () => {
      const respostasInvalidas = [
        { data: null, error: { message: "db write failed" } },
        { data: { ok: false, erro: "recusado" }, error: null },
        { data: { ok: true }, error: null }, // sem inconsistencia_id
      ];

      for (const resp of respostasInvalidas) {
        const fakeAdmin = {
          rpc: vi.fn().mockResolvedValue(resp),
        };
        await expect(
          registrarDivergenciaPagamento(fakeAdmin, {
            tipoInconsistencia: "teste_auditoria",
            pagamentoId: "pag_001",
            empresaId: "emp_001",
            detalhes: { x: 1 },
          }),
        ).rejects.toBeInstanceOf(ErroAuditoriaFinanceira);
      }
    });

    it("falha na gravação da auditoria durante divergência pós-POST lança ErroAuditoriaFinanceira, NÃO libera reserva, NÃO consolida e NÃO cria recursão", async () => {
      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture(),
        rpcHandlers: {
          registrar_divergencia_financeira: () => ({
            data: null,
            error: { message: "auditoria indisponível" },
          }),
        },
      });
      const transferirPix = vi.fn().mockResolvedValue({
        id: "tr_aud_fail",
        status: "DONE",
        value: 350,
        externalReference: "pag_001",
      });

      await expect(
        enviarPix(supabaseUser, "pag_001", "emp_001", {
          supabaseAdmin,
          exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
          transferirPix,
          buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
            status: "ambigua",
            consultaCompleta: true,
            candidatas: [],
            motivo: "Valor divergente pós-POST",
          }),
        }),
      ).rejects.toBeInstanceOf(ErroAuditoriaFinanceira);

      expect(transferirPix).toHaveBeenCalledTimes(1);
      expect(adminRpcCalls.some((c) => c.fn === "liberar_reserva_pagamento_pix")).toBe(false);
      expect(adminRpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
      // Chamada única à auditoria (zero recursão entre auditoria e marcar_pagamento_reconciliacao_pendente)
      expect(adminRpcCalls.filter((c) => c.fn === "registrar_divergencia_financeira")).toHaveLength(
        1,
      );
      expect(
        adminRpcCalls.some(
          (c) =>
            c.fn === "marcar_pagamento_reconciliacao_pendente" && c.args._txid === "tr_aud_fail",
        ),
      ).toBe(true);
    });
  });

  describe("Rodada de Retenção e Alinhamento — Seções 4 e 5 (P2)", () => {
    it("Seção 4: preserva o status oficial real do Asaas (PENDING, BANK_PROCESSING, IN_PROCESSING, SCHEDULED, AWAITING_CRITICAL_ACTION_AUTHORIZATION, DONE, CONFIRMED) em efetivar_pagamento_pix_db", async () => {
      const casos: Array<{
        statusAsaas: string;
        statusEsperadoApp: "processando" | "aguardando_aprovacao" | "executado";
      }> = [
        { statusAsaas: "PENDING", statusEsperadoApp: "processando" },
        { statusAsaas: "BANK_PROCESSING", statusEsperadoApp: "processando" },
        { statusAsaas: "IN_PROCESSING", statusEsperadoApp: "processando" },
        { statusAsaas: "SCHEDULED", statusEsperadoApp: "processando" },
        {
          statusAsaas: "AWAITING_CRITICAL_ACTION_AUTHORIZATION",
          statusEsperadoApp: "aguardando_aprovacao",
        },
        { statusAsaas: "DONE", statusEsperadoApp: "executado" },
        { statusAsaas: "CONFIRMED", statusEsperadoApp: "executado" },
      ];

      for (const caso of casos) {
        const txid = `tr_status_${caso.statusAsaas.toLowerCase()}`;
        const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
          pagamento: criarPagamentoFixture(),
        });

        const res = await enviarPix(supabaseUser, "pag_001", "emp_001", {
          supabaseAdmin,
          exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
          transferirPix: vi.fn().mockResolvedValue({
            id: txid,
            status: caso.statusAsaas,
            value: 350,
            externalReference: "pag_001",
          }),
          buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
            status: "encontrada",
            consultaCompleta: true,
            valorCentavos: 35000,
            transferencia: {
              id: txid,
              status: caso.statusAsaas,
              value: 350,
              externalReference: "pag_001",
              pixAddressKey: "ana@exemplo.com",
            },
          }),
        });

        expect(res.status).toBe(caso.statusEsperadoApp);
        const chamadaEfet = adminRpcCalls.find((c) => c.fn === "efetivar_pagamento_pix_db");
        expect(chamadaEfet?.args).toMatchObject({
          _status_final: caso.statusEsperadoApp,
          _status_oficial_asaas: caso.statusAsaas,
          _txid: txid,
        });
      }
    });

    it("Seção 5: falha em marcar_pagamento_reconciliacao_pendente (erro RPC, resposta vazia ou ok: false) lança ErroReconciliacaoPendente sem ocultar erro, sem liberar reserva, sem 2º POST e sem recursão", async () => {
      const respostasFalhas = [
        { data: null, error: { message: "connection refused" } },
        { data: null, error: null },
        { data: { ok: false, erro: "lock timeout" }, error: null },
      ];

      for (const respFalha of respostasFalhas) {
        const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
          pagamento: criarPagamentoFixture(),
          rpcHandlers: {
            marcar_pagamento_reconciliacao_pendente: () => respFalha,
          },
        });
        const transferirPix = vi.fn().mockResolvedValue({
          id: "tr_rec_fail",
          status: "PENDING",
          value: 350,
          externalReference: "pag_001",
        });

        let erroCapturado: unknown = null;
        try {
          await enviarPix(supabaseUser, "pag_001", "emp_001", {
            supabaseAdmin,
            exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
            transferirPix,
            buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
              status: "incompleta",
              consultaCompleta: false,
              motivo: "Timeout 504 ao consultar GET /transfers/tr_rec_fail",
            }),
          });
        } catch (err) {
          erroCapturado = err;
        }

        expect(erroCapturado).toBeInstanceOf(ErroReconciliacaoPendente);
        expect(erroCapturado).toBeInstanceOf(AggregateError);
        const agg = erroCapturado as ErroReconciliacaoPendente;
        expect(agg.pagamentoId).toBe("pag_001");
        expect(agg.txid).toBe("tr_rec_fail");
        expect(agg.reservaPreservada).toBe(true);
        expect(agg.errors).toHaveLength(2);
        expect(agg.message).toMatch(/Timeout 504/i);
        expect(agg.message).toMatch(/reconciliacao_pendente/i);

        expect(transferirPix).toHaveBeenCalledTimes(1);
        expect(adminRpcCalls.some((c) => c.fn === "liberar_reserva_pagamento_pix")).toBe(false);
        expect(adminRpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
        // Zero recursão: registrar_divergencia_financeira foi chamada apenas 1 vez (para a consulta incompleta)
        expect(
          adminRpcCalls.filter((c) => c.fn === "registrar_divergencia_financeira"),
        ).toHaveLength(1);
      }
    });

    it("Seção 5: falha ao liberar reserva seguida de falha em marcar_pagamento_reconciliacao_pendente propaga ErroReconciliacaoPendente", async () => {
      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture(),
        rpcHandlers: {
          liberar_reserva_pagamento_pix: () => ({
            data: { ok: false, erro: "falha transacional na liberação" },
            error: null,
          }),
          marcar_pagamento_reconciliacao_pendente: () => ({
            data: null,
            error: { message: "banco indisponível" },
          }),
        },
      });
      const transferirPix = vi.fn().mockRejectedValue(new AsaasError("Chave Pix inválida", 400));

      await expect(
        enviarPix(supabaseUser, "pag_001", "emp_001", {
          supabaseAdmin,
          exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
          transferirPix,
        }),
      ).rejects.toBeInstanceOf(ErroReconciliacaoPendente);

      expect(transferirPix).toHaveBeenCalledTimes(1);
      expect(adminRpcCalls.some((c) => c.fn === "efetivar_pagamento_pix_db")).toBe(false);
    });

    it("Seção 5: reconciliarPagamentoPix propaga erro quando marcar_pagamento_reconciliacao_pendente falha (não declara sucesso fictício)", async () => {
      const { supabaseUser, supabaseAdmin } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({ status: "processando", txid_parceiro: "tr_rec_err" }),
        rpcHandlers: {
          marcar_pagamento_reconciliacao_pendente: () => ({
            data: { ok: false, erro: "falha de persistência" },
            error: null,
          }),
        },
      });

      await expect(
        reconciliarPagamentoPix(supabaseUser, "pag_001", "emp_001", {
          supabaseAdmin,
          buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
            status: "incompleta",
            consultaCompleta: false,
            motivo: "Asaas 503",
          }),
        }),
      ).rejects.toThrow(/falha de persistência/i);
    });
  });

  describe("Rodada Corretiva — Alinhamento Oficial de Status e Webhooks Asaas (E.1 e E.3)", () => {
    it("E.1: separa estritamente os 7 status oficiais, 7 eventos oficiais, camada legada e marcador interno UNKNOWN (sem misturar nomes de eventos com status)", () => {
      expect([...STATUS_TRANSFERENCIA_OFICIAL_ASAAS]).toEqual([
        "PENDING",
        "SCHEDULED",
        "BANK_PROCESSING",
        "BLOCKED",
        "DONE",
        "CANCELLED",
        "FAILED",
      ]);
      expect(STATUS_TRANSFERENCIA_OFICIAL_ASAAS).not.toContain("UNKNOWN");
      expect(STATUS_TRANSFERENCIA_OFICIAL_ASAAS).not.toContain("IN_PROCESSING");
      expect(STATUS_TRANSFERENCIA_OFICIAL_ASAAS).not.toContain("CONFIRMED");
      expect(STATUS_TRANSFERENCIA_OFICIAL_ASAAS).not.toContain("REVERSED");
      expect(STATUS_TRANSFERENCIA_OFICIAL_ASAAS).not.toContain("REFUNDED");
      expect(STATUS_TRANSFERENCIA_OFICIAL_ASAAS.some((s) => s.startsWith("TRANSFER_"))).toBe(false);

      expect(STATUS_TENTATIVA_INTERNO_DESCONHECIDO).toBe("UNKNOWN");
      expect([...STATUS_TRANSFERENCIA_COMPATIBILIDADE_ASAAS]).toEqual([
        "AWAITING_CRITICAL_ACTION_AUTHORIZATION",
        "IN_PROCESSING",
        "CONFIRMED",
        "REVERSED",
        "REFUNDED",
      ]);

      expect([...EVENTOS_WEBHOOK_TRANSFERENCIA_OFICIAL_ASAAS]).toEqual([
        "TRANSFER_CREATED",
        "TRANSFER_PENDING",
        "TRANSFER_IN_BANK_PROCESSING",
        "TRANSFER_BLOCKED",
        "TRANSFER_DONE",
        "TRANSFER_FAILED",
        "TRANSFER_CANCELLED",
      ]);
      expect([...EVENTOS_WEBHOOK_TRANSFERENCIA_INTERMEDIARIOS_ASAAS]).toEqual([
        "TRANSFER_CREATED",
        "TRANSFER_PENDING",
        "TRANSFER_IN_BANK_PROCESSING",
        "TRANSFER_BLOCKED",
      ]);
      expect([...EVENTOS_WEBHOOK_TRANSFERENCIA_LEGADO_ASAAS]).toEqual([
        "TRANSFER_CONFIRMED",
        "TRANSFER_REVERSED",
      ]);
    });

    it("E.1: classificarStatusTransferenciaAsaas classifica corretamente todos os 7 status oficiais, compatibilidade e status desconhecidos", () => {
      for (const statusInterm of ["PENDING", "SCHEDULED", "BANK_PROCESSING"] as const) {
        const res = classificarStatusTransferenciaAsaas({
          id: "tr_1",
          status: statusInterm,
        });
        expect(res).toMatchObject({
          categoria: "ativa_ou_concluida",
          statusFinal: "processando",
          statusOficial: statusInterm,
          bloqueada: false,
          executadoEm: null,
        });
      }

      const resBlocked = classificarStatusTransferenciaAsaas({
        id: "tr_blk",
        status: "BLOCKED",
        failReason: "Bloqueio cautelar bancário",
      });
      expect(resBlocked).toMatchObject({
        categoria: "ativa_ou_concluida",
        statusFinal: "processando",
        statusOficial: "BLOCKED",
        bloqueada: true,
        executadoEm: null,
        erroMsg: "Bloqueio cautelar bancário",
      });

      const resDone = classificarStatusTransferenciaAsaas({ id: "tr_done", status: "DONE" });
      expect(resDone.categoria).toBe("ativa_ou_concluida");
      expect(resDone.statusFinal).toBe("executado");
      expect(resDone.statusOficial).toBe("DONE");
      expect(resDone.bloqueada).toBe(false);
      expect(resDone.executadoEm).toBeTruthy();

      for (const statusFalha of ["FAILED", "CANCELLED"] as const) {
        const res = classificarStatusTransferenciaAsaas({ id: "tr_f", status: statusFalha });
        expect(res).toMatchObject({
          categoria: "falha_ou_cancelada",
          statusFinal: "falhou",
          statusOficial: statusFalha,
          bloqueada: false,
        });
      }

      // Marcador interno UNKNOWN, nome de evento usado como status ou valor inesperado -> desconhecido seguro
      for (const invalido of ["UNKNOWN", "TRANSFER_BLOCKED", "TRANSFER_DONE", "INVALID_XYZ", ""]) {
        const res = classificarStatusTransferenciaAsaas({ id: "tr_inv", status: invalido });
        expect(res.categoria).toBe("desconhecido");
        expect(res.statusFinal).toBe("reconciliacao_pendente");
      }
    });

    it("E.3: enviarPix com status BLOCKED preserva reserva ativa, persiste BLOCKED sem débito/crédito/estorno, sem rotação e sem 2º POST", async () => {
      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture(),
      });
      const transferirPix = vi.fn().mockResolvedValue({
        id: "tr_blocked_001",
        status: "BLOCKED",
        value: 350,
        externalReference: "pag_001",
        failReason: "Transferência sob análise antifraude",
      });

      const res = await enviarPix(supabaseUser, "pag_001", "emp_001", {
        supabaseAdmin,
        exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
        transferirPix,
        buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
          status: "encontrada",
          consultaCompleta: true,
          valorCentavos: 35000,
          transferencia: {
            id: "tr_blocked_001",
            status: "BLOCKED",
            value: 350,
            externalReference: "pag_001",
            pixAddressKey: "ana@pix.test",
            failReason: "Transferência sob análise antifraude",
          },
        }),
      });

      expect(res).toEqual({
        ok: true,
        txid: "tr_blocked_001",
        status: "processando",
        taxa: 0,
      });
      expect(transferirPix).toHaveBeenCalledTimes(1);
      const efetCall = adminRpcCalls.find((c) => c.fn === "efetivar_pagamento_pix_db");
      expect(efetCall?.args).toMatchObject({
        _pagamento_id: "pag_001",
        _status_final: "processando",
        _status_oficial_asaas: "BLOCKED",
        _txid: "tr_blocked_001",
        _executado_em: null,
        _erro: "Transferência sob análise antifraude",
      });
      expect(adminRpcCalls.some((c) => c.fn === "reverter_transferencia_pagamento_pix")).toBe(
        false,
      );
      expect(adminRpcCalls.some((c) => c.fn === "liberar_reserva_pagamento_pix")).toBe(false);
      expect(adminRpcCalls.some((c) => c.fn === "rotacionar_tentativa_pagamento_pix")).toBe(false);
    });

    it("E.3 e E.4: reconciliarPagamentoPix trata BLOCKED com reserva preservada e permite posterior transição BLOCKED -> DONE ou BLOCKED -> FAILED", async () => {
      // 1) Reconciliação encontra BLOCKED
      const mockBlk = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({
          status: "reconciliacao_pendente",
          txid_parceiro: "tr_blk_rec",
        }),
      });
      const resBlk = await reconciliarPagamentoPix(mockBlk.supabaseUser, "pag_001", "emp_001", {
        supabaseAdmin: mockBlk.supabaseAdmin,
        buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
          status: "encontrada",
          consultaCompleta: true,
          valorCentavos: 35000,
          transferencia: {
            id: "tr_blk_rec",
            status: "BLOCKED",
            value: 350,
            externalReference: "pag_001",
            pixAddressKey: "ana@pix.test",
          },
        }),
      });
      expect(resBlk.status).toBe("processando");
      expect(resBlk.mensagem).toMatch(/BLOCKED/i);
      expect(
        mockBlk.adminRpcCalls.find((c) => c.fn === "efetivar_pagamento_pix_db")?.args,
      ).toMatchObject({
        _status_final: "processando",
        _status_oficial_asaas: "BLOCKED",
        _txid: "tr_blk_rec",
      });
      expect(mockBlk.adminRpcCalls.some((c) => c.fn === "liberar_reserva_pagamento_pix")).toBe(
        false,
      );
      expect(
        mockBlk.adminRpcCalls.some((c) => c.fn === "reverter_transferencia_pagamento_pix"),
      ).toBe(false);

      // 2) Posteriormente evolui BLOCKED -> DONE
      const mockDone = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({
          status: "processando",
          txid_parceiro: "tr_blk_rec",
        }),
      });
      const resDone = await reconciliarPagamentoPix(mockDone.supabaseUser, "pag_001", "emp_001", {
        supabaseAdmin: mockDone.supabaseAdmin,
        buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
          status: "encontrada",
          consultaCompleta: true,
          valorCentavos: 35000,
          transferencia: {
            id: "tr_blk_rec",
            status: "DONE",
            value: 350,
            externalReference: "pag_001",
            pixAddressKey: "ana@pix.test",
          },
        }),
      });
      expect(resDone.status).toBe("executado");
      expect(
        mockDone.adminRpcCalls.find((c) => c.fn === "efetivar_pagamento_pix_db")?.args,
      ).toMatchObject({
        _status_final: "executado",
        _status_oficial_asaas: "DONE",
        _valor_confirmado_centavos: 35000,
      });

      // 3) Ou evolui BLOCKED -> FAILED
      const mockFail = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({
          status: "processando",
          txid_parceiro: "tr_blk_rec",
        }),
      });
      const resFail = await reconciliarPagamentoPix(mockFail.supabaseUser, "pag_001", "emp_001", {
        supabaseAdmin: mockFail.supabaseAdmin,
        buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
          status: "encontrada",
          consultaCompleta: true,
          valorCentavos: 35000,
          transferencia: {
            id: "tr_blk_rec",
            status: "FAILED",
            value: 350,
            externalReference: "pag_001",
            pixAddressKey: "ana@pix.test",
            failReason: "Bloqueio resultou em rejeição definitiva",
          },
        }),
      });
      expect(resFail.status).toBe("falhou");
      expect(
        mockFail.adminRpcCalls.find((c) => c.fn === "reverter_transferencia_pagamento_pix")?.args,
      ).toMatchObject({
        _status_final: "falhou",
        _status_oficial_asaas: "FAILED",
        _txid_confirmado: "tr_blk_rec",
      });
    });
  });
});
