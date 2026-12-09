import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Download, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { AppShell } from "@/components/app-shell";
import { EmptyState, ErrorState, LoadingBloco } from "@/components/states";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSessao } from "@/hooks/use-sessao";
import { supabase } from "@/integrations/supabase/client";
import { calcularFechamento, dataCurta, lista, moeda, um, type Ponto } from "@/lib/dominio";

export const Route = createFileRoute("/_authenticated/relatorios")({
  head: () => ({
    meta: [
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
      { title: "Relatórios — Já" },
      {
        name: "description",
        content:
          "Resumo por evento: equipe, presenças, horas trabalhadas, custo total e pagamentos, com exportação em CSV.",
      },
      { property: "og:title", content: "Relatórios — Já" },
      {
        property: "og:description",
        content: "Custo, horas e pagamentos de cada evento da agência.",
      },
    ],
  }),
  component: Relatorios,
});

function Relatorios() {
  const { empresaId, pode, isPending: sessaoCarregando } = useSessao();
  const [busca, setBusca] = useState("");

  const eventos = useQuery({
    queryKey: ["relatorios", empresaId],
    enabled: Boolean(empresaId) && pode("relatorios.ver"),
    queryFn: async () => {
      if (!empresaId) throw new Error("Agência não encontrada.");
      const recurso = await supabase.rpc("recurso_habilitado", {
        _empresa_id: empresaId,
        _recurso: "financeiro",
      });
      if (recurso.error || !recurso.data)
        throw new Error(
          "Relatórios financeiros indisponíveis no Free. Faça upgrade em Plano e uso.",
        );
      const { data, error } = await supabase
        .from("eventos")
        .select(
          "id, nome, status, data_inicio, clientes(nome), equipes(nome, escalas(status, valor_combinado, tipo_valor, freelancers(nome), pontos(*), fechamentos(valor_calculado, horas_trabalhadas, status, pagamentos(status, valor))))",
        )
        .order("data_inicio", { ascending: false });
      if (error) throw error;
      return data;
    },
  });

  const exportarCsv = async (eventoId: string) => {
    if (!empresaId) return;
    const recurso = await supabase.rpc("recurso_habilitado", {
      _empresa_id: empresaId,
      _recurso: "exportacao_avancada",
    });
    if (recurso.error || !recurso.data) {
      toast.error("Exportação avançada indisponível no seu plano.");
      return;
    }
    const e = eventos.data?.find((x) => x.id === eventoId);
    if (!e) return;
    const linhas: string[][] = [
      ["Evento", "Equipe", "Freelancer", "Status da escala", "Horas", "Valor", "Pagamento"],
    ];
    for (const q of e.equipes) {
      for (const es of q.escalas) {
        const f = um(es.fechamentos);
        const p = um(f?.pagamentos);
        const previa = f ? null : calcularFechamento(es, es.pontos as Ponto[]);
        linhas.push([
          e.nome,
          q.nome,
          es.freelancers?.nome ?? "",
          es.status,
          String(f?.horas_trabalhadas ?? previa?.horas ?? 0),
          String(f?.valor_calculado ?? previa?.valor ?? 0),
          p?.status ?? "sem pagamento",
        ]);
      }
    }
    const csv = linhas
      .map((l) => l.map((c) => `"${c.replaceAll('"', '""')}"`).join(";"))
      .join("\n");
    const blob = new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `ja-${e.nome.toLowerCase().replace(/\W+/g, "-")}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success("CSV exportado.");
  };

  const linhasEventos = useMemo(() => {
    return (eventos.data ?? []).map((e) => {
      const escalas = e.equipes.flatMap((q) => q.escalas);
      const confirmados = escalas.filter((s) => s.status === "confirmado").length;
      const fechamentos = escalas.flatMap((s) => lista(s.fechamentos));
      const horas = fechamentos.reduce((s, f) => s + Number(f.horas_trabalhadas), 0);
      const custo = fechamentos.reduce((s, f) => s + Number(f.valor_calculado), 0);
      const pagos = fechamentos
        .flatMap((f) => lista(f.pagamentos))
        .filter((p) => p.status === "executado")
        .reduce((s, p) => s + Number(p.valor), 0);
      return {
        ...e,
        confirmados,
        totalEscalas: escalas.length,
        horas,
        custo,
        pagos,
      };
    });
  }, [eventos.data]);

  const totais = useMemo(
    () =>
      linhasEventos.reduce(
        (acc, item) => ({
          eventos: acc.eventos + 1,
          horas: acc.horas + item.horas,
          custo: acc.custo + item.custo,
          pagos: acc.pagos + item.pagos,
        }),
        { eventos: 0, horas: 0, custo: 0, pagos: 0 },
      ),
    [linhasEventos],
  );

  const filtrados = useMemo(() => {
    const termo = busca.trim().toLowerCase();
    if (!termo) return linhasEventos;
    return linhasEventos.filter(
      (e) =>
        e.nome.toLowerCase().includes(termo) ||
        (e.clientes?.nome ?? "").toLowerCase().includes(termo),
    );
  }, [linhasEventos, busca]);

  if (sessaoCarregando) {
    return (
      <AppShell titulo="Relatórios">
        <LoadingBloco linhas={5} />
      </AppShell>
    );
  }

  if (!pode("relatorios.ver")) {
    return (
      <AppShell titulo="Relatórios">
        <div className="rounded-xl border border-border bg-card p-6 sm:p-8">
          <EmptyState
            titulo="Acesso restrito"
            descricao="Somente a administração e o setor financeiro têm permissão para acessar os relatórios."
          />
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell
      titulo="Relatórios"
      descricao="Consolidado de horas trabalhadas, custos e pagamentos por evento"
    >
      {eventos.isPending ? (
        <LoadingBloco linhas={5} />
      ) : eventos.isError ? (
        <ErrorState error={eventos.error} onRetry={() => eventos.refetch()} />
      ) : linhasEventos.length === 0 ? (
        <div className="rounded-xl border border-border bg-card p-6 sm:p-8">
          <EmptyState
            titulo="Nenhum evento encontrado"
            descricao="Crie e execute eventos para acompanhar os relatórios consolidados e exportar planilhas CSV."
          />
        </div>
      ) : (
        <div className="space-y-6">
          {/* Faixa Unificada de Totais */}
          <section
            aria-label="Totais consolidados"
            className="grid grid-cols-2 lg:grid-cols-4 rounded-xl border border-border bg-card overflow-hidden divide-y lg:divide-y-0 divide-x divide-border/80"
          >
            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Eventos apurados</p>
              <p className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                {totais.eventos}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Histórico geral</p>
            </div>
            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Horas fechadas</p>
              <p className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                {totais.horas.toFixed(1)} h
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Somatório de jornadas</p>
            </div>
            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Custo total fechado</p>
              <p className="mt-2 font-display text-xl sm:text-2xl font-bold tracking-tight text-foreground tabular-nums truncate">
                {moeda(totais.custo)}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Diárias e horas apuradas</p>
            </div>
            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Total liquidado</p>
              <p className="mt-2 font-display text-xl sm:text-2xl font-bold tracking-tight text-emerald-700 dark:text-emerald-400 tabular-nums truncate">
                {moeda(totais.pagos)}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Repasses Pix executados</p>
            </div>
          </section>

          {/* Tabela / Lista Consolidada */}
          <section className="rounded-xl border border-border bg-card overflow-hidden">
            <div className="flex flex-col gap-3 border-b border-border px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
              <div className="flex items-baseline gap-2">
                <h2 className="font-display text-sm font-semibold text-foreground">
                  Apuração por evento
                </h2>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {filtrados.length}
                  {filtrados.length !== linhasEventos.length ? ` de ${linhasEventos.length}` : ""}
                </span>
              </div>

              <div className="relative w-full sm:w-64">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  type="search"
                  placeholder="Buscar evento ou cliente"
                  aria-label="Buscar evento ou cliente"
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
                  descricao="Limpe o filtro de pesquisa para listar todos os eventos."
                />
              </div>
            ) : (
              <>
                {/* Mobile */}
                <div className="md:hidden divide-y divide-border/70">
                  {filtrados.map((e) => (
                    <div key={e.id} className="p-4 space-y-3">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <Link
                            to="/eventos/$eventoId"
                            params={{ eventoId: e.id }}
                            className="font-display font-semibold text-sm text-foreground hover:text-primary transition-colors block truncate"
                          >
                            {e.nome}
                          </Link>
                          <p className="text-xs text-muted-foreground">
                            <span className="font-mono text-[11px]">
                              {dataCurta(e.data_inicio)}
                            </span>
                            {e.clientes?.nome ? ` · ${e.clientes.nome}` : ""}
                          </p>
                        </div>
                        <StatusBadge status={e.status} />
                      </div>

                      <dl className="grid grid-cols-2 gap-2.5 text-xs border-t border-border/60 pt-2.5">
                        <div>
                          <dt className="text-muted-foreground">Confirmados</dt>
                          <dd className="font-mono font-medium text-foreground tabular-nums">
                            {e.confirmados} de {e.totalEscalas}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-muted-foreground">Horas</dt>
                          <dd className="font-mono font-medium text-foreground tabular-nums">
                            {e.horas.toFixed(2)} h
                          </dd>
                        </div>
                        <div>
                          <dt className="text-muted-foreground">Custo total</dt>
                          <dd className="font-mono font-semibold text-foreground tabular-nums">
                            {moeda(e.custo)}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-muted-foreground">Pago</dt>
                          <dd className="font-mono font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums">
                            {moeda(e.pagos)}
                          </dd>
                        </div>
                      </dl>

                      <div className="flex justify-end">
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-9 px-3 text-xs"
                          onClick={() => exportarCsv(e.id)}
                        >
                          <Download className="size-3.5" aria-hidden="true" />
                          <span>Exportar CSV</span>
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Desktop */}
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-border bg-muted/30 text-muted-foreground">
                      <tr>
                        <th className="px-5 py-3 font-medium">Evento</th>
                        <th className="px-3 py-3 font-medium">Data</th>
                        <th className="px-3 py-3 font-medium text-right">Confirmados</th>
                        <th className="px-3 py-3 font-medium text-right">Horas</th>
                        <th className="px-3 py-3 font-medium text-right">Custo total</th>
                        <th className="px-3 py-3 font-medium text-right">Pago</th>
                        <th className="px-3 py-3 font-medium">Status</th>
                        <th className="px-5 py-3 font-medium text-right">Exportar</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/70">
                      {filtrados.map((e) => (
                        <tr key={e.id} className="hover:bg-muted/35 transition-colors">
                          <td className="px-5 py-3.5">
                            <Link
                              to="/eventos/$eventoId"
                              params={{ eventoId: e.id }}
                              className="font-semibold text-foreground hover:text-primary transition-colors block truncate max-w-[240px]"
                            >
                              {e.nome}
                            </Link>
                            {e.clientes?.nome ? (
                              <p className="text-[11px] text-muted-foreground truncate max-w-[240px]">
                                {e.clientes.nome}
                              </p>
                            ) : null}
                          </td>
                          <td className="px-3 py-3.5 font-mono text-[11px] text-muted-foreground whitespace-nowrap tabular-nums">
                            {dataCurta(e.data_inicio)}
                          </td>
                          <td className="px-3 py-3.5 text-right font-mono text-muted-foreground whitespace-nowrap tabular-nums">
                            {e.confirmados}/{e.totalEscalas}
                          </td>
                          <td className="px-3 py-3.5 text-right font-mono text-muted-foreground whitespace-nowrap tabular-nums">
                            {e.horas.toFixed(2)} h
                          </td>
                          <td className="px-3 py-3.5 text-right font-mono font-semibold text-foreground whitespace-nowrap tabular-nums">
                            {moeda(e.custo)}
                          </td>
                          <td className="px-3 py-3.5 text-right font-mono font-semibold text-emerald-700 dark:text-emerald-400 whitespace-nowrap tabular-nums">
                            {moeda(e.pagos)}
                          </td>
                          <td className="px-3 py-3.5 whitespace-nowrap">
                            <StatusBadge status={e.status} />
                          </td>
                          <td className="px-5 py-3.5 text-right whitespace-nowrap">
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-8 px-2.5 text-xs whitespace-nowrap"
                              onClick={() => exportarCsv(e.id)}
                            >
                              <Download className="size-3.5" aria-hidden="true" />
                              <span>CSV</span>
                            </Button>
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
