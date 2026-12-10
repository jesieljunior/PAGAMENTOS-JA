import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import type { Database, Tables } from "@/integrations/supabase/types";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { CobrancaOficialAsaas, PaginaCobrancasAsaas } from "./asaas.server";
import { requireOrganizationContext } from "./autorizacao.server";
import { calcularFatura } from "./cobranca-v2";
import { centavosParaReais, parseParaCentavos } from "./moeda";
import { PLANOS_CATALOGO } from "./planos-catalogo";

type PlanoRow = Tables<"planos">;
type FaturaRow = Tables<"faturas_plataforma">;
type TaxaRow = Tables<"taxas_meio_pagamento">;
type CicloRow = Tables<"ciclos_cobranca">;
type ResumoUso = Database["public"]["Functions"]["resumo_uso_empresa"]["Returns"][number];

async function getAdminClientSafe() {
  try {
    const { getAdminClientSafe: obterAdminSeguro } =
      await import("@/integrations/supabase/client.server");
    return obterAdminSeguro();
  } catch {
    return null;
  }
}

export const carregarCobranca = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    let empresaId: string | null = null;
    try {
      const org = requireOrganizationContext(context);
      empresaId = org.empresaId ?? null;
    } catch {
      // Usuário sem organização vinculada (ex: admin de plataforma ou novo cadastro)
      empresaId = null;
    }

    const agora = new Date().toISOString();
    const daqui30Dias = new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString();

    const fallbackRetorno = async (planosData?: PlanoRow[]) => {
      let planosFinais = planosData;
      if (!planosFinais || !Array.isArray(planosFinais) || planosFinais.length === 0) {
        try {
          const { data: dbPlanos } = await context.supabase
            .from("planos")
            .select("*")
            .eq("ativo", true)
            .order("ordem");
          if (dbPlanos && dbPlanos.length > 0) {
            planosFinais = dbPlanos as PlanoRow[];
          }
        } catch {
          // ignora falha pontual
        }
      }

      if (!planosFinais || !Array.isArray(planosFinais) || planosFinais.length === 0) {
        const admin = await getAdminClientSafe();
        if (admin) {
          try {
            const { data: dbPlanos } = await admin
              .from("planos")
              .select("*")
              .eq("ativo", true)
              .order("ordem");
            if (dbPlanos && dbPlanos.length > 0) {
              planosFinais = dbPlanos as PlanoRow[];
            }
          } catch {
            planosFinais = [] as PlanoRow[];
          }
        }
      }

      if (!planosFinais || !Array.isArray(planosFinais) || planosFinais.length === 0) {
        planosFinais = PLANOS_CATALOGO.map((p, idx) => ({
          id: p.id,
          codigo: p.codigo,
          nome: p.nome,
          descricao: p.descricao,
          mensalidade: p.mensalidade,
          dias_trial: p.dias_trial,
          participacoes_incluidas: p.participacoes_incluidas,
          valor_excedente: p.valor_excedente,
          limite_eventos_ciclo: p.limite_eventos_ciclo,
          limite_pessoas_evento: p.limite_pessoas_evento,
          limite_clt: p.limite_clt,
          limite_supervisores: p.limite_supervisores,
          retencao_evidencias_dias: 30,
          aviso_vendas_acima: null,
          recursos: p.recursos,
          ativo: true,
          ordem: idx + 1,
          percentual: 0,
          taxa_fixa_pix: 0,
          modelo: "assinatura_percentual" as const,
          criado_em: agora,
          atualizado_em: agora,
        })) as PlanoRow[];
      }

      const usoFallback: ResumoUso = {
        aviso_vendas: false,
        ciclo_fim: daqui30Dias,
        ciclo_inicio: agora,
        clt_ativos: 0,
        estimativa: 0,
        eventos_usados: 0,
        limite_clt: 0,
        limite_eventos: 1,
        limite_pessoas_evento: 0,
        limite_supervisores: 0,
        mensalidade: 0,
        participacoes_excedentes: 0,
        participacoes_incluidas: 5,
        participacoes_usadas: 0,
        plano_codigo: "free",
        plano_id: "",
        plano_nome: "Free",
        recursos: {},
        valor_excedente: 0,
      };

      const cicloFallback: CicloRow = {
        id: "",
        assinatura_id: null,
        empresa_id: empresaId ?? "",
        plano_id: null,
        plano_nome: "Free",
        mensalidade: 0,
        participacoes_incluidas: 5,
        valor_excedente: 0,
        inicio: agora,
        fim: daqui30Dias,
        trial_ate: null,
        desconto_tipo: null,
        desconto_valor: 0,
        criado_em: agora,
      };

      return {
        uso: usoFallback,
        ciclo: cicloFallback,
        estimativa: { total: 0, excedentes: 0, valorExcedente: 0, bruto: 0, desconto: 0 },
        faturas: [] as FaturaRow[],
        planos: (planosFinais ?? []) as PlanoRow[],
        taxas: [] as TaxaRow[],
      };
    };

    if (!empresaId) {
      return await fallbackRetorno();
    }

    try {
      const admin = await getAdminClientSafe();
      const client = context.supabase;

      // Garante que o ciclo de cobrança esteja aberto
      let abertura = await client.rpc("abrir_ciclo_cobranca", {
        _empresa_id: empresaId,
      });
      if (abertura?.error && admin) {
        try {
          abertura = await admin.rpc("abrir_ciclo_cobranca", {
            _empresa_id: empresaId,
          });
        } catch {
          // Prossegue com fallback seguro
        }
      }

      const [uso, ciclo, faturas, planos, taxas] = await Promise.all([
        client.rpc("resumo_uso_empresa", { _empresa_id: empresaId }).then(async (r) => {
          if ((r?.error || !r?.data) && admin) {
            try {
              return await admin.rpc("resumo_uso_empresa", { _empresa_id: empresaId });
            } catch {
              return r;
            }
          }
          return r;
        }),
        abertura?.data
          ? client
              .from("ciclos_cobranca")
              .select("*")
              .eq("id", abertura.data)
              .maybeSingle()
              .then(async (r) => {
                if ((r?.error || !r?.data) && admin) {
                  try {
                    return await admin
                      .from("ciclos_cobranca")
                      .select("*")
                      .eq("id", abertura.data)
                      .maybeSingle();
                  } catch {
                    return r;
                  }
                }
                return r;
              })
          : Promise.resolve({ data: null, error: null }),
        client
          .from("faturas_plataforma")
          .select("*")
          .eq("empresa_id", empresaId)
          .order("ciclo_inicio", { ascending: false })
          .then(async (r) => {
            if (r?.error && admin) {
              try {
                return await admin
                  .from("faturas_plataforma")
                  .select("*")
                  .eq("empresa_id", empresaId)
                  .order("ciclo_inicio", { ascending: false });
              } catch {
                return r;
              }
            }
            return r;
          }),
        client
          .from("planos")
          .select("*")
          .eq("ativo", true)
          .order("ordem")
          .then(async (r) => {
            if ((r?.error || !r?.data?.length) && admin) {
              try {
                return await admin.from("planos").select("*").eq("ativo", true).order("ordem");
              } catch {
                return r;
              }
            }
            return r;
          }),
        client
          .from("taxas_meio_pagamento")
          .select("*")
          .eq("ativo", true)
          .then(async (r) => {
            if (r?.error && admin) {
              try {
                return await admin.from("taxas_meio_pagamento").select("*").eq("ativo", true);
              } catch {
                return r;
              }
            }
            return r;
          }),
      ]);

      const resumo = uso?.data?.[0];
      const listaPlanos = (
        planos?.data && planos.data.length > 0
          ? planos.data
          : PLANOS_CATALOGO.map((p, idx) => ({
              id: p.id,
              codigo: p.codigo,
              nome: p.nome,
              descricao: p.descricao,
              mensalidade: p.mensalidade,
              dias_trial: p.dias_trial,
              participacoes_incluidas: p.participacoes_incluidas,
              valor_excedente: p.valor_excedente,
              limite_eventos_ciclo: p.limite_eventos_ciclo,
              limite_pessoas_evento: p.limite_pessoas_evento,
              limite_clt: p.limite_clt,
              limite_supervisores: p.limite_supervisores,
              retencao_evidencias_dias: 30,
              aviso_vendas_acima: null,
              recursos: p.recursos,
              ativo: true,
              ordem: idx + 1,
              percentual: 0,
              taxa_fixa_pix: 0,
              modelo: "assinatura_percentual" as const,
              criado_em: agora,
              atualizado_em: agora,
            }))
      ) as PlanoRow[];

      if (!resumo || !ciclo?.data) {
        return await fallbackRetorno(listaPlanos);
      }

      const c = ciclo.data;
      const preco = {
        id: c.plano_id ?? "",
        nome: c.plano_nome,
        mensalidade: c.mensalidade ?? 0,
        participacoes_incluidas: c.participacoes_incluidas ?? 0,
        valor_excedente: c.valor_excedente ?? 0,
      };

      const bruto = calcularFatura(preco, resumo.participacoes_usadas ?? 0).bruto;
      const desconto =
        c.trial_ate && new Date(c.trial_ate) >= new Date(c.fim)
          ? bruto
          : c.desconto_tipo === "isencao"
            ? bruto
            : c.desconto_tipo === "percentual"
              ? (bruto * (c.desconto_valor ?? 0)) / 100
              : c.desconto_tipo === "valor"
                ? (c.desconto_valor ?? 0)
                : 0;

      return {
        uso: resumo,
        ciclo: c,
        estimativa: calcularFatura(preco, resumo.participacoes_usadas ?? 0, desconto),
        faturas: (faturas?.data ?? []) as FaturaRow[],
        planos: listaPlanos,
        taxas: (taxas?.data ?? []) as TaxaRow[],
      };
    } catch (err) {
      console.warn("[carregarCobranca] Recuperando fallback com planos:", err);
      return await fallbackRetorno();
    }
  });

/**
 * Permite que a agência selecione ou troque para outro plano disponível.
 */
export const selecionarPlanoEmpresa = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: unknown) => z.object({ planoId: z.string().min(1) }).parse(input))
  .handler(async ({ data, context }) => {
    const org = requireOrganizationContext(context);
    const empresaId = org.empresaId;
    if (!empresaId) throw new Error("Agência não identificada.");

    const { exigirCapacidade } = await import("./autorizacao.server");
    await exigirCapacidade(context.supabase, context.userId, "financeiro.gerenciar");

    const admin = await getAdminClientSafe();
    const client = context.supabase;

    // Valida se o plano existe e está ativo no banco
    let { data: plano } = await client
      .from("planos")
      .select("*")
      .eq("id", data.planoId)
      .eq("ativo", true)
      .maybeSingle();

    if (!plano && admin) {
      try {
        const resAdmin = await admin
          .from("planos")
          .select("*")
          .eq("id", data.planoId)
          .eq("ativo", true)
          .maybeSingle();
        plano = resAdmin.data;
      } catch {
        // ignora
      }
    }

    // Se o banco ainda não tiver a tabela populada, resolve pelo catálogo oficial
    if (!plano) {
      const planoCat = PLANOS_CATALOGO.find(
        (p) => p.id === data.planoId || p.codigo === data.planoId,
      );
      if (planoCat) {
        plano = {
          id: planoCat.id,
          codigo: planoCat.codigo,
          nome: planoCat.nome,
          descricao: planoCat.descricao,
          mensalidade: planoCat.mensalidade,
          dias_trial: planoCat.dias_trial,
          participacoes_incluidas: planoCat.participacoes_incluidas,
          valor_excedente: planoCat.valor_excedente,
          limite_eventos_ciclo: planoCat.limite_eventos_ciclo,
          limite_pessoas_evento: planoCat.limite_pessoas_evento,
          limite_clt: planoCat.limite_clt,
          limite_supervisores: planoCat.limite_supervisores,
          retencao_evidencias_dias: 30,
          aviso_vendas_acima: null,
          recursos: planoCat.recursos,
          ativo: true,
          ordem: 1,
          percentual: 0,
          taxa_fixa_pix: 0,
          modelo: "assinatura_percentual" as const,
          criado_em: new Date().toISOString(),
          atualizado_em: new Date().toISOString(),
        } as PlanoRow;
      }
    }

    if (!plano) {
      throw new Error("Plano selecionado não encontrado ou inativo.");
    }

    const ehGratuito = plano.codigo === "free" || plano.mensalidade === 0;
    const trialAte = ehGratuito
      ? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
      : null;

    // Consulta assinatura existente da agência
    let { data: assinaturaExistente } = await client
      .from("assinaturas")
      .select("id, plano_id, status")
      .eq("empresa_id", empresaId)
      .maybeSingle();

    if (!assinaturaExistente && admin) {
      try {
        const resAssAdmin = await admin
          .from("assinaturas")
          .select("id, plano_id, status")
          .eq("empresa_id", empresaId)
          .maybeSingle();
        assinaturaExistente = resAssAdmin.data;
      } catch {
        // ignora
      }
    }

    const patchAssinatura = {
      plano_id: plano.id,
      status: ehGratuito ? "trial" : "pendente",
      trial_ate: trialAte,
      atualizado_em: new Date().toISOString(),
    };

    let assinaturaIdFinal: string | null = null;

    if (assinaturaExistente) {
      let atualizou = false;
      const { error: erroUpdate } = await client
        .from("assinaturas")
        .update(patchAssinatura)
        .eq("id", assinaturaExistente.id);

      if (!erroUpdate) {
        atualizou = true;
      } else if (admin) {
        const { error: erroAdmin } = await admin
          .from("assinaturas")
          .update(patchAssinatura)
          .eq("id", assinaturaExistente.id);
        if (!erroAdmin) {
          atualizou = true;
        }
      }

      if (!atualizou) {
        throw new Error(
          "Não foi possível atualizar a assinatura para o novo plano. Operação cancelada por segurança.",
        );
      }
      assinaturaIdFinal = assinaturaExistente.id;
    } else {
      let novaAssinatura: {
        id: string;
        plano_id: string | null;
        status: string;
      } | null = null;

      const { data: dataInsert, error: erroInsert } = await client
        .from("assinaturas")
        .insert({
          empresa_id: empresaId,
          plano_id: plano.id,
          status: ehGratuito ? "trial" : "pendente",
          trial_ate: trialAte,
        })
        .select("id, plano_id, status")
        .maybeSingle();

      if (dataInsert) {
        novaAssinatura = dataInsert;
      } else if (erroInsert && admin) {
        const { data: dataAdmin } = await admin
          .from("assinaturas")
          .insert({
            empresa_id: empresaId,
            plano_id: plano.id,
            status: ehGratuito ? "trial" : "pendente",
            trial_ate: trialAte,
          })
          .select("id, plano_id, status")
          .maybeSingle();
        if (dataAdmin) {
          novaAssinatura = dataAdmin;
        }
      }

      if (!novaAssinatura?.id) {
        throw new Error(
          "Não foi possível registrar a assinatura para o plano selecionado. Operação cancelada por segurança.",
        );
      }
      assinaturaIdFinal = novaAssinatura.id;
    }

    // Abre novo ciclo com o plano escolhido
    try {
      const resCiclo = await client.rpc("abrir_ciclo_cobranca", { _empresa_id: empresaId });
      if (resCiclo?.error && admin) {
        await admin.rpc("abrir_ciclo_cobranca", { _empresa_id: empresaId });
      }
    } catch {
      if (admin) {
        try {
          await admin.rpc("abrir_ciclo_cobranca", { _empresa_id: empresaId });
        } catch {
          // Ignora
        }
      }
    }

    // Registra log de auditoria
    const auditPayload = {
      empresa_id: empresaId,
      ator_id: context.userId,
      ator_contexto: "organizacao",
      acao: "plano_alterado",
      recurso_tipo: "plano",
      recurso_id: plano.id,
      resultado: "sucesso",
      detalhes: {
        plano_id: plano.id,
        plano_nome: plano.nome,
        mensalidade: plano.mensalidade,
      },
    };
    try {
      const resAudit = await client.from("logs_auditoria").insert(auditPayload);
      if (resAudit?.error && admin) {
        await admin.from("logs_auditoria").insert(auditPayload);
      }
    } catch {
      if (admin) {
        try {
          await admin.from("logs_auditoria").insert(auditPayload);
        } catch {
          // Ignora
        }
      }
    }

    // Gera fatura e cobrança imediata caso o plano contratado tenha mensalidade
    let faturaId: string = crypto.randomUUID();
    let cobrancaInfo = null;

    if (plano.mensalidade > 0) {
      const agoraIso = new Date().toISOString();
      const vencimentoIso = new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString();
      const cicloFimIso = new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString();

      try {
        const { data: faturaInserida } = await client
          .from("faturas_plataforma")
          .insert({
            id: faturaId,
            empresa_id: empresaId,
            assinatura_id: assinaturaIdFinal,
            plano_id: plano.id,
            plano_nome: plano.nome,
            ciclo_inicio: agoraIso,
            ciclo_fim: cicloFimIso,
            vencimento: vencimentoIso,
            mensalidade: plano.mensalidade,
            participacoes_incluidas: plano.participacoes_incluidas,
            participacoes_usadas: 0,
            participacoes_excedentes: 0,
            valor_excedente_unit: plano.valor_excedente,
            valor_excedente_total: 0,
            total: plano.mensalidade,
            status: "pendente",
            provedor: "asaas",
          })
          .select("id")
          .maybeSingle();

        if (faturaInserida?.id) faturaId = faturaInserida.id;
      } catch (errFatura) {
        if (admin) {
          try {
            await admin.from("faturas_plataforma").insert({
              id: faturaId,
              empresa_id: empresaId,
              assinatura_id: assinaturaIdFinal,
              plano_id: plano.id,
              plano_nome: plano.nome,
              ciclo_inicio: agoraIso,
              ciclo_fim: cicloFimIso,
              vencimento: vencimentoIso,
              mensalidade: plano.mensalidade,
              participacoes_incluidas: plano.participacoes_incluidas,
              participacoes_usadas: 0,
              participacoes_excedentes: 0,
              valor_excedente_unit: plano.valor_excedente,
              valor_excedente_total: 0,
              total: plano.mensalidade,
              status: "pendente",
              provedor: "asaas",
            });
          } catch {
            // segue com dados em memória
          }
        }
      }

      // Consulta dados cadastrais da empresa para emissão real no Asaas
      let empData: {
        id: string;
        nome: string;
        cnpj: string | null;
        email_cobranca: string | null;
        razao_social: string | null;
      } | null = null;
      try {
        const { data: emp } = await client
          .from("empresas")
          .select("id, nome, cnpj, email_cobranca, razao_social")
          .eq("id", empresaId)
          .maybeSingle();
        empData = emp;
      } catch {
        // ignora
      }

      let checkoutUrlReal: string | null = null;
      let pixCopiaColaReal: string | null = null;

      // Criação real da fatura no Asaas com link de checkout oficial
      try {
        const { garantirClienteAsaas, criarCobrancaAsaas, obterPixQrCode } =
          await import("./asaas.server");
        const docLimpo = (empData?.cnpj || "").replace(/\D/g, "");
        const clienteAsaasId = await garantirClienteAsaas({
          nome: empData?.razao_social || empData?.nome || "Agência Já",
          cpfCnpj: docLimpo ? docLimpo : null,
          email: empData?.email_cobranca || null,
          telefone: null,
          referenciaExterna: empresaId,
        });

        const cobrancaAsaas = await criarCobrancaAsaas({
          clienteAsaasId,
          valor: plano.mensalidade,
          forma: "cartao", // Gera como UNDEFINED no Asaas, permitindo Pix, Cartão de Crédito e Boleto na mesma fatura oficial
          vencimento: vencimentoIso.split("T")[0]!,
          descricao: `Assinatura Plano ${plano.nome} — Já Gestão`,
          referenciaExterna: faturaId,
        });

        if (cobrancaAsaas.invoiceUrl) {
          checkoutUrlReal = cobrancaAsaas.invoiceUrl;
        }

        if (cobrancaAsaas.id) {
          const pixInfo = await obterPixQrCode(cobrancaAsaas.id);
          if (pixInfo.payload) {
            pixCopiaColaReal = pixInfo.payload;
          }
        }
      } catch (errAsaas) {
        console.error("[selecionarPlanoEmpresa] Erro ao emitir no Asaas:", errAsaas);
        throw new Error(
          errAsaas instanceof Error
            ? `Erro ao gerar fatura no Asaas: ${errAsaas.message}`
            : "Falha na comunicação com o Asaas.",
        );
      }

      // Exige dados válidos emitidos dinamicamente pela infraestrutura oficial do Asaas
      if (!pixCopiaColaReal && !checkoutUrlReal) {
        throw new Error(
          "Não foi possível obter a cobrança oficial no Asaas. Verifique a integração financeira.",
        );
      }

      cobrancaInfo = {
        faturaId,
        valor: plano.mensalidade,
        pixCopiaCola: pixCopiaColaReal || "",
        checkoutUrl: checkoutUrlReal || `/plano?fatura=${faturaId}`,
        vencimento: vencimentoIso,
      };
    }

    return {
      ok: true,
      planoNome: plano.nome,
      mensalidade: plano.mensalidade,
      cobranca: cobrancaInfo,
    };
  });

const STATUS_COBRANCA_PAGA_ASAAS = new Set(["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"]);

export type ValidacaoCobrancaFaturaResultado =
  | {
      ok: true;
      parceiroId: string;
      referenciaExterna: string;
      valorCentavos: number;
      statusOficial: string;
    }
  | {
      ok: false;
      tipo:
        | "id_divergente"
        | "referencia_ausente"
        | "referencia_divergente"
        | "nao_paga"
        | "valor_invalido"
        | "valor_precisao_invalida"
        | "valor_divergente";
      motivo: string;
      statusOficial?: string;
    };

/**
 * Validação estrita da identidade e do valor de uma cobrança oficial do Asaas para uma fatura SaaS.
 * Exige:
 * 1. `id` remoto presente e idêntico ao consultado (quando consultado por ID);
 * 2. `externalReference` presente, não vazia e idêntica ao `faturaId`;
 * 3. status oficial de pagamento confirmado (`RECEIVED`, `CONFIRMED`, `RECEIVED_IN_CASH`);
 * 4. valor numérico finito, positivo, com precisão válida em centavos e igual ao total da fatura.
 */
export function validarCobrancaAsaasParaFatura(
  cobranca: CobrancaOficialAsaas | null | undefined,
  esperado: {
    faturaId: string;
    totalEsperadoCentavos: number;
    cobrancaIdEsperado?: string | null;
  },
): ValidacaoCobrancaFaturaResultado {
  const idOficial = (cobranca?.id ?? "").trim();
  if (!idOficial) {
    return {
      ok: false,
      tipo: "id_divergente",
      motivo: "Cobrança retornada pelo Asaas não possui identificador (id) válido.",
    };
  }

  const idEsperado = esperado.cobrancaIdEsperado?.trim();
  if (idEsperado && idOficial !== idEsperado) {
    return {
      ok: false,
      tipo: "id_divergente",
      motivo: `ID da cobrança retornado pelo Asaas (${idOficial}) diverge do consultado (${idEsperado}).`,
    };
  }

  const refOficial = (cobranca?.externalReference ?? "").trim();
  if (!refOficial) {
    return {
      ok: false,
      tipo: "referencia_ausente",
      motivo: `Cobrança ${idOficial} retornada pelo Asaas sem externalReference obrigatória.`,
    };
  }

  if (refOficial !== esperado.faturaId) {
    return {
      ok: false,
      tipo: "referencia_divergente",
      motivo: `Referência externa da cobrança ${idOficial} (${refOficial}) diverge da fatura ${esperado.faturaId}.`,
    };
  }

  const statusOficial = (cobranca?.status ?? "").trim().toUpperCase();
  if (!STATUS_COBRANCA_PAGA_ASAAS.has(statusOficial)) {
    return {
      ok: false,
      tipo: "nao_paga",
      statusOficial,
      motivo: `Cobrança ${idOficial} ainda não está paga no Asaas (status=${statusOficial || "ausente"}).`,
    };
  }

  if (
    typeof cobranca?.value !== "number" ||
    !Number.isFinite(cobranca.value) ||
    cobranca.value <= 0
  ) {
    return {
      ok: false,
      tipo: "valor_invalido",
      motivo: `Cobrança ${idOficial} sem valor numérico válido na API oficial do Asaas.`,
    };
  }

  let valorCentavos: number;
  try {
    valorCentavos = parseParaCentavos(cobranca.value);
  } catch {
    return {
      ok: false,
      tipo: "valor_precisao_invalida",
      motivo: `Valor da cobrança ${idOficial} possui precisão monetária inválida (${cobranca.value}).`,
    };
  }

  if (valorCentavos !== esperado.totalEsperadoCentavos) {
    return {
      ok: false,
      tipo: "valor_divergente",
      motivo: `Valor oficial da cobrança ${idOficial} (${centavosParaReais(valorCentavos).toFixed(2)}) diverge do total da fatura (${centavosParaReais(esperado.totalEsperadoCentavos).toFixed(2)}).`,
    };
  }

  return {
    ok: true,
    parceiroId: idOficial,
    referenciaExterna: refOficial,
    valorCentavos,
    statusOficial,
  };
}

export interface ConfirmarFaturaPlanoDeps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabaseAdmin?: any;
  obterCobrancaAsaas?: (cobrancaId: string) => Promise<CobrancaOficialAsaas>;
  buscarCobrancaPorReferencia?: (referenciaExterna: string) => Promise<PaginaCobrancasAsaas>;
}

export interface ConfirmarFaturaPlanoContext {
  userId: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any;
  contexto?: {
    platformContext?: { papeis: string[] } | null;
    papeisPlataforma?: string[];
    empresaId?: string | null;
    organizationContext?: { empresaId: string } | null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    [key: string]: any;
  } | null;
}

async function registrarDivergenciaFaturaObrigatoria(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  dados: {
    tipoInconsistencia: string;
    faturaId: string;
    empresaId: string;
    detalhes: Record<string, unknown>;
    acaoAuditoria?: string;
  },
): Promise<void> {
  const { data, error } = await admin.rpc("registrar_divergencia_financeira", {
    _tipo_inconsistencia: dados.tipoInconsistencia,
    _recurso_tipo: "fatura_plataforma",
    _recurso_id: dados.faturaId,
    _detalhes: dados.detalhes,
    _empresa_id: dados.empresaId,
    _acao_auditoria: dados.acaoAuditoria ?? `${dados.tipoInconsistencia}_alerta`,
  });

  if (
    error ||
    !data ||
    typeof data !== "object" ||
    (data as { ok?: boolean }).ok !== true ||
    !(data as { inconsistencia_id?: string }).inconsistencia_id
  ) {
    console.error(
      `[confirmarPagamentoFaturaPlano] Erro crítico ao gravar auditoria obrigatória (${dados.tipoInconsistencia}):`,
      { error, data, faturaId: dados.faturaId },
    );
    throw new Error(
      `Falha crítica ao persistir auditoria financeira obrigatória (${dados.tipoInconsistencia}). Operação bloqueada.`,
    );
  }
}

/**
 * Núcleo auditável de confirmação/conciliação de fatura SaaS:
 * - Fluxo de organização: consulta oficial obrigatória no Asaas (ID exato, externalReference obrigatória,
 *   status pago, valor exato em centavos inteiros, sem ambiguidade/paginação incompleta) -> `liquidar_fatura_plataforma_asaas` (4 args).
 * - Fluxo de administrador da plataforma (`admin_master`): caminho separado e auditado via
 *   `conciliar_fatura_plataforma_manual`, sem bypass para usuários comuns de organização.
 */
export async function executarConfirmacaoFaturaPlano(
  params: {
    data: {
      faturaId: string;
      metodo: "pix" | "cartao";
      conciliacaoManual?: boolean;
      justificativa?: string;
    };
    context: ConfirmarFaturaPlanoContext;
  },
  deps?: ConfirmarFaturaPlanoDeps,
): Promise<{
  ok: true;
  jaPaga?: boolean;
  status: "pago";
  modo?: "asaas" | "manual";
}> {
  const { data, context } = params;
  const admin = deps?.supabaseAdmin ?? (await getAdminClientSafe());
  if (!admin) {
    throw new Error(
      "Serviço administrativo do Supabase indisponível para confirmar a fatura com segurança.",
    );
  }

  const ehAdminMasterPlataforma = Boolean(
    context.contexto?.platformContext &&
    !context.contexto?.organizationContext &&
    context.contexto.platformContext.papeis.includes("admin_master") &&
    context.contexto.papeisPlataforma?.includes("admin_master") === true,
  );

  // Bloqueio explícito: usuário comum ou admin de organização JAMAS pode invocar conciliação manual
  if (data.conciliacaoManual === true && !ehAdminMasterPlataforma) {
    throw new Error(
      "Acesso negado: conciliação manual de fatura é exclusiva de administrador da plataforma.",
    );
  }

  // 1. Carrega a fatura respeitando o contexto de autorização
  let empresaIdEscopo: string | null = null;
  if (!ehAdminMasterPlataforma) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const org = requireOrganizationContext(context as any);
    empresaIdEscopo = org.empresaId ?? null;
    if (!empresaIdEscopo) {
      throw new Error("Agência não identificada.");
    }
  } else {
    empresaIdEscopo = context.contexto?.empresaId ?? null;
  }

  let queryFatura = admin.from("faturas_plataforma").select("*").eq("id", data.faturaId);
  if (empresaIdEscopo) {
    queryFatura = queryFatura.eq("empresa_id", empresaIdEscopo);
  }

  const { data: fatura, error: errFatura } = await queryFatura.maybeSingle();
  if (errFatura || !fatura) {
    throw new Error("Fatura não encontrada para esta organização.");
  }

  if (fatura.status === "pago" || fatura.status === "paga") {
    return { ok: true, jaPaga: true, status: "pago" };
  }

  let totalEsperadoCentavos: number;
  try {
    totalEsperadoCentavos = parseParaCentavos(fatura.total);
  } catch {
    throw new Error("Valor total da fatura possui precisão monetária inválida.");
  }
  if (totalEsperadoCentavos < 1) {
    throw new Error("Fatura com valor total inválido para liquidação.");
  }

  // 2A. Fluxo separado e auditado de conciliação manual (EXCLUSIVO admin_master + solicitação explícita)
  if (data.conciliacaoManual === true) {
    if (!ehAdminMasterPlataforma) {
      throw new Error(
        "Acesso negado: conciliação manual de fatura é exclusiva de administrador da plataforma.",
      );
    }

    const justificativaFinal =
      typeof data.justificativa === "string" ? data.justificativa.trim() : "";
    if (justificativaFinal.length < 5) {
      throw new Error(
        "Justificativa obrigatória com ao menos 5 caracteres para conciliação manual.",
      );
    }
    if (justificativaFinal.length > 500) {
      throw new Error("Justificativa para conciliação manual deve ter no máximo 500 caracteres.");
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: resManual, error: errManual } = await (admin.rpc as any)(
      "conciliar_fatura_plataforma_manual",
      {
        _fatura_id: data.faturaId,
        _ator_id: context.userId,
        _justificativa: justificativaFinal,
        _valor: centavosParaReais(totalEsperadoCentavos),
        _metodo: data.metodo,
      },
    );

    if (errManual) {
      throw new Error(errManual.message ?? "Falha na conciliação manual transacional da fatura.");
    }
    if (
      !resManual ||
      typeof resManual !== "object" ||
      (resManual as { ok?: boolean }).ok !== true
    ) {
      throw new Error(
        (resManual as { erro?: string } | null)?.erro ??
          "Não foi possível concluir a conciliação manual da fatura.",
      );
    }

    return { ok: true, status: "pago", modo: "manual" };
  }

  // 2B. Fluxo de confirmação automática via API oficial do Asaas (sempre obrigatório para organizações)
  const asaasMod =
    !deps?.obterCobrancaAsaas || !deps?.buscarCobrancaPorReferencia
      ? await import("./asaas.server")
      : null;
  const obterCobrancaAsaas = deps?.obterCobrancaAsaas ?? asaasMod!.obterCobrancaAsaas;
  const buscarCobrancaPorReferencia =
    deps?.buscarCobrancaPorReferencia ?? asaasMod!.buscarCobrancaPorReferencia;

  const referenciaProvedor = (fatura.referencia_provedor ?? "").trim();
  let confirmacaoOficial: Extract<ValidacaoCobrancaFaturaResultado, { ok: true }> | null = null;

  if (referenciaProvedor) {
    let cobranca: CobrancaOficialAsaas;
    try {
      cobranca = await obterCobrancaAsaas(referenciaProvedor);
    } catch (errGateway) {
      console.error(
        "[confirmarPagamentoFaturaPlano] Erro ao consultar cobrança por ID no Asaas:",
        errGateway,
      );
      throw new Error(
        "Não foi possível validar o pagamento com o Asaas no momento. Tente novamente em instantes.",
      );
    }

    const validacao = validarCobrancaAsaasParaFatura(cobranca, {
      faturaId: data.faturaId,
      totalEsperadoCentavos,
      cobrancaIdEsperado: referenciaProvedor,
    });

    if (!validacao.ok) {
      if (validacao.tipo === "nao_paga") {
        throw new Error(
          "Pagamento ainda não confirmado pelo Asaas. Se você já realizou o pagamento via Pix ou Cartão, aguarde alguns instantes pela compensação bancária e tente novamente.",
        );
      }

      await registrarDivergenciaFaturaObrigatoria(admin, {
        tipoInconsistencia: `fatura_plataforma_${validacao.tipo}`,
        faturaId: data.faturaId,
        empresaId: fatura.empresa_id,
        detalhes: {
          referencia_provedor: referenciaProvedor,
          cobranca_id_retornado: cobranca?.id ?? null,
          external_reference_retornada: cobranca?.externalReference ?? null,
          status_oficial: cobranca?.status ?? null,
          valor_retornado: cobranca?.value ?? null,
          total_esperado_centavos: totalEsperadoCentavos,
          motivo: validacao.motivo,
        },
      });

      throw new Error(`Liquidação bloqueada para revisão manual: ${validacao.motivo}`);
    }

    confirmacaoOficial = validacao;
  } else {
    let resultado: PaginaCobrancasAsaas;
    try {
      resultado = await buscarCobrancaPorReferencia(data.faturaId);
    } catch (errGateway) {
      console.error(
        "[confirmarPagamentoFaturaPlano] Erro ao buscar cobrança por referência no Asaas:",
        errGateway,
      );
      throw new Error(
        "Não foi possível validar o pagamento com o Asaas no momento. Tente novamente em instantes.",
      );
    }

    if (
      !resultado ||
      !Array.isArray(resultado.data) ||
      resultado.hasMore === true ||
      (typeof resultado.totalCount === "number" && resultado.totalCount > resultado.data.length)
    ) {
      await registrarDivergenciaFaturaObrigatoria(admin, {
        tipoInconsistencia: "fatura_plataforma_consulta_incompleta",
        faturaId: data.faturaId,
        empresaId: fatura.empresa_id,
        detalhes: {
          has_more: resultado?.hasMore ?? null,
          total_count: resultado?.totalCount ?? null,
          quantidade_retornada: Array.isArray(resultado?.data) ? resultado.data.length : null,
        },
      });
      throw new Error(
        "Consulta de cobranças no Asaas incompleta; liquidação bloqueada para revisão manual.",
      );
    }

    if (resultado.data.length === 0) {
      throw new Error(
        "Pagamento ainda não confirmado pelo Asaas. Se você já realizou o pagamento via Pix ou Cartão, aguarde alguns instantes pela compensação bancária e tente novamente.",
      );
    }

    // Valida identidade de todas as candidatas retornadas
    const candidatas = resultado.data;
    if (candidatas.length > 1) {
      await registrarDivergenciaFaturaObrigatoria(admin, {
        tipoInconsistencia: "fatura_plataforma_cobrancas_ambiguas",
        faturaId: data.faturaId,
        empresaId: fatura.empresa_id,
        detalhes: {
          quantidade: candidatas.length,
          candidatas: candidatas.map((c) => ({
            id: c.id ?? null,
            status: c.status ?? null,
            value: c.value ?? null,
            externalReference: c.externalReference ?? null,
          })),
        },
      });
      throw new Error(
        `Múltiplas cobranças (${candidatas.length}) localizadas no Asaas para a fatura; liquidação bloqueada para revisão manual.`,
      );
    }

    const unica = candidatas[0]!;
    const validacao = validarCobrancaAsaasParaFatura(unica, {
      faturaId: data.faturaId,
      totalEsperadoCentavos,
    });

    if (!validacao.ok) {
      if (validacao.tipo === "nao_paga") {
        throw new Error(
          "Pagamento ainda não confirmado pelo Asaas. Se você já realizou o pagamento via Pix ou Cartão, aguarde alguns instantes pela compensação bancária e tente novamente.",
        );
      }

      await registrarDivergenciaFaturaObrigatoria(admin, {
        tipoInconsistencia: `fatura_plataforma_${validacao.tipo}`,
        faturaId: data.faturaId,
        empresaId: fatura.empresa_id,
        detalhes: {
          cobranca_id_retornado: unica.id ?? null,
          external_reference_retornada: unica.externalReference ?? null,
          status_oficial: unica.status ?? null,
          valor_retornado: unica.value ?? null,
          total_esperado_centavos: totalEsperadoCentavos,
          motivo: validacao.motivo,
        },
      });

      throw new Error(`Liquidação bloqueada para revisão manual: ${validacao.motivo}`);
    }

    confirmacaoOficial = validacao;
  }

  // 3. Liquidação atômica exclusiva via service_role RPC com 4 argumentos obrigatórios (sem fallback parcial)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: resRpc, error: errRpc } = await (admin.rpc as any)(
    "liquidar_fatura_plataforma_asaas",
    {
      _fatura_id: data.faturaId,
      _parceiro_id: confirmacaoOficial.parceiroId,
      _valor: centavosParaReais(confirmacaoOficial.valorCentavos),
      _referencia_externa: confirmacaoOficial.referenciaExterna,
    },
  );

  if (errRpc) {
    throw new Error(errRpc.message ?? "Falha na liquidação transacional da fatura do plano.");
  }
  if (!resRpc || typeof resRpc !== "object" || (resRpc as { ok?: boolean }).ok !== true) {
    throw new Error(
      (resRpc as { erro?: string } | null)?.erro ?? "Não foi possível liquidar a fatura do plano.",
    );
  }

  return { ok: true, status: "pago", modo: "asaas" };
}

/**
 * Permite liquidar uma fatura de plano APÓS confirmação verificada no gateway Asaas
 * ou por conciliação manual autorizada por administrador da plataforma.
 */
export const confirmarPagamentoFaturaPlano = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: unknown) =>
    z
      .object({
        faturaId: z.string().uuid(),
        metodo: z.enum(["pix", "cartao"]),
        conciliacaoManual: z.boolean().optional(),
        justificativa: z.string().optional(),
      })
      .superRefine((val, ctx) => {
        if (val.conciliacaoManual === true) {
          const limpa = (val.justificativa ?? "").trim();
          if (limpa.length < 5) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["justificativa"],
              message:
                "Justificativa obrigatória com ao menos 5 caracteres para conciliação manual.",
            });
          } else if (limpa.length > 500) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["justificativa"],
              message: "Justificativa para conciliação manual deve ter no máximo 500 caracteres.",
            });
          }
        } else if (val.justificativa !== undefined && val.justificativa.trim().length > 500) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["justificativa"],
            message: "Justificativa deve ter no máximo 500 caracteres.",
          });
        }
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const payload: {
      faturaId: string;
      metodo: "pix" | "cartao";
      conciliacaoManual?: boolean;
      justificativa?: string;
    } = {
      faturaId: data.faturaId,
      metodo: data.metodo,
    };
    if (data.conciliacaoManual !== undefined) {
      payload.conciliacaoManual = data.conciliacaoManual;
    }
    if (data.justificativa !== undefined) {
      payload.justificativa = data.justificativa;
    }
    return executarConfirmacaoFaturaPlano({
      data: payload,
      context,
    });
  });
