import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Calculator, Check, Pencil, Search, TriangleAlert } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { AppShell } from "@/components/app-shell";
import { EmptyState, ErrorState, LoadingBloco } from "@/components/states";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useSessao } from "@/hooks/use-sessao";
import { supabase } from "@/integrations/supabase/client";
import {
  calcularFechamento,
  dataHora,
  lista,
  moeda,
  ROTULO_TIPO_VALOR,
  um,
  type Ponto,
} from "@/lib/dominio";
import { parseValorPositivo } from "@/lib/moeda";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_authenticated/fechamento")({
  head: () => ({
    meta: [
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
      { title: "Fechamento de horas — Já" },
      {
        name: "description",
        content:
          "Gere o fechamento de cada escala a partir dos pontos aprovados, confira horas e valores e aprove para pagamento.",
      },
      { property: "og:title", content: "Fechamento de horas — Já" },
      {
        property: "og:description",
        content: "Horas trabalhadas, valores calculados e aprovação por evento.",
      },
    ],
  }),
  component: Fechamento,
});

function Fechamento() {
  const queryClient = useQueryClient();
  const { sessao } = useSessao();
  const [filtro, setFiltro] = useState<"todos" | "pendentes" | "aprovados" | "revisao">("todos");
  const [busca, setBusca] = useState("");
  const [correcao, setCorrecao] = useState<{
    escalaId: string;
    fechamentoId: string | null;
    valor: string;
  } | null>(null);

  const eventos = useQuery({
    queryKey: ["fechamento", "eventos"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("eventos")
        .select(
          "id, nome, status, data_inicio, equipes(id, nome, escalas(id, valor_combinado, tipo_valor, status, freelancers(nome), pontos(*), fechamentos(*)))",
        )
        .in("status", ["encerrando", "fechamento", "pagamento", "concluido"])
        .order("data_inicio", { ascending: false });
      if (error) throw error;
      return data;
    },
  });

  const invalidar = () => {
    queryClient.invalidateQueries({ queryKey: ["fechamento"] });
    queryClient.invalidateQueries({ queryKey: ["financeiro"] });
    queryClient.invalidateQueries({ queryKey: ["painel"] });
  };

  const gerar = useMutation({
    mutationFn: async (eventoId: string) => {
      const evento = eventos.data?.find((e) => e.id === eventoId);
      if (!evento) throw new Error("Evento não encontrado.");

      const linhas = evento.equipes
        .flatMap((q) => q.escalas)
        .filter((es) => es.status === "confirmado" && lista(es.fechamentos).length === 0)
        .map((es) => {
          const { horas, valor } = calcularFechamento(es, es.pontos as Ponto[]);
          return {
            escala_id: es.id,
            horas_trabalhadas: horas,
            valor_calculado: valor,
            status: "pendente_aprovacao" as const,
          };
        });

      if (linhas.length === 0) throw new Error("Nada novo para fechar neste evento.");
      const { error } = await supabase.from("fechamentos").insert(linhas);
      if (error) throw error;
      return linhas.length;
    },
    onSuccess: (n) => {
      toast.success(`${n} fechamento(s) gerado(s).`);
      invalidar();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const decidir = useMutation({
    mutationFn: async ({ id, status }: { id: string; status: "aprovado" | "contestado" }) => {
      const { error } = await supabase
        .from("fechamentos")
        .update({
          status,
          aprovado_por_id: status === "aprovado" ? (sessao?.usuario.id ?? null) : null,
          aprovado_em: status === "aprovado" ? new Date().toISOString() : null,
        })
        .eq("id", id);
      if (error) throw error;
    },
    onSuccess: invalidar,
    onError: (e: Error) => toast.error(e.message),
  });

  const corrigirValor = useMutation({
    mutationFn: async () => {
      if (!correcao) throw new Error("Escala não identificada.");
      const valor = parseValorPositivo(correcao.valor);
      const { error: erroEscala } = await supabase
        .from("escalas")
        .update({ valor_combinado: valor })
        .eq("id", correcao.escalaId);
      if (erroEscala) throw erroEscala;
      if (correcao.fechamentoId) {
        const { error: erroFechamento } = await supabase
          .from("fechamentos")
          .update({ valor_calculado: valor })
          .eq("id", correcao.fechamentoId)
          .neq("status", "aprovado");
        if (erroFechamento) throw erroFechamento;
      }
    },
    onSuccess: () => {
      toast.success("Valor da diária corrigido.");
      setCorrecao(null);
      invalidar();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const listaEventos = useMemo(() => eventos.data ?? [], [eventos.data]);

  const metricas = useMemo(() => {
    let pendentes = 0;
    let aprovados = 0;
    let revisoes = 0;
    let totalFechado = 0;

    for (const ev of listaEventos) {
      for (const eq of ev.equipes) {
        for (const es of eq.escalas) {
          const f = um(es.fechamentos);
          const previa = calcularFechamento(es, es.pontos as Ponto[]);
          if (previa.requerRevisao) revisoes += 1;
          if (f) {
            totalFechado += Number(f.valor_calculado);
            if (f.status === "aprovado") aprovados += 1;
            else pendentes += 1;
          }
        }
      }
    }

    return {
      eventos: listaEventos.length,
      pendentes,
      aprovados,
      revisoes,
      totalFechado,
    };
  }, [listaEventos]);

  const termo = busca.trim().toLowerCase();
  const eventosFiltrados = useMemo(() => {
    return listaEventos
      .map((e) => {
        const escalas = e.equipes.flatMap((q) =>
          q.escalas.map((es) => {
            const f = um(es.fechamentos);
            const previa = calcularFechamento(es, es.pontos as Ponto[]);
            return { ...es, equipe: q.nome, fechamento: f, previa };
          }),
        );

        const total = escalas
          .flatMap((es) => lista(es.fechamentos))
          .reduce((s, f) => s + Number(f.valor_calculado), 0);

        const pendentesGerar = escalas.filter(
          (es) => es.status === "confirmado" && lista(es.fechamentos).length === 0,
        ).length;

        const escalasFiltradas = escalas.filter((es) => {
          const bateFiltro =
            filtro === "todos" ||
            (filtro === "pendentes" && (!es.fechamento || es.fechamento.status !== "aprovado")) ||
            (filtro === "aprovados" && es.fechamento?.status === "aprovado") ||
            (filtro === "revisao" && es.previa.requerRevisao);

          const bateBusca =
            !termo ||
            e.nome.toLowerCase().includes(termo) ||
            (es.freelancers?.nome ?? "").toLowerCase().includes(termo) ||
            es.equipe.toLowerCase().includes(termo);

          return bateFiltro && bateBusca;
        });

        return { ...e, total, pendentesGerar, escalas, escalasFiltradas };
      })
      .filter((e) => (filtro === "todos" && !termo) || e.escalasFiltradas.length > 0);
  }, [listaEventos, filtro, termo]);

  const filtrosDisponiveis: Array<{
    id: typeof filtro;
    rotulo: string;
    total?: number;
  }> = [
    { id: "todos", rotulo: "Todos" },
    { id: "pendentes", rotulo: "Pendentes", total: metricas.pendentes },
    { id: "aprovados", rotulo: "Aprovados", total: metricas.aprovados },
    { id: "revisao", rotulo: "Com revisão", total: metricas.revisoes },
  ];

  return (
    <AppShell
      titulo="Fechamento"
      descricao="Horas e valores apurados a partir dos registros de ponto aprovados"
    >
      {eventos.isPending ? (
        <LoadingBloco linhas={5} />
      ) : eventos.isError ? (
        <ErrorState error={eventos.error} onRetry={() => eventos.refetch()} />
      ) : listaEventos.length === 0 ? (
        <div className="rounded-xl border border-border bg-card p-6 sm:p-8">
          <EmptyState
            titulo="Nenhum evento em fechamento"
            descricao="Avance o evento até Encerrando ou Fechamento para calcular e aprovar as horas trabalhadas da equipe."
            acao={
              <Button asChild size="sm" variant="outline">
                <Link to="/eventos">Ver agenda de eventos</Link>
              </Button>
            }
          />
        </div>
      ) : (
        <div className="space-y-6">
          {/* Faixa Unificada de Resumo */}
          <section
            aria-label="Resumo de fechamentos"
            className="grid grid-cols-2 lg:grid-cols-4 rounded-xl border border-border bg-card overflow-hidden divide-y lg:divide-y-0 divide-x divide-border/80"
          >
            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Eventos na fila</p>
              <p className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                {metricas.eventos}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Encerrando ou em finalização</p>
            </div>

            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Pendentes de aprovação</p>
              <p
                className={cn(
                  "mt-2 font-display text-2xl font-bold tracking-tight tabular-nums",
                  metricas.pendentes > 0 ? "text-primary" : "text-foreground",
                )}
              >
                {metricas.pendentes}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {metricas.revisoes > 0
                  ? `${metricas.revisoes} com alerta de revisão`
                  : "Aguardando conferência"}
              </p>
            </div>

            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Fechamentos aprovados</p>
              <p className="mt-2 font-display text-2xl font-bold tracking-tight text-emerald-700 dark:text-emerald-400 tabular-nums">
                {metricas.aprovados}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Liberados para pagamento</p>
            </div>

            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Total fechado</p>
              <p className="mt-2 font-display text-xl sm:text-2xl font-bold tracking-tight text-foreground tabular-nums truncate">
                {moeda(metricas.totalFechado)}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Soma dos fechamentos gerados</p>
            </div>
          </section>

          {/* Barra de Filtros e Busca */}
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div
              role="tablist"
              aria-label="Filtrar fechamentos por situação"
              className="inline-flex flex-wrap items-center gap-0.5 rounded-lg bg-muted/70 p-0.5 text-xs"
            >
              {filtrosDisponiveis.map((item) => {
                const ativo = filtro === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={ativo}
                    onClick={() => setFiltro(item.id)}
                    className={cn(
                      "h-8 px-2.5 rounded-md transition-colors text-xs whitespace-nowrap tabular-nums cursor-pointer",
                      ativo
                        ? "bg-card text-foreground font-semibold shadow-2xs"
                        : "text-muted-foreground font-medium hover:text-foreground",
                    )}
                  >
                    {item.rotulo}
                    {item.total !== undefined ? ` (${item.total})` : ""}
                  </button>
                );
              })}
            </div>

            <div className="relative w-full sm:w-64">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                type="search"
                placeholder="Buscar evento ou colaborador"
                aria-label="Buscar evento ou colaborador"
                value={busca}
                onChange={(e) => setBusca(e.target.value)}
                className="h-9 w-full pl-8 text-xs rounded-lg bg-card"
              />
            </div>
          </div>

          {/* Lista de Eventos em Fechamento */}
          {eventosFiltrados.length === 0 ? (
            <div className="rounded-xl border border-border bg-card p-6 sm:p-8">
              <EmptyState
                titulo="Nenhum fechamento encontrado"
                descricao="Ajuste o filtro ou a busca para visualizar os fechamentos dos eventos."
                acao={
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setFiltro("todos");
                      setBusca("");
                    }}
                  >
                    Limpar filtros
                  </Button>
                }
              />
            </div>
          ) : (
            <div className="space-y-4">
              {eventosFiltrados.map((e) => (
                <section
                  key={e.id}
                  className="rounded-xl border border-border bg-card overflow-hidden"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3.5 sm:px-5 bg-muted/20">
                    <div className="min-w-0">
                      <Link
                        to="/eventos/$eventoId"
                        params={{ eventoId: e.id }}
                        className="font-display text-sm font-semibold text-foreground hover:text-primary transition-colors block truncate"
                      >
                        {e.nome}
                      </Link>
                      <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                        <span className="font-mono text-[11px]">{dataHora(e.data_inicio)}</span> ·
                        Total fechado:{" "}
                        <strong className="font-mono font-semibold text-foreground">
                          {moeda(e.total)}
                        </strong>
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <StatusBadge status={e.status} />
                      <Button
                        size="sm"
                        variant={e.pendentesGerar > 0 ? "default" : "outline"}
                        className="h-8 px-3 text-xs whitespace-nowrap"
                        disabled={gerar.isPending}
                        onClick={() => gerar.mutate(e.id)}
                      >
                        <Calculator className="size-3.5" aria-hidden="true" />
                        <span>
                          {e.pendentesGerar > 0
                            ? `Gerar fechamentos (${e.pendentesGerar})`
                            : "Gerar fechamentos"}
                        </span>
                      </Button>
                    </div>
                  </div>

                  {e.escalasFiltradas.length === 0 ? (
                    <p className="px-5 py-8 text-center text-xs text-muted-foreground">
                      Nenhuma escala neste evento.
                    </p>
                  ) : (
                    <>
                      {/* Mobile */}
                      <ul className="md:hidden divide-y divide-border/70">
                        {e.escalasFiltradas.map((es) => {
                          const f = es.fechamento;
                          const previa = es.previa;
                          return (
                            <li key={es.id} className="p-4 space-y-2.5">
                              <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                  <p className="truncate text-sm font-semibold text-foreground">
                                    {es.freelancers?.nome}
                                  </p>
                                  <p className="truncate text-xs text-muted-foreground">
                                    {es.equipe} ·{" "}
                                    <span className="font-mono tabular-nums">
                                      {moeda(es.valor_combinado)}
                                    </span>{" "}
                                    ({ROTULO_TIPO_VALOR[es.tipo_valor]})
                                  </p>
                                </div>
                                {f ? (
                                  <StatusBadge status={f.status} />
                                ) : (
                                  <span className="text-xs text-muted-foreground">Prévia</span>
                                )}
                              </div>

                              <div className="flex items-center justify-between text-xs border-t border-border/60 pt-2">
                                <span className="font-mono text-muted-foreground tabular-nums">
                                  {(f ? Number(f.horas_trabalhadas) : previa.horas).toFixed(2)} h
                                </span>
                                <span className="font-mono text-sm font-semibold text-foreground tabular-nums">
                                  {moeda(f ? f.valor_calculado : previa.valor)}
                                </span>
                              </div>

                              {previa.requerRevisao ? (
                                <p className="flex items-center gap-1.5 text-xs text-amber-700 dark:text-amber-400">
                                  <TriangleAlert className="size-3.5 shrink-0" aria-hidden="true" />
                                  <span>{previa.motivoRevisao}</span>
                                </p>
                              ) : null}

                              <div className="flex flex-wrap items-center justify-end gap-1.5 pt-1">
                                {f ? (
                                  <>
                                    {f.status !== "aprovado" ? (
                                      <Button
                                        size="sm"
                                        className="h-9 px-3 bg-emerald-600 hover:bg-emerald-700 text-white text-xs"
                                        disabled={decidir.isPending}
                                        onClick={() =>
                                          decidir.mutate({ id: f.id, status: "aprovado" })
                                        }
                                      >
                                        <Check className="size-3.5" aria-hidden="true" />
                                        <span>Aprovar</span>
                                      </Button>
                                    ) : null}
                                    {f.status === "pendente_aprovacao" ? (
                                      <Button
                                        size="sm"
                                        variant="ghost"
                                        className="h-9 px-3 text-xs text-muted-foreground hover:text-foreground"
                                        disabled={decidir.isPending}
                                        onClick={() =>
                                          decidir.mutate({ id: f.id, status: "contestado" })
                                        }
                                      >
                                        <TriangleAlert className="size-3.5" aria-hidden="true" />
                                        <span>Contestar</span>
                                      </Button>
                                    ) : null}
                                    {es.tipo_valor === "diaria" && f.status !== "aprovado" ? (
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        className="h-9 px-3 text-xs"
                                        onClick={() =>
                                          setCorrecao({
                                            escalaId: es.id,
                                            fechamentoId: f.id,
                                            valor: String(es.valor_combinado),
                                          })
                                        }
                                      >
                                        <Pencil className="size-3.5" aria-hidden="true" />
                                        <span>Corrigir diária</span>
                                      </Button>
                                    ) : null}
                                  </>
                                ) : null}
                                {previa.requerRevisao ? (
                                  <Button
                                    asChild
                                    size="sm"
                                    variant="outline"
                                    className="h-9 px-3 text-xs"
                                  >
                                    <Link to="/operacao/$eventoId" params={{ eventoId: e.id }}>
                                      Corrigir pontos
                                    </Link>
                                  </Button>
                                ) : null}
                              </div>
                            </li>
                          );
                        })}
                      </ul>

                      {/* Desktop */}
                      <div className="hidden md:block overflow-x-auto">
                        <table className="w-full text-left text-xs">
                          <thead className="border-b border-border bg-muted/30 text-xs font-medium text-muted-foreground">
                            <tr>
                              <th className="px-5 py-2.5 font-medium">Colaborador</th>
                              <th className="px-3 py-2.5 font-medium">Acordo</th>
                              <th className="px-3 py-2.5 text-right font-medium">Horas</th>
                              <th className="px-3 py-2.5 text-right font-medium">Valor</th>
                              <th className="px-3 py-2.5 font-medium">Status</th>
                              <th className="px-5 py-2.5 text-right font-medium">Ações</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border/70">
                            {e.escalasFiltradas.map((es) => {
                              const f = es.fechamento;
                              const previa = es.previa;
                              return (
                                <tr key={es.id} className="transition-colors hover:bg-muted/35">
                                  <td className="px-5 py-3.5">
                                    <p className="font-semibold text-foreground">
                                      {es.freelancers?.nome}
                                    </p>
                                    <p className="text-[11px] text-muted-foreground">{es.equipe}</p>
                                    {previa.requerRevisao ? (
                                      <p className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium text-amber-700 dark:text-amber-400">
                                        <TriangleAlert
                                          className="size-3 shrink-0"
                                          aria-hidden="true"
                                        />
                                        <span>{previa.motivoRevisao}</span>
                                      </p>
                                    ) : null}
                                  </td>
                                  <td className="px-3 py-3.5 whitespace-nowrap text-muted-foreground">
                                    <span className="font-mono text-foreground tabular-nums">
                                      {moeda(es.valor_combinado)}
                                    </span>{" "}
                                    <span>{ROTULO_TIPO_VALOR[es.tipo_valor]}</span>
                                  </td>
                                  <td className="px-3 py-3.5 text-right whitespace-nowrap font-mono text-muted-foreground tabular-nums">
                                    {(f ? Number(f.horas_trabalhadas) : previa.horas).toFixed(2)} h
                                  </td>
                                  <td className="px-3 py-3.5 text-right whitespace-nowrap font-mono font-semibold text-foreground tabular-nums">
                                    {moeda(f ? f.valor_calculado : previa.valor)}
                                  </td>
                                  <td className="px-3 py-3.5 whitespace-nowrap">
                                    {f ? (
                                      <StatusBadge status={f.status} />
                                    ) : (
                                      <span className="text-muted-foreground">Prévia</span>
                                    )}
                                  </td>
                                  <td className="px-5 py-3.5 text-right whitespace-nowrap">
                                    <div className="inline-flex items-center justify-end gap-1.5">
                                      {f ? (
                                        <>
                                          {f.status !== "aprovado" ? (
                                            <Button
                                              size="sm"
                                              className="h-8 px-2.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium whitespace-nowrap"
                                              disabled={decidir.isPending}
                                              onClick={() =>
                                                decidir.mutate({ id: f.id, status: "aprovado" })
                                              }
                                            >
                                              <Check className="size-3.5" aria-hidden="true" />
                                              <span>Aprovar</span>
                                            </Button>
                                          ) : null}
                                          {f.status === "pendente_aprovacao" ? (
                                            <Button
                                              size="sm"
                                              variant="ghost"
                                              className="h-8 px-2.5 text-xs text-muted-foreground hover:text-foreground whitespace-nowrap"
                                              disabled={decidir.isPending}
                                              onClick={() =>
                                                decidir.mutate({ id: f.id, status: "contestado" })
                                              }
                                            >
                                              <TriangleAlert
                                                className="size-3.5"
                                                aria-hidden="true"
                                              />
                                              <span>Contestar</span>
                                            </Button>
                                          ) : null}
                                          {es.tipo_valor === "diaria" && f.status !== "aprovado" ? (
                                            <Button
                                              size="sm"
                                              variant="ghost"
                                              className="h-8 px-2.5 text-xs text-muted-foreground hover:text-foreground whitespace-nowrap"
                                              onClick={() =>
                                                setCorrecao({
                                                  escalaId: es.id,
                                                  fechamentoId: f.id,
                                                  valor: String(es.valor_combinado),
                                                })
                                              }
                                            >
                                              <Pencil className="size-3.5" aria-hidden="true" />
                                              <span>Corrigir diária</span>
                                            </Button>
                                          ) : null}
                                        </>
                                      ) : null}
                                      {previa.requerRevisao ? (
                                        <Button
                                          asChild
                                          size="sm"
                                          variant="outline"
                                          className="h-8 px-2.5 text-xs whitespace-nowrap"
                                        >
                                          <Link
                                            to="/operacao/$eventoId"
                                            params={{ eventoId: e.id }}
                                          >
                                            Corrigir pontos
                                          </Link>
                                        </Button>
                                      ) : null}
                                      {!previa.requerRevisao && (!f || f.status === "aprovado") ? (
                                        <span className="text-muted-foreground">—</span>
                                      ) : null}
                                    </div>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </>
                  )}
                </section>
              ))}
            </div>
          )}
        </div>
      )}

      <Dialog open={Boolean(correcao)} onOpenChange={(aberto) => !aberto && setCorrecao(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-display">Corrigir valor da diária</DialogTitle>
          </DialogHeader>
          <form
            className="space-y-4 pt-1"
            onSubmit={(e) => {
              e.preventDefault();
              corrigirValor.mutate();
            }}
          >
            <div className="space-y-1.5">
              <Label
                htmlFor="valor-diaria-correcao"
                className="text-xs font-medium text-foreground"
              >
                Valor combinado (R$)
              </Label>
              <Input
                id="valor-diaria-correcao"
                inputMode="decimal"
                required
                value={correcao?.valor ?? ""}
                onChange={(e) =>
                  setCorrecao((atual) => (atual ? { ...atual, valor: e.target.value } : atual))
                }
                placeholder="0,00"
              />
            </div>
            <DialogFooter className="pt-2">
              <Button type="button" variant="outline" onClick={() => setCorrecao(null)}>
                Cancelar
              </Button>
              <Button type="submit" disabled={corrigirValor.isPending}>
                {corrigirValor.isPending ? "Salvando..." : "Salvar correção"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}
