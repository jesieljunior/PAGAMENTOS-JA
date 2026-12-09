import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { ArrowRight, Check, Loader2, LogOut } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { supabase } from "@/integrations/supabase/client";
import { formatarCnpjOuCpf, moeda } from "@/lib/dominio";
import { concluirCadastroComEmpresaEPlano } from "@/lib/onboarding.functions";
import { DIAS_TRIAL_PADRAO, PLANOS_CATALOGO } from "@/lib/planos-catalogo";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_authenticated/onboarding")({
  head: () => ({
    meta: [
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
      { title: "Cadastrar Agência e Escolher Plano — Já" },
      {
        name: "description",
        content:
          "Cadastre sua agência no Já, selecione seu plano inicial (com 7 dias de teste gratuito) e comece a escalar equipes, registrar ponto e pagar colaboradores.",
      },
      { property: "og:title", content: "Cadastrar Agência e Escolher Plano — Já" },
      {
        property: "og:description",
        content:
          "Primeiro passo no Já: cadastre sua agência e selecione seu plano com 7 dias grátis.",
      },
    ],
  }),
  component: Onboarding,
});

function Onboarding() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const concluirFn = useServerFn(concluirCadastroComEmpresaEPlano);

  const [nome, setNome] = useState("");
  const [cnpj, setCnpj] = useState("");
  const [planoCodigo, setPlanoCodigo] = useState("free");
  const [salvando, setSalvando] = useState(false);

  async function handleSair() {
    await queryClient.cancelQueries();
    queryClient.clear();
    await supabase.auth.signOut();
    navigate({ to: "/auth", replace: true });
  }

  async function handleConcluir(e: React.FormEvent) {
    e.preventDefault();

    if (!nome.trim()) {
      toast.error("Informe o nome da sua agência.");
      return;
    }

    const docLimpo = cnpj.replace(/\D+/g, "");
    if (docLimpo.length < 11) {
      toast.error("Informe um CNPJ (14 dígitos) ou CPF (11 dígitos) válido.");
      return;
    }

    setSalvando(true);
    try {
      const res = await concluirFn({
        data: {
          nomeEmpresa: nome.trim(),
          cnpj: docLimpo,
          planoCodigo,
        },
      });

      await queryClient.invalidateQueries();

      if (res.planoCodigo === "free") {
        toast.success(
          `Agência criada com sucesso! Você tem ${DIAS_TRIAL_PADRAO} dias de acesso gratuito liberados.`,
        );
      } else {
        toast.success(`Agência criada e plano ${res.planoNome} selecionado! Bem-vindo ao Já.`);
      }

      navigate({ to: "/painel", replace: true });
    } catch (err) {
      setSalvando(false);
      toast.error(err instanceof Error ? err.message : "Erro ao concluir cadastro da agência.");
    }
  }

  const planoAtivo = PLANOS_CATALOGO.find((p) => p.codigo === planoCodigo) || PLANOS_CATALOGO[0]!;

  return (
    <div className="min-h-dvh bg-[#F7F8FA] text-[#0B1221] font-sans flex flex-col justify-between selection:bg-blue-100 selection:text-blue-950">
      <div>
        {/* Cabeçalho 3 zonas consistente com Landing e Login */}
        <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-[#F7F8FA]/95">
          <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-8 px-5 sm:px-6 lg:px-10">
            <Link
              to="/"
              className="font-display text-2xl font-extrabold tracking-tight text-[#0B1221] whitespace-nowrap shrink-0"
            >
              Já
            </Link>

            <span className="hidden sm:inline text-sm font-medium text-slate-500 whitespace-nowrap">
              Configuração inicial
            </span>

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                void handleSair();
              }}
              className="h-9 rounded-lg border-slate-200/90 bg-white text-xs font-medium text-[#0B1221] hover:bg-slate-100 gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <LogOut className="size-3.5 text-slate-500" aria-hidden="true" />
              <span>Sair</span>
            </Button>
          </div>
        </header>

        <main
          id="conteudo-principal"
          className="mx-auto w-full max-w-6xl px-5 py-8 sm:px-6 sm:py-12 lg:px-10"
        >
          {/* Cabeçalho Editorial */}
          <div className="max-w-2xl">
            <div className="flex items-center gap-2.5 text-xs font-medium tracking-wide text-slate-500">
              <span className="font-semibold text-[#1D4ED8]">Swali Tecnologia</span>
              <span aria-hidden="true">·</span>
              <span>Primeiro acesso</span>
            </div>
            <h1 className="mt-3 font-display text-[clamp(1.75rem,3.2vw,2.5rem)] font-bold leading-[1.12] tracking-[-0.03em] text-[#0B1221] text-balance">
              Configure sua organização e escolha o plano inicial.
            </h1>
            <p className="mt-3 text-sm sm:text-base leading-relaxed text-slate-600">
              Comece com o plano gratuito de{" "}
              <strong className="font-semibold text-[#0B1221]">
                {DIAS_TRIAL_PADRAO} dias corridos
              </strong>{" "}
              para validar escalas, ponto digital e repasses, ou selecione diretamente o plano da
              sua operação.
            </p>
          </div>

          <form onSubmit={handleConcluir} className="mt-9 space-y-8">
            {/* Etapa 1: Dados da Organização */}
            <section className="rounded-2xl border border-slate-200/90 bg-white p-5 sm:p-7">
              <div className="border-b border-slate-200/80 pb-4">
                <h2 className="font-display text-base sm:text-lg font-bold text-[#0B1221]">
                  01. Dados da agência ou empresa
                </h2>
                <p className="mt-1 text-xs sm:text-sm text-slate-500">
                  Identificação usada em escalas, comprovantes de ponto e fechamentos financeiros.
                </p>
              </div>

              <div className="mt-5 grid gap-5 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="nome" className="text-xs sm:text-sm font-medium text-slate-700">
                    Nome da agência ou produtora <span className="text-red-500">*</span>
                  </Label>
                  <Input
                    id="nome"
                    required
                    placeholder="Ex: Prime Eventos & Produções"
                    value={nome}
                    onChange={(e) => setNome(e.target.value)}
                    className="h-12 rounded-xl border-slate-200/90 bg-white text-base sm:text-sm"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="cnpj" className="text-xs sm:text-sm font-medium text-slate-700">
                    CNPJ ou CPF do responsável <span className="text-red-500">*</span>
                  </Label>
                  <Input
                    id="cnpj"
                    required
                    placeholder="00.000.000/0000-00"
                    value={cnpj}
                    onChange={(e) => setCnpj(formatarCnpjOuCpf(e.target.value))}
                    className="h-12 rounded-xl border-slate-200/90 bg-white font-mono tabular-nums text-base sm:text-sm"
                  />
                  <p className="text-xs text-slate-500">
                    Informe o CNPJ da organização ou CPF caso atue como responsável individual.
                  </p>
                </div>
              </div>
            </section>

            {/* Etapa 2: Plano Inicial */}
            <section className="rounded-2xl border border-slate-200/90 bg-white p-5 sm:p-7">
              <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-2 border-b border-slate-200/80 pb-4">
                <div>
                  <h2 className="font-display text-base sm:text-lg font-bold text-[#0B1221]">
                    02. Escolha o plano inicial
                  </h2>
                  <p className="mt-1 text-xs sm:text-sm text-slate-500">
                    O teste gratuito dura{" "}
                    <strong className="font-semibold text-[#0B1221]">
                      {DIAS_TRIAL_PADRAO} dias corridos
                    </strong>{" "}
                    a partir do cadastro. Depois desse período, basta escolher o plano ideal.
                  </p>
                </div>
                <span className="text-xs font-semibold text-emerald-700 whitespace-nowrap">
                  {DIAS_TRIAL_PADRAO} dias grátis disponíveis
                </span>
              </div>

              <div className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                {PLANOS_CATALOGO.map((p) => {
                  const ehSelecionado = planoCodigo === p.codigo;
                  const ehTrial = p.codigo === "free";

                  return (
                    <button
                      key={p.codigo}
                      type="button"
                      onClick={() => setPlanoCodigo(p.codigo)}
                      aria-pressed={ehSelecionado}
                      className={cn(
                        "flex flex-col justify-between rounded-xl border p-4 text-left transition-all cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-[#1D4ED8]",
                        ehSelecionado
                          ? "border-[#1D4ED8] bg-[#EEF2FF]/45 ring-1 ring-[#1D4ED8]"
                          : "border-slate-200/90 bg-white hover:border-slate-300",
                      )}
                    >
                      <div>
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <h3 className="font-display text-sm sm:text-base font-bold text-[#0B1221]">
                              {p.nome}
                            </h3>
                            {p.badge ? (
                              <p className="text-[11px] font-semibold text-[#1D4ED8] mt-0.5">
                                {p.badge}
                              </p>
                            ) : null}
                          </div>
                          {ehSelecionado ? (
                            <span className="size-5 rounded-full bg-[#1D4ED8] flex items-center justify-center text-white shrink-0">
                              <Check className="size-3 stroke-[3]" aria-hidden="true" />
                            </span>
                          ) : (
                            <span className="size-5 rounded-full border border-slate-300 shrink-0" />
                          )}
                        </div>

                        <p className="mt-3 font-display text-2xl font-bold tracking-tight text-[#0B1221] tabular-nums">
                          {ehTrial ? "R$ 0" : moeda(p.mensalidade)}
                          <span className="text-xs font-sans font-normal text-slate-500">
                            {ehTrial ? ` / ${DIAS_TRIAL_PADRAO} dias` : " / mês"}
                          </span>
                        </p>

                        <p className="mt-2 text-xs text-slate-600 leading-relaxed">{p.descricao}</p>

                        <dl className="mt-4 space-y-2 border-t border-slate-200/80 pt-3 text-xs text-slate-600">
                          <div className="flex items-center justify-between gap-2">
                            <dt className="text-slate-500">Participações</dt>
                            <dd className="font-semibold text-[#0B1221] tabular-nums">
                              {p.participacoes_incluidas} inclusas
                            </dd>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <dt className="text-slate-500">Excedente</dt>
                            <dd className="font-mono text-[11px] font-medium text-[#0B1221] tabular-nums">
                              {moeda(p.valor_excedente)}/pessoa
                            </dd>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <dt className="text-slate-500">Eventos/ciclo</dt>
                            <dd className="font-semibold text-[#0B1221] tabular-nums">
                              {p.limite_eventos_ciclo ?? "Ilimitados"}
                            </dd>
                          </div>
                        </dl>

                        <ul className="mt-3.5 space-y-1.5 border-t border-slate-200/80 pt-3 text-xs text-slate-600">
                          <li className="flex items-center gap-1.5">
                            <Check className="size-3.5 text-emerald-600 shrink-0" />
                            <span>Ponto por QR Code e selfie auditável</span>
                          </li>
                          <li className="flex items-center gap-1.5">
                            <Check className="size-3.5 text-emerald-600 shrink-0" />
                            <span>Escalas, fechamentos e Pix</span>
                          </li>
                        </ul>
                      </div>

                      {ehTrial ? (
                        <p className="mt-4 pt-2.5 border-t border-slate-200/80 text-xs font-medium text-emerald-700">
                          Sem cobrança durante os {DIAS_TRIAL_PADRAO} dias de teste
                        </p>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Barra de Confirmação */}
            <div className="flex flex-col sm:flex-row items-center justify-between gap-4 border-t border-slate-200/80 pt-6">
              <p className="text-xs sm:text-sm text-slate-600 text-center sm:text-left tabular-nums">
                Plano selecionado:{" "}
                <strong className="font-semibold text-[#0B1221]">{planoAtivo.nome}</strong>{" "}
                <span className="text-slate-500">
                  {planoAtivo.codigo === "free"
                    ? `(${DIAS_TRIAL_PADRAO} dias sem cobrança)`
                    : `(${moeda(planoAtivo.mensalidade)} / mês)`}
                </span>
              </p>

              <Button
                type="submit"
                size="lg"
                disabled={salvando}
                className="w-full sm:w-auto min-w-[260px] h-12 rounded-xl bg-[#1D4ED8] hover:bg-[#1E40AF] text-white font-semibold text-sm sm:text-[15px] cursor-pointer"
              >
                {salvando ? (
                  <span className="inline-flex items-center gap-2">
                    <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                    <span>Configurando organização...</span>
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-2">
                    <span>
                      {planoAtivo.codigo === "free"
                        ? `Iniciar teste de ${DIAS_TRIAL_PADRAO} dias grátis`
                        : "Criar organização e avançar"}
                    </span>
                    <ArrowRight className="size-4" aria-hidden="true" />
                  </span>
                )}
              </Button>
            </div>
          </form>
        </main>
      </div>

      <footer className="border-t border-slate-200/80 bg-white py-5 px-5 sm:px-6 lg:px-10 text-center text-xs text-slate-500">
        Já — Gestão de Equipes, Ponto e Pagamentos ·{" "}
        <a
          href="https://www.swali.com.br/"
          target="_blank"
          rel="noreferrer"
          className="font-medium text-slate-700 hover:text-[#1D4ED8] hover:underline"
        >
          Swali Tecnologia LTDA
        </a>
      </footer>
    </div>
  );
}
