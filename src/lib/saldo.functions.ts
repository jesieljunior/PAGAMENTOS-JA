/**
 * Recarga de saldo pela própria agência: ela escolhe o valor e a forma de
 * pagamento, o Asaas gera Pix / boleto / fatura de cartão e o saldo entra
 * quando o pagamento é confirmado.
 */

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

const recargaSchema = z.object({
  valor: z.number().positive().max(1_000_000),
  forma: z.enum(["pix", "cartao", "boleto"]),
});

const dataMais = (dias: number) => {
  const d = new Date();
  d.setDate(d.getDate() + dias);
  return d.toISOString().slice(0, 10);
};

export const iniciarRecarga = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: unknown) => recargaSchema.parse(input))
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;

    const { exigirCapacidade } = await import("./autorizacao.server");
    await exigirCapacidade(supabase, userId, "financeiro.gerenciar");

    const { data: usuario } = await supabase
      .from("usuarios")
      .select("empresa_id, nome, email")
      .eq("id", userId)
      .maybeSingle();
    const empresaId = usuario?.empresa_id;
    if (!empresaId) throw new Error("Usuário sem agência.");
    const { exigirRecursoPlano } = await import("./plano.server");
    await exigirRecursoPlano(supabase, empresaId, "financeiro");

    const { data: empresa } = await supabase
      .from("empresas")
      .select("nome, cnpj, email_cobranca")
      .eq("id", empresaId)
      .maybeSingle();
    if (!empresa) throw new Error("Agência não encontrada.");

    const documento = (empresa.cnpj ?? "").replace(/\D+/g, "");
    if (documento.length !== 11 && documento.length !== 14)
      throw new Error(
        "O CNPJ da agência está incompleto. Corrija em Configurações antes de adicionar saldo.",
      );

    const vencimento = data.forma === "boleto" ? dataMais(3) : dataMais(0);

    const { data: registro, error: erroInsert } = await supabase
      .from("cobrancas")
      .insert({
        empresa_id: empresaId,
        tipo: "aporte_agencia",
        descricao: "Recarga de saldo Já",
        valor: data.valor,
        forma: data.forma,
        vencimento,
        provedor_pagamento: "asaas",
        status: "rascunho",
      })
      .select("id")
      .single();
    if (erroInsert || !registro) throw new Error(erroInsert?.message ?? "Falha ao registrar.");

    const { data: funding, error: erroFunding } = await supabase
      .from("fundings")
      .insert({
        empresa_id: empresaId,
        finalidade: "Pagamentos de prestadores",
        valor_total: data.valor,
        status: "pending",
        cobranca_id: registro.id,
        chave_idempotencia: crypto.randomUUID(),
        criado_por: userId,
      })
      .select("id")
      .single();
    if (erroFunding || !funding) {
      throw new Error(erroFunding?.message ?? "Falha ao registrar a disponibilização.");
    }

    try {
      const {
        garantirClienteAsaas,
        criarCobrancaAsaas,
        buscarCobrancaPorReferencia,
        obterCobrancaAsaas,
        obterPixQrCode,
      } = await import("./asaas.server");

      const clienteAsaasId = await garantirClienteAsaas({
        nome: empresa.nome,
        cpfCnpj: documento,
        email: empresa.email_cobranca ?? usuario?.email ?? null,
        telefone: null,
        referenciaExterna: empresaId,
      });

      let cobrancaId: string;
      let link: string | null;

      try {
        const cobrancaCriada = await criarCobrancaAsaas({
          clienteAsaasId,
          valor: data.valor,
          forma: data.forma,
          vencimento,
          descricao: "Recarga de saldo Já",
          referenciaExterna: registro.id,
        });
        cobrancaId = cobrancaCriada.id;
        link = cobrancaCriada.invoiceUrl ?? cobrancaCriada.bankSlipUrl ?? null;
      } catch (erroCriacao) {
        // O POST pode ter sido concluído no Asaas mesmo que a resposta tenha
        // expirado. Pesquisa pela referência local antes de considerar nova
        // cobrança ou orientar o usuário a tentar novamente.
        let resultadoBusca;
        try {
          resultadoBusca = await buscarCobrancaPorReferencia(registro.id);
        } catch (erroBusca) {
          const detalhe = erroBusca instanceof Error ? erroBusca.message : "falha na consulta";
          throw new Error(
            `Resultado da criação da recarga é desconhecido (${detalhe}). Não crie outra recarga; solicite reconciliação.`,
          );
        }

        const idEncontrado = resultadoBusca.data[0]?.id;
        if (!idEncontrado) {
          const detalhe =
            erroCriacao instanceof Error ? erroCriacao.message : "erro não identificado";
          throw new Error(
            `Asaas não confirmou se a cobrança foi criada (${detalhe}). Não crie outra recarga até reconciliar a referência ${registro.id}.`,
          );
        }

        const cobrancaRecuperada = await obterCobrancaAsaas(idEncontrado);
        if (
          cobrancaRecuperada.id !== idEncontrado ||
          cobrancaRecuperada.externalReference !== registro.id ||
          typeof cobrancaRecuperada.value !== "number" ||
          !Number.isFinite(cobrancaRecuperada.value) ||
          Math.round(cobrancaRecuperada.value * 100) !== Math.round(data.valor * 100)
        ) {
          throw new Error(
            `Cobrança encontrada no Asaas não corresponde à recarga local ${registro.id}; requer reconciliação.`,
          );
        }

        cobrancaId = cobrancaRecuperada.id;
        link = cobrancaRecuperada.invoiceUrl ?? null;
      }
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

      // Persistir o ID remoto e o link antes de buscar o QR Code. Se a consulta
      // do QR falhar, a recarga continua vinculada e não deve ser recriada.
      const dadosCobranca = {
        status: "aguardando_pagamento" as const,
        provedor_pagamento: "asaas",
        parceiro_cobranca_id: cobrancaId,
        link_pagamento: link,
        pix_copia_cola: null,
        erro: null,
      };
      const { data: cobrancaAtualizada, error: erroAtualizarCobranca } = await supabase
        .from("cobrancas")
        .update(dadosCobranca)
        .eq("id", registro.id)
        .select("id")
        .maybeSingle();

      if (erroAtualizarCobranca || !cobrancaAtualizada) {
        const { data: cobrancaAtualizadaAdmin, error: erroAtualizarAdmin } = await supabaseAdmin
          .from("cobrancas")
          .update(dadosCobranca)
          .eq("id", registro.id)
          .select("id")
          .maybeSingle();

        if (erroAtualizarAdmin || !cobrancaAtualizadaAdmin) {
          console.error(
            "[saldo] Cobrança criada no Asaas, mas não foi possível persistir o vínculo:",
            {
              cobrancaAsaasId: cobrancaId,
              erroAtualizarCobranca,
              erroAtualizarAdmin,
              linhaAtualizada: Boolean(cobrancaAtualizadaAdmin),
            },
          );
          throw new Error(
            `Cobrança criada no Asaas (${cobrancaId}), mas o vínculo local falhou. Não crie outra recarga; solicite reconciliação.`,
          );
        }
      }

      let pix: Awaited<ReturnType<typeof obterPixQrCode>> | null = null;
      if (data.forma === "pix") {
        try {
          pix = await obterPixQrCode(cobrancaId);
        } catch (erroQr) {
          const mensagemQr =
            erroQr instanceof Error ? erroQr.message : "Falha ao consultar QR Code Pix.";
          throw new Error(
            `Recarga criada e vinculada no Asaas, mas o QR Code não foi obtido: ${mensagemQr}. Não crie outra recarga; tente atualizar a cobrança existente.`,
          );
        }

        const { data: pixSalvo, error: erroSalvarPix } = await supabaseAdmin
          .from("cobrancas")
          .update({ pix_copia_cola: pix.payload })
          .eq("id", registro.id)
          .select("id")
          .maybeSingle();
        if (erroSalvarPix || !pixSalvo) {
          console.error(
            "[saldo] QR Code obtido, mas não foi possível persistir o payload:",
            erroSalvarPix,
            linhaAtualizada: Boolean(pixSalvo),
          );
        }
      }

      return {
        id: registro.id,
        link,
        pixCopiaCola: pix?.payload ?? null,
        pixImagem: pix?.imagem ?? null,
      };
    } catch (e) {
      const mensagem = e instanceof Error ? e.message : "Falha no parceiro de pagamento.";
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const { error: erroPersistirFalha } = await supabaseAdmin
        .from("cobrancas")
        .update({ erro: mensagem })
        .eq("id", registro.id);
      if (erroPersistirFalha) {
        console.error("[saldo] Não foi possível persistir o erro da recarga:", erroPersistirFalha);
      }
      throw new Error(mensagem);
    }
  });
