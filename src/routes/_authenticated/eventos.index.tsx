import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { CalendarDays, ChevronRight, MapPin, Plus, Radio, Search } from "lucide-react";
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
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useSessao } from "@/hooks/use-sessao";
import { supabase } from "@/integrations/supabase/client";
import { dataHora, ORDEM_STATUS_EVENTO, ROTULO_STATUS_EVENTO } from "@/lib/dominio";

export const Route = createFileRoute("/_authenticated/eventos/")({
  head: () => ({
    meta: [
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
      { title: "Eventos — Já" },
      {
        name: "description",
        content:
          "Todos os eventos da agência com status do ciclo: planejamento, escala, confirmações, execução, fechamento e pagamento.",
      },
      { property: "og:title", content: "Eventos — Já" },
      {
        property: "og:description",
        content: "Acompanhe o ciclo completo de cada evento da agência.",
      },
    ],
  }),
  component: Eventos,
});

function NovoEvento({ onFechar }: { onFechar: () => void }) {
  const { empresaId } = useSessao();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [nome, setNome] = useState("");
  const [local, setLocal] = useState("");
  const [clienteId, setClienteId] = useState<string>("");
  const [inicio, setInicio] = useState("");
  const [fim, setFim] = useState("");

  const clientes = useQuery({
    queryKey: ["clientes"],
    queryFn: async () => {
      const { data, error } = await supabase.from("clientes").select("*").order("nome");
      if (error) throw error;
      return data;
    },
  });

  const criar = useMutation({
    mutationFn: async () => {
      const agora = Date.now();
      const fimTimestamp = fim ? new Date(fim).getTime() : 0;
      const expiraMs = Math.max(
        fimTimestamp > 0 ? fimTimestamp + 12 * 60 * 60_000 : 0,
        agora + 24 * 60 * 60_000,
      );
      const qr_code_expira_em = new Date(expiraMs).toISOString();

      const { data, error } = await supabase
        .from("eventos")
        .insert({
          empresa_id: empresaId!,
          cliente_id: clienteId || null,
          nome: nome.trim(),
          local: local.trim() || null,
          data_inicio: new Date(inicio).toISOString(),
          data_fim: fim ? new Date(fim).toISOString() : null,
          qr_code_expira_em,
        })
        .select("id")
        .single();
      if (error) throw error;
      return data;
    },
    onSuccess: (evento) => {
      queryClient.invalidateQueries({ queryKey: ["eventos"] });
      toast.success("Evento criado.");
      onFechar();
      navigate({ to: "/eventos/$eventoId", params: { eventoId: evento.id } });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        criar.mutate();
      }}
      className="space-y-4 pt-1"
    >
      <div className="space-y-1.5">
        <Label htmlFor="e-nome" className="text-xs font-medium text-foreground">
          Nome do evento
        </Label>
        <Input
          id="e-nome"
          required
          placeholder="Ex.: Convenção Anual, Festival de Inverno..."
          value={nome}
          onChange={(e) => setNome(e.target.value)}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="e-cliente" className="text-xs font-medium text-foreground">
          Cliente
        </Label>
        <Select value={clienteId} onValueChange={setClienteId}>
          <SelectTrigger id="e-cliente">
            <SelectValue placeholder="Sem cliente vinculado" />
          </SelectTrigger>
          <SelectContent>
            {(clientes.data ?? []).map((c) => (
              <SelectItem key={c.id} value={c.id}>
                {c.nome}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="e-local" className="text-xs font-medium text-foreground">
          Local
        </Label>
        <Input
          id="e-local"
          placeholder="Endereço, pavilhão ou espaço do evento"
          value={local}
          onChange={(e) => setLocal(e.target.value)}
        />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="e-inicio" className="text-xs font-medium text-foreground">
            Início
          </Label>
          <Input
            id="e-inicio"
            type="datetime-local"
            required
            value={inicio}
            onChange={(e) => setInicio(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="e-fim" className="text-xs font-medium text-foreground">
            Fim (opcional)
          </Label>
          <Input
            id="e-fim"
            type="datetime-local"
            value={fim}
            onChange={(e) => setFim(e.target.value)}
          />
        </div>
      </div>
      <DialogFooter className="pt-2">
        <Button type="button" variant="outline" onClick={onFechar}>
          Cancelar
        </Button>
        <Button type="submit" disabled={criar.isPending}>
          {criar.isPending ? "Criando..." : "Criar evento"}
        </Button>
      </DialogFooter>
    </form>
  );
}

function Eventos() {
  const { pode } = useSessao();
  const [novo, setNovo] = useState(false);
  const [filtro, setFiltro] = useState("todos");
  const [busca, setBusca] = useState("");

  const q = useQuery({
    queryKey: ["eventos"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("eventos")
        .select("*, clientes(nome)")
        .order("data_inicio", { ascending: false });
      if (error) throw error;
      return data;
    },
  });

  const todos = useMemo(() => q.data ?? [], [q.data]);

  const metricas = useMemo(() => {
    const emCampo = todos.filter((e) =>
      ["pronto", "em_execucao", "encerrando"].includes(e.status),
    ).length;
    const emPreparacao = todos.filter((e) =>
      ["planejamento", "escala", "confirmacoes"].includes(e.status),
    ).length;
    const emFinalizacao = todos.filter((e) =>
      ["fechamento", "pagamento", "concluido"].includes(e.status),
    ).length;
    return { total: todos.length, emCampo, emPreparacao, emFinalizacao };
  }, [todos]);

  const termo = busca.trim().toLowerCase();
  const lista = useMemo(
    () =>
      todos.filter(
        (e) =>
          (filtro === "todos" || e.status === filtro) &&
          (!termo ||
            e.nome.toLowerCase().includes(termo) ||
            (e.local ?? "").toLowerCase().includes(termo) ||
            (e.clientes?.nome ?? "").toLowerCase().includes(termo)),
      ),
    [todos, filtro, termo],
  );

  const temFiltroAtivo = filtro !== "todos" || termo.length > 0;

  return (
    <AppShell
      titulo="Eventos"
      descricao="Ciclo completo da agenda, do planejamento à liquidação financeira"
      acoes={
        <Dialog open={novo} onOpenChange={setNovo}>
          <DialogTrigger asChild>
            <Button
              size="sm"
              className="h-9 px-3.5 text-xs font-semibold gap-1.5 rounded-lg whitespace-nowrap shrink-0"
            >
              <Plus className="size-3.5" aria-hidden="true" />
              <span>Novo evento</span>
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle className="font-display">Novo evento</DialogTitle>
            </DialogHeader>
            <NovoEvento onFechar={() => setNovo(false)} />
          </DialogContent>
        </Dialog>
      }
    >
      {q.isPending ? (
        <LoadingBloco linhas={5} />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : (
        <div className="space-y-6">
          {/* Faixa Unificada de Resumo */}
          <section
            aria-label="Resumo de eventos"
            className="grid grid-cols-2 lg:grid-cols-4 rounded-xl border border-border bg-card overflow-hidden divide-y lg:divide-y-0 divide-x divide-border/80"
          >
            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Total na agenda</p>
              <p className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                {metricas.total}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Eventos cadastrados</p>
            </div>

            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Em preparação</p>
              <p className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                {metricas.emPreparacao}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Planejamento e escala</p>
            </div>

            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Em campo</p>
              <p
                className={`mt-2 font-display text-2xl font-bold tracking-tight tabular-nums ${
                  metricas.emCampo > 0 ? "text-primary" : "text-foreground"
                }`}
              >
                {metricas.emCampo}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Prontos ou em execução</p>
            </div>

            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Finalização e concluídos</p>
              <p className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                {metricas.emFinalizacao}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Fechamento e pagamento</p>
            </div>
          </section>

          {/* Tabela / Lista Principal de Eventos */}
          <section className="rounded-xl border border-border bg-card overflow-hidden">
            <div className="flex flex-col gap-3 border-b border-border px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
              <div className="flex items-baseline gap-2">
                <h2 className="font-display text-sm font-semibold text-foreground">
                  Agenda de eventos
                </h2>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {lista.length}
                  {lista.length !== todos.length ? ` de ${todos.length}` : ""}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative flex-1 sm:flex-initial">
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
                    className="h-9 w-full sm:w-60 pl-8 text-xs rounded-lg bg-background"
                  />
                </div>

                <Select value={filtro} onValueChange={setFiltro}>
                  <SelectTrigger className="h-9 w-full sm:w-48 text-xs rounded-lg bg-background">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="todos">Todos os status</SelectItem>
                    {[...ORDEM_STATUS_EVENTO, "cancelado" as const].map((s) => (
                      <SelectItem key={s} value={s}>
                        {ROTULO_STATUS_EVENTO[s]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {lista.length === 0 ? (
              <div className="p-6 sm:p-8">
                <EmptyState
                  titulo={temFiltroAtivo ? "Nenhum evento encontrado" : "Nenhum evento cadastrado"}
                  descricao={
                    temFiltroAtivo
                      ? "Ajuste a busca ou o filtro de status para visualizar os eventos da agenda."
                      : "Crie o primeiro evento para montar as equipes, escalar colaboradores e liberar o ponto."
                  }
                  acao={
                    temFiltroAtivo ? (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setBusca("");
                          setFiltro("todos");
                        }}
                      >
                        Limpar filtros
                      </Button>
                    ) : (
                      <Button size="sm" onClick={() => setNovo(true)}>
                        <Plus className="size-3.5" aria-hidden="true" />
                        <span>Novo evento</span>
                      </Button>
                    )
                  }
                />
              </div>
            ) : (
              <>
                {/* Mobile: Cards táteis */}
                <div className="sm:hidden divide-y divide-border/70">
                  {lista.map((e) => {
                    const emCampo = ["pronto", "em_execucao", "encerrando"].includes(e.status);
                    return (
                      <div key={e.id} className="p-4 space-y-2.5">
                        <div className="flex items-start justify-between gap-2">
                          <Link
                            to="/eventos/$eventoId"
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
                          {emCampo && pode("operacao.supervisionar") ? (
                            <Button
                              asChild
                              size="sm"
                              variant="outline"
                              className="h-9 px-3 text-xs gap-1.5"
                            >
                              <Link to="/operacao/$eventoId" params={{ eventoId: e.id }}>
                                <Radio className="size-3.5 text-primary" aria-hidden="true" />
                                <span>Ponto</span>
                              </Link>
                            </Button>
                          ) : null}
                          <Button asChild size="sm" variant="outline" className="h-9 px-3 text-xs">
                            <Link to="/eventos/$eventoId" params={{ eventoId: e.id }}>
                              <span>Abrir</span>
                              <ChevronRight className="size-3.5 ml-0.5" aria-hidden="true" />
                            </Link>
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Desktop / Tablet: Tabela estruturada */}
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
                      {lista.map((e) => {
                        const emCampo = ["pronto", "em_execucao", "encerrando"].includes(e.status);
                        return (
                          <tr key={e.id} className="transition-colors hover:bg-muted/35">
                            <td className="px-5 py-3.5">
                              <Link
                                to="/eventos/$eventoId"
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
                                {emCampo && pode("operacao.supervisionar") ? (
                                  <Button
                                    asChild
                                    size="sm"
                                    variant="outline"
                                    className="h-8 px-2.5 text-xs gap-1.5 font-medium"
                                  >
                                    <Link to="/operacao/$eventoId" params={{ eventoId: e.id }}>
                                      <Radio className="size-3.5 text-primary" aria-hidden="true" />
                                      <span>Ponto</span>
                                    </Link>
                                  </Button>
                                ) : null}
                                <Button
                                  asChild
                                  size="sm"
                                  variant="ghost"
                                  className="h-8 px-2.5 text-xs text-muted-foreground hover:text-foreground"
                                >
                                  <Link to="/eventos/$eventoId" params={{ eventoId: e.id }}>
                                    Detalhes
                                  </Link>
                                </Button>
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
        </div>
      )}
    </AppShell>
  );
}
