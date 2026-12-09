import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { CalendarDays, ChevronRight, MapPin, Radio, Search } from "lucide-react";
import { useMemo, useState } from "react";

import { AppShell } from "@/components/app-shell";
import { EmptyState, ErrorState, LoadingBloco } from "@/components/states";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { supabase } from "@/integrations/supabase/client";
import { dataHora } from "@/lib/dominio";

export const Route = createFileRoute("/_authenticated/operacao/")({
  head: () => ({
    meta: [
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
      { title: "Operação em campo — Já" },
      {
        name: "description",
        content:
          "Acompanhe os eventos em andamento, aprove os registros de ponto da equipe e registre ocorrências.",
      },
      { property: "og:title", content: "Operação em campo — Já" },
      {
        property: "og:description",
        content: "Presença, ponto e ocorrências dos eventos em andamento.",
      },
    ],
  }),
  component: Operacao,
});

function Operacao() {
  const [busca, setBusca] = useState("");

  const eventos = useQuery({
    queryKey: ["eventos", "operacao"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("eventos")
        .select("id, nome, local, data_inicio, status, clientes(nome)")
        .in("status", ["pronto", "em_execucao", "encerrando"])
        .order("data_inicio");
      if (error) throw error;
      return data;
    },
  });

  const lista = useMemo(() => eventos.data ?? [], [eventos.data]);

  const metricas = useMemo(
    () => ({
      prontos: lista.filter((e) => e.status === "pronto").length,
      emExecucao: lista.filter((e) => e.status === "em_execucao").length,
      encerrando: lista.filter((e) => e.status === "encerrando").length,
    }),
    [lista],
  );

  const filtrados = useMemo(() => {
    const termo = busca.trim().toLowerCase();
    if (!termo) return lista;
    return lista.filter(
      (e) =>
        e.nome.toLowerCase().includes(termo) ||
        (e.local ?? "").toLowerCase().includes(termo) ||
        (e.clientes?.nome ?? "").toLowerCase().includes(termo),
    );
  }, [lista, busca]);

  return (
    <AppShell
      titulo="Operação"
      descricao="Eventos prontos, em execução ou em encerramento para controle de ponto"
    >
      {eventos.isPending ? (
        <LoadingBloco linhas={4} />
      ) : eventos.isError ? (
        <ErrorState error={eventos.error} onRetry={() => eventos.refetch()} />
      ) : lista.length === 0 ? (
        <div className="rounded-xl border border-border bg-card p-6 sm:p-8">
          <EmptyState
            titulo="Nenhum evento em campo no momento"
            descricao="Quando um evento atingir o status Pronto, Em execução ou Encerrando, ele aparece automaticamente aqui para supervisão de presença."
            acao={
              <Button asChild size="sm" variant="outline">
                <Link to="/eventos">Ver agenda de eventos</Link>
              </Button>
            }
          />
        </div>
      ) : (
        <div className="space-y-6">
          {/* Faixa de resumo operacional */}
          <section
            aria-label="Resumo da operação em campo"
            className="grid grid-cols-1 sm:grid-cols-3 rounded-xl border border-border bg-card overflow-hidden divide-y sm:divide-y-0 sm:divide-x divide-border/80"
          >
            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Prontos para início</p>
              <p className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                {metricas.prontos}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Escalas confirmadas</p>
            </div>
            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Em execução</p>
              <p
                className={`mt-2 font-display text-2xl font-bold tracking-tight tabular-nums ${
                  metricas.emExecucao > 0 ? "text-primary" : "text-foreground"
                }`}
              >
                {metricas.emExecucao}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Recebendo batidas de ponto</p>
            </div>
            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Em encerramento</p>
              <p className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                {metricas.encerrando}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Conferência final de saídas</p>
            </div>
          </section>

          {/* Lista de eventos em campo */}
          <section className="rounded-xl border border-border bg-card overflow-hidden">
            <div className="flex flex-col gap-3 border-b border-border px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
              <div className="flex items-baseline gap-2">
                <h2 className="font-display text-sm font-semibold text-foreground">
                  Eventos em campo
                </h2>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {filtrados.length}
                  {filtrados.length !== lista.length ? ` de ${lista.length}` : ""}
                </span>
              </div>

              <div className="relative w-full sm:w-64">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  type="search"
                  placeholder="Buscar evento, local ou cliente"
                  aria-label="Buscar evento, local ou cliente"
                  value={busca}
                  onChange={(e) => setBusca(e.target.value)}
                  className="h-9 w-full pl-8 text-xs rounded-lg bg-background"
                />
              </div>
            </div>

            {filtrados.length === 0 ? (
              <div className="p-6 sm:p-8">
                <EmptyState
                  titulo="Nenhum evento encontrado"
                  descricao="Limpe o campo de busca para listar todos os eventos em campo."
                  acao={
                    <Button size="sm" variant="outline" onClick={() => setBusca("")}>
                      Limpar busca
                    </Button>
                  }
                />
              </div>
            ) : (
              <>
                {/* Mobile */}
                <div className="sm:hidden divide-y divide-border/70">
                  {filtrados.map((e) => (
                    <div key={e.id} className="p-4 space-y-2.5">
                      <div className="flex items-start justify-between gap-2">
                        <Link
                          to="/operacao/$eventoId"
                          params={{ eventoId: e.id }}
                          className="font-display font-semibold text-sm text-foreground hover:text-primary transition-colors line-clamp-1"
                        >
                          {e.nome}
                        </Link>
                        <StatusBadge status={e.status} />
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                        <span className="inline-flex items-center gap-1.5 font-mono text-[11px] tabular-nums">
                          <CalendarDays className="size-3.5 text-muted-foreground/70" />
                          {dataHora(e.data_inicio)}
                        </span>
                        {e.local ? (
                          <span className="inline-flex items-center gap-1.5 truncate max-w-[200px]">
                            <MapPin className="size-3.5 text-muted-foreground/70 shrink-0" />
                            {e.local}
                          </span>
                        ) : null}
                        {e.clientes?.nome ? (
                          <span className="truncate max-w-[180px]">{e.clientes.nome}</span>
                        ) : null}
                      </div>
                      <div className="flex items-center justify-end gap-2 pt-1">
                        <Button asChild size="sm" className="h-9 px-3 text-xs gap-1.5">
                          <Link to="/operacao/$eventoId" params={{ eventoId: e.id }}>
                            <Radio className="size-3.5" aria-hidden="true" />
                            <span>Abrir folha de ponto</span>
                          </Link>
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Desktop */}
                <div className="hidden sm:block overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-border bg-muted/30 text-xs font-medium text-muted-foreground">
                      <tr>
                        <th className="px-5 py-3 font-medium">Evento</th>
                        <th className="px-3 py-3 font-medium">Cliente</th>
                        <th className="px-3 py-3 font-medium">Início</th>
                        <th className="px-3 py-3 font-medium">Local</th>
                        <th className="px-3 py-3 font-medium">Status</th>
                        <th className="px-5 py-3 text-right font-medium">Ações</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/70">
                      {filtrados.map((e) => (
                        <tr key={e.id} className="transition-colors hover:bg-muted/35">
                          <td className="px-5 py-3.5">
                            <Link
                              to="/operacao/$eventoId"
                              params={{ eventoId: e.id }}
                              className="font-semibold text-foreground hover:text-primary transition-colors block truncate max-w-[260px]"
                            >
                              {e.nome}
                            </Link>
                          </td>
                          <td className="px-3 py-3.5 text-muted-foreground truncate max-w-[160px]">
                            {e.clientes?.nome || "—"}
                          </td>
                          <td className="px-3 py-3.5 text-muted-foreground whitespace-nowrap font-mono text-[11px] tabular-nums">
                            {dataHora(e.data_inicio)}
                          </td>
                          <td className="px-3 py-3.5 text-muted-foreground truncate max-w-[180px]">
                            {e.local || "—"}
                          </td>
                          <td className="px-3 py-3.5 whitespace-nowrap">
                            <StatusBadge status={e.status} />
                          </td>
                          <td className="px-5 py-3.5 text-right whitespace-nowrap">
                            <div className="inline-flex items-center justify-end gap-1.5">
                              <Button
                                asChild
                                size="sm"
                                variant="ghost"
                                className="h-8 px-2.5 text-xs text-muted-foreground hover:text-foreground"
                              >
                                <Link to="/eventos/$eventoId" params={{ eventoId: e.id }}>
                                  Evento
                                </Link>
                              </Button>
                              <Button
                                asChild
                                size="sm"
                                variant="outline"
                                className="h-8 px-3 text-xs gap-1.5 font-medium"
                              >
                                <Link to="/operacao/$eventoId" params={{ eventoId: e.id }}>
                                  <span>Abrir ponto</span>
                                  <ChevronRight className="size-3.5" aria-hidden="true" />
                                </Link>
                              </Button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>
        </div>
      )}
    </AppShell>
  );
}
