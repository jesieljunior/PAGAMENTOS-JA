import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
  ArrowUpRight,
  CalendarDays,
  ChevronRight,
  MapPin,
  Plus,
  Radio,
  Search,
} from "lucide-react";
import { useMemo, useState } from "react";

import { AlertaAssinaturaMercadoPago } from "@/components/alerta-assinatura-mercadopago";
import { AppShell } from "@/components/app-shell";
import { EmptyState, ErrorState, LoadingBloco } from "@/components/states";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSessao } from "@/hooks/use-sessao";
import { supabase } from "@/integrations/supabase/client";
import { carregarCobranca } from "@/lib/cobranca.functions";
import { dataHora, moeda, ROTULO_PAPEL } from "@/lib/dominio";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_authenticated/painel")({
  head: () => ({
    meta: [
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
      { title: "Painel Operacional — Já" },
      {
        name: "description",
        content:
          "Visão operacional e financeira em tempo real da plataforma Já: eventos em campo, escalas, presenças e pagamentos.",
      },
      { property: "og:title", content: "Painel Operacional — Já" },
      {
        property: "og:description",
        content:
          "Acompanhamento da operação: eventos, escalas, aprovação de ponto, fechamentos e saldo de repasses.",
      },
    ],
  }),
  component: Painel,
});

async function carregarDadosPainel(empresaId: string) {
  const emTresDias = new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString();
  const agoraIso = new Date().toISOString();

  const [
    eventosRes,
    escalasConfirmadasRes,
    colaboradoresAtivosRes,
    pontosRes,
    fechamentosRes,
    pagamentosRes,
    saldoRes,
  ] = await Promise.all([
    supabase
      .from("eventos")
      .select("id, nome, local, data_inicio, data_fim, status, qr_code_token")
      .eq("empresa_id", empresaId)
      .not("status", "in", "(concluido,arquivado,cancelado)")
      .order("data_inicio", { ascending: true })
      .limit(20),

    supabase
      .from("escalas")
      .select("id, equipes!inner(eventos!inner(empresa_id))", {
        count: "exact",
        head: true,
      })
      .eq("status", "confirmado")
      .eq("equipes.eventos.empresa_id", empresaId),

    supabase
      .from("freelancers")
      .select("id", { count: "exact", head: true })
      .eq("empresa_id", empresaId)
      .eq("ativo", true),

    supabase
      .from("pontos")
      .select("id, escalas!inner(equipes!inner(eventos!inner(empresa_id)))", {
        count: "exact",
        head: true,
      })
      .eq("status", "pendente")
      .eq("escalas.equipes.eventos.empresa_id", empresaId),

    supabase
      .from("fechamentos")
      .select("id, escalas!inner(equipes!inner(eventos!inner(empresa_id)))", {
        count: "exact",
        head: true,
      })
      .eq("escalas.equipes.eventos.empresa_id", empresaId)
      .eq("status", "pendente_aprovacao"),

    supabase
      .from("pagamentos")
      .select(
        "valor, status, fechamentos!inner(escalas!inner(equipes!inner(eventos!inner(empresa_id))))",
      )
      .eq("fechamentos.escalas.equipes.eventos.empresa_id", empresaId),

    supabase.rpc("saldo_empresa", { _empresa_id: empresaId }),
  ]);

  let pontosForaHorario = 0;
  try {
    const { count } = await supabase
      .from("pontos")
      .select("id, escalas!inner(equipes!inner(eventos!inner(empresa_id)))", {
        count: "exact",
        head: true,
      })
      .eq("status", "pendente")
      .eq("fora_horario", true)
      .eq("escalas.equipes.eventos.empresa_id", empresaId);
    pontosForaHorario = count ?? 0;
  } catch {
    pontosForaHorario = 0;
  }

  let selfiesExpirando = 0;
  try {
    const { count } = await supabase
      .from("pontos")
      .select("id, escalas!inner(equipes!inner(eventos!inner(empresa_id)))", {
        count: "exact",
        head: true,
      })
      .not("foto_url", "is", null)
      .lte("selfie_expira_em", emTresDias)
      .gte("selfie_expira_em", agoraIso)
      .eq("escalas.equipes.eventos.empresa_id", empresaId);
    selfiesExpirando = count ?? 0;
  } catch {
    selfiesExpirando = 0;
  }

  const pagamentosLista = Array.isArray(pagamentosRes.data) ? pagamentosRes.data : [];
  const aPagar = pagamentosLista
    .filter((p) => p.status === "pendente" || p.status === "agendado")
    .reduce((s, p) => s + Number(p.valor || 0), 0);
  const pago = pagamentosLista
    .filter((p) => p.status === "executado")
    .reduce((s, p) => s + Number(p.valor || 0), 0);
  const pagamentosFalhos = pagamentosLista.filter((p) => p.status === "falhou").length;

  return {
    eventos: Array.isArray(eventosRes.data) ? eventosRes.data : [],
    escalasConfirmadas: escalasConfirmadasRes.count ?? 0,
    colaboradoresAtivos: colaboradoresAtivosRes.count ?? 0,
    pontosPendentes: pontosRes.count ?? 0,
    pontosForaHorario,
    selfiesExpirando,
    fechamentosPendentes: fechamentosRes.count ?? 0,
    aPagar,
    pago,
    pagamentosFalhos,
    saldoReal: Number(saldoRes?.data ?? 0),
  };
}

function Painel() {
  const { sessao, pode, empresaId } = useSessao();
  const [filtroEventos, setFiltroEventos] = useState<"todos" | "aovivo" | "proximos">("todos");
  const [buscaEvento, setBuscaEvento] = useState("");

  const q = useQuery({
    queryKey: ["painel", empresaId],
    enabled: Boolean(empresaId),
    queryFn: () => {
      if (!empresaId) throw new Error("Organização não identificada.");
      return carregarDadosPainel(empresaId);
    },
    refetchInterval: 30_000,
  });

  const carregarCobrancaFn = useServerFn(carregarCobranca);

  const cobranca = useQuery({
    queryKey: ["cobranca-v2", empresaId],
    enabled: Boolean(empresaId),
    queryFn: () => carregarCobrancaFn(),
    refetchInterval: 30_000,
  });

  const eventos = useMemo(() => q.data?.eventos ?? [], [q.data?.eventos]);
  const eventosAoVivo = useMemo(
    () =>
      eventos.filter(
        (e) => e.status === "em_execucao" || e.status === "pronto" || e.status === "encerrando",
      ),
    [eventos],
  );

  const eventosFiltrados = useMemo(() => {
    const base =
      filtroEventos === "aovivo"
        ? eventosAoVivo
        : filtroEventos === "proximos"
          ? eventos.filter((e) => !["em_execucao", "pronto", "encerrando"].includes(e.status))
          : eventos;

    const termo = buscaEvento.trim().toLowerCase();
    if (!termo) return base;
    return base.filter(
      (ev) =>
        ev.nome.toLowerCase().includes(termo) ||
        (ev.local ? ev.local.toLowerCase().includes(termo) : false),
    );
  }, [buscaEvento, eventos, eventosAoVivo, filtroEventos]);

  const totalPendencias =
    (q.data?.pontosPendentes ?? 0) +
    (q.data?.fechamentosPendentes ?? 0) +
    (q.data?.pontosForaHorario ?? 0) +
    (q.data?.pagamentosFalhos ?? 0);

  const saldoLiquido = (q.data?.saldoReal ?? 0) - (q.data?.aPagar ?? 0);
  const saldoDeficitario = saldoLiquido < 0 && (q.data?.aPagar ?? 0) > 0;

  const acoesTopo = (
    <div className="flex items-center gap-2">
      {cobranca.data && pode("configuracoes.gerenciar") ? (
        <Button
          asChild
          variant="ghost"
          size="sm"
          className="hidden sm:inline-flex h-9 px-3 text-xs font-medium text-muted-foreground hover:text-foreground whitespace-nowrap"
        >
          <Link to="/plano">Plano e faturas</Link>
        </Button>
      ) : null}
      {pode("eventos.gerenciar") ? (
        <Button
          asChild
          size="sm"
          className="h-9 px-3.5 text-xs font-semibold gap-1.5 rounded-lg whitespace-nowrap shrink-0"
        >
          <Link to="/eventos">
            <Plus className="size-3.5" aria-hidden="true" />
            <span>Novo evento</span>
          </Link>
        </Button>
      ) : null}
    </div>
  );

  return (
    <AppShell
      titulo="Painel"
      descricao="Acompanhamento operacional e financeiro da organização"
      acoes={acoesTopo}
    >
      <AlertaAssinaturaMercadoPago />

      {/* Contexto Factual da Organização (Unboxed, Zero Pills) */}
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3 border-b border-border/80 pb-4">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
          <span className="font-semibold text-foreground">
            {sessao?.empresa?.nome ?? "Organização"}
          </span>
          {sessao?.papeis && sessao.papeis.length > 0 ? (
            <>
              <span aria-hidden="true">·</span>
              <span>{ROTULO_PAPEL[sessao.papeis[0]!]}</span>
            </>
          ) : null}
          {cobranca.data?.uso ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">
                {cobranca.data.uso.plano_codigo === "free"
                  ? `Plano ${cobranca.data.uso.plano_nome ?? "Gratuito"} (${cobranca.data.uso.eventos_usados ?? 0}/${cobranca.data.uso.limite_eventos ?? 1} eventos)`
                  : `Plano ${cobranca.data.uso.plano_nome ?? "Pro"} (${cobranca.data.uso.participacoes_usadas ?? 0} participações)`}
              </span>
            </>
          ) : null}
        </div>

        {/* Atalhos horizontais no mobile */}
        <div className="flex sm:hidden items-center gap-2 overflow-x-auto no-scrollbar w-full pt-1">
          <Link
            to="/operacao"
            className="inline-flex min-h-[38px] items-center gap-1.5 shrink-0 rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground whitespace-nowrap"
          >
            <span>Ponto digital</span>
            {(q.data?.pontosPendentes ?? 0) > 0 ? (
              <span className="font-mono text-[11px] font-semibold text-primary tabular-nums">
                ({q.data?.pontosPendentes})
              </span>
            ) : null}
          </Link>
          <Link
            to="/fechamento"
            className="inline-flex min-h-[38px] items-center gap-1.5 shrink-0 rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground whitespace-nowrap"
          >
            Fechamentos
          </Link>
          <Link
            to="/saldo"
            className="inline-flex min-h-[38px] items-center gap-1.5 shrink-0 rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground whitespace-nowrap"
          >
            Saldo Pix
          </Link>
          <Link
            to="/freelancers"
            className="inline-flex min-h-[38px] items-center gap-1.5 shrink-0 rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground whitespace-nowrap"
          >
            Equipes
          </Link>
        </div>
      </div>

      {q.isPending ? (
        <LoadingBloco linhas={5} />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : (
        <div className="space-y-6">
          {/* 1. Faixa Unificada de Indicadores Operacionais e Financeiros */}
          <section
            aria-label="Indicadores principais"
            className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 rounded-xl border border-border bg-card overflow-hidden divide-y md:divide-y-0 divide-x divide-border/80"
          >
            <Link
              to="/eventos"
              className="group p-4 sm:p-5 transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
            >
              <p className="text-xs font-medium text-muted-foreground group-hover:text-foreground transition-colors">
                Eventos ativos
              </p>
              <p className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                {q.data.eventos.length}
              </p>
              <p className="mt-1 text-xs text-muted-foreground truncate">
                {eventosAoVivo.length > 0
                  ? `${eventosAoVivo.length} em campo agora`
                  : "Agenda ativa"}
              </p>
            </Link>

            <Link
              to="/freelancers"
              className="group p-4 sm:p-5 transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
            >
              <p className="text-xs font-medium text-muted-foreground group-hover:text-foreground transition-colors">
                Escalas ativas
              </p>
              <p className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                {q.data.escalasConfirmadas}
              </p>
              <p className="mt-1 text-xs text-muted-foreground truncate tabular-nums">
                {q.data.colaboradoresAtivos} colaboradores ativos
              </p>
            </Link>

            <Link
              to="/operacao"
              className="group p-4 sm:p-5 transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
            >
              <p className="text-xs font-medium text-muted-foreground group-hover:text-foreground transition-colors">
                Pontos a revisar
              </p>
              <p
                className={cn(
                  "mt-2 font-display text-2xl font-bold tracking-tight tabular-nums",
                  q.data.pontosPendentes > 0 ? "text-primary" : "text-foreground",
                )}
              >
                {q.data.pontosPendentes}
              </p>
              <p className="mt-1 text-xs text-muted-foreground truncate">
                {q.data.pontosForaHorario > 0
                  ? `${q.data.pontosForaHorario} fora do horário`
                  : q.data.pontosPendentes > 0
                    ? "Aguardando aprovação"
                    : "Tudo conferido"}
              </p>
            </Link>

            <Link
              to="/fechamento"
              className="group p-4 sm:p-5 transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
            >
              <p className="text-xs font-medium text-muted-foreground group-hover:text-foreground transition-colors">
                Fechamentos
              </p>
              <p
                className={cn(
                  "mt-2 font-display text-2xl font-bold tracking-tight tabular-nums",
                  q.data.fechamentosPendentes > 0 ? "text-primary" : "text-foreground",
                )}
              >
                {q.data.fechamentosPendentes}
              </p>
              <p className="mt-1 text-xs text-muted-foreground truncate">
                {q.data.fechamentosPendentes > 0 ? "Aprovação pendente" : "Sem pendências"}
              </p>
            </Link>

            <Link
              to="/saldo"
              className="group p-4 sm:p-5 transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
            >
              <p className="text-xs font-medium text-muted-foreground group-hover:text-foreground transition-colors">
                Saldo disponível
              </p>
              <p className="mt-2 font-display text-xl sm:text-2xl font-bold tracking-tight text-foreground tabular-nums truncate">
                {moeda(q.data.saldoReal)}
              </p>
              <p className="mt-1 text-xs text-muted-foreground truncate">Conta Pix da agência</p>
            </Link>

            <Link
              to="/financeiro"
              className="group p-4 sm:p-5 transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
            >
              <p className="text-xs font-medium text-muted-foreground group-hover:text-foreground transition-colors">
                A transferir
              </p>
              <p
                className={cn(
                  "mt-2 font-display text-xl sm:text-2xl font-bold tracking-tight tabular-nums truncate",
                  saldoDeficitario ? "text-destructive" : "text-foreground",
                )}
              >
                {moeda(q.data.aPagar)}
              </p>
              <p className="mt-1 text-xs text-muted-foreground truncate tabular-nums">
                {saldoDeficitario ? "Aporte necessário" : `Pago: ${moeda(q.data.pago)}`}
              </p>
            </Link>
          </section>

          {/* 2. Grid Principal 8+4: Operação de Eventos + Atenção e Tesouraria */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-start">
            {/* Coluna Esquerda (8 cols): Eventos e Operação em Campo */}
            <section className="lg:col-span-8 rounded-xl border border-border bg-card overflow-hidden">
              <div className="flex flex-col gap-3 border-b border-border px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
                <div className="flex items-baseline gap-2">
                  <h2 className="font-display text-sm font-semibold text-foreground">
                    Eventos da agência
                  </h2>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {eventosFiltrados.length}
                    {eventosFiltrados.length !== eventos.length ? ` de ${eventos.length}` : ""}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {eventos.length > 0 ? (
                    <div className="relative flex-1 sm:flex-initial">
                      <Search
                        className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <Input
                        type="search"
                        value={buscaEvento}
                        onChange={(e) => setBuscaEvento(e.target.value)}
                        placeholder="Buscar evento ou local"
                        aria-label="Buscar evento ou local"
                        className="h-8 w-full sm:w-48 pl-8 text-xs rounded-lg bg-background"
                      />
                    </div>
                  ) : null}

                  <div
                    role="tablist"
                    aria-label="Filtrar eventos por fase"
                    className="inline-flex items-center gap-0.5 rounded-lg bg-muted/70 p-0.5 text-xs"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={filtroEventos === "todos"}
                      onClick={() => setFiltroEventos("todos")}
                      className={cn(
                        "h-7 px-2.5 rounded-md transition-colors text-xs whitespace-nowrap cursor-pointer",
                        filtroEventos === "todos"
                          ? "bg-card text-foreground font-semibold shadow-2xs"
                          : "text-muted-foreground font-medium hover:text-foreground",
                      )}
                    >
                      Todos
                    </button>
                    {eventosAoVivo.length > 0 ? (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={filtroEventos === "aovivo"}
                        onClick={() => setFiltroEventos("aovivo")}
                        className={cn(
                          "h-7 px-2.5 rounded-md transition-colors text-xs whitespace-nowrap tabular-nums cursor-pointer",
                          filtroEventos === "aovivo"
                            ? "bg-card text-foreground font-semibold shadow-2xs"
                            : "text-muted-foreground font-medium hover:text-foreground",
                        )}
                      >
                        Em campo ({eventosAoVivo.length})
                      </button>
                    ) : null}
                    <button
                      type="button"
                      role="tab"
                      aria-selected={filtroEventos === "proximos"}
                      onClick={() => setFiltroEventos("proximos")}
                      className={cn(
                        "h-7 px-2.5 rounded-md transition-colors text-xs whitespace-nowrap cursor-pointer",
                        filtroEventos === "proximos"
                          ? "bg-card text-foreground font-semibold shadow-2xs"
                          : "text-muted-foreground font-medium hover:text-foreground",
                      )}
                    >
                      Próximos
                    </button>
                  </div>
                </div>
              </div>

              {eventosFiltrados.length === 0 ? (
                <div className="p-6 sm:p-8">
                  <EmptyState
                    titulo={
                      buscaEvento.trim()
                        ? "Nenhum evento encontrado para esta busca"
                        : filtroEventos === "aovivo"
                          ? "Nenhum evento em campo neste momento"
                          : "Nenhum evento ativo na programação"
                    }
                    descricao={
                      buscaEvento.trim()
                        ? "Limpe o filtro de pesquisa para visualizar todos os eventos programados."
                        : filtroEventos === "aovivo"
                          ? "Os eventos aparecem aqui quando atingem os status Pronto, Em execução ou Encerrando."
                          : "Crie um novo evento para definir locais, horários, escalar equipes e liberar o ponto digital."
                    }
                    acao={
                      buscaEvento.trim() ? (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => setBuscaEvento("")}
                          className="cursor-pointer"
                        >
                          Limpar busca
                        </Button>
                      ) : pode("eventos.gerenciar") ? (
                        <Button asChild size="sm">
                          <Link to="/eventos">Criar evento</Link>
                        </Button>
                      ) : null
                    }
                  />
                </div>
              ) : (
                <>
                  {/* Mobile: Lista limpa e tátil */}
                  <div className="sm:hidden divide-y divide-border/70">
                    {eventosFiltrados.map((ev) => {
                      const emCampo = ["em_execucao", "pronto", "encerrando"].includes(ev.status);
                      return (
                        <div key={ev.id} className="p-4 space-y-2.5">
                          <div className="flex items-start justify-between gap-2">
                            <Link
                              to="/eventos/$eventoId"
                              params={{ eventoId: ev.id }}
                              className="font-display font-semibold text-sm text-foreground hover:text-primary transition-colors line-clamp-1"
                            >
                              {ev.nome}
                            </Link>
                            <StatusBadge status={ev.status} />
                          </div>

                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                            <span className="inline-flex items-center gap-1.5 tabular-nums">
                              <CalendarDays className="size-3.5 text-muted-foreground/70" />
                              {dataHora(ev.data_inicio)}
                            </span>
                            {ev.local ? (
                              <span className="inline-flex items-center gap-1.5 truncate max-w-[200px]">
                                <MapPin className="size-3.5 text-muted-foreground/70 shrink-0" />
                                {ev.local}
                              </span>
                            ) : null}
                          </div>

                          <div className="flex items-center justify-end gap-2 pt-1">
                            {emCampo && pode("operacao.supervisionar") ? (
                              <Button asChild size="sm" className="h-9 px-3 text-xs gap-1.5">
                                <Link to="/operacao/$eventoId" params={{ eventoId: ev.id }}>
                                  <Radio className="size-3.5" aria-hidden="true" />
                                  <span>Ponto</span>
                                </Link>
                              </Button>
                            ) : null}
                            <Button
                              asChild
                              size="sm"
                              variant="outline"
                              className="h-9 px-3 text-xs"
                            >
                              <Link to="/eventos/$eventoId" params={{ eventoId: ev.id }}>
                                Abrir
                                <ChevronRight className="size-3.5 ml-0.5" aria-hidden="true" />
                              </Link>
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Desktop / Tablet: Tabela de alta legibilidade */}
                  <div className="hidden sm:block overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-border bg-muted/30 text-xs font-medium text-muted-foreground">
                        <tr>
                          <th className="px-5 py-3 font-medium">Evento</th>
                          <th className="px-3 py-3 font-medium">Início</th>
                          <th className="px-3 py-3 font-medium">Local</th>
                          <th className="px-3 py-3 font-medium">Status</th>
                          <th className="px-5 py-3 text-right font-medium">Ações</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border/70">
                        {eventosFiltrados.map((ev) => {
                          const emCampo = ["em_execucao", "pronto", "encerrando"].includes(
                            ev.status,
                          );
                          return (
                            <tr key={ev.id} className="transition-colors hover:bg-muted/35">
                              <td className="px-5 py-3.5">
                                <Link
                                  to="/eventos/$eventoId"
                                  params={{ eventoId: ev.id }}
                                  className="font-semibold text-foreground hover:text-primary transition-colors block truncate max-w-[260px]"
                                >
                                  {ev.nome}
                                </Link>
                              </td>
                              <td className="px-3 py-3.5 text-muted-foreground whitespace-nowrap font-mono text-[11px] tabular-nums">
                                {dataHora(ev.data_inicio)}
                              </td>
                              <td className="px-3 py-3.5 text-muted-foreground truncate max-w-[180px]">
                                {ev.local || "—"}
                              </td>
                              <td className="px-3 py-3.5 whitespace-nowrap">
                                <StatusBadge status={ev.status} />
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
                                      <Link to="/operacao/$eventoId" params={{ eventoId: ev.id }}>
                                        <Radio className="size-3.5 text-primary" />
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
                                    <Link to="/eventos/$eventoId" params={{ eventoId: ev.id }}>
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

              <div className="flex items-center justify-between border-t border-border px-4 py-3 sm:px-5 text-xs text-muted-foreground">
                <span>Agenda ativa da organização</span>
                <Link
                  to="/eventos"
                  className="inline-flex items-center gap-1 font-semibold text-foreground hover:text-primary transition-colors whitespace-nowrap"
                >
                  <span>Ver agenda completa</span>
                  <ChevronRight className="size-3.5" aria-hidden="true" />
                </Link>
              </div>
            </section>

            {/* Coluna Direita (4 cols): Atenção Necessária + Posição Financeira + Atalhos */}
            <aside className="lg:col-span-4 space-y-5">
              {/* Atenção necessária */}
              <div className="rounded-xl border border-border bg-card p-5">
                <div className="flex items-center justify-between border-b border-border/80 pb-3">
                  <h2 className="font-display text-sm font-semibold text-foreground">
                    Atenção necessária
                  </h2>
                  {totalPendencias > 0 ? (
                    <span className="text-xs font-semibold text-amber-700 dark:text-amber-400 tabular-nums">
                      {totalPendencias} pendente{totalPendencias > 1 ? "s" : ""}
                    </span>
                  ) : (
                    <span className="text-xs font-medium text-emerald-700 dark:text-emerald-400">
                      Em dia
                    </span>
                  )}
                </div>

                {totalPendencias === 0 ? (
                  <p className="mt-3.5 text-xs leading-relaxed text-muted-foreground">
                    Nenhuma pendência operacional ou financeira aberta no momento.
                  </p>
                ) : (
                  <ul className="mt-2 divide-y divide-border/70 text-xs">
                    {q.data.pontosPendentes > 0 ? (
                      <li className="py-3 first:pt-2">
                        <Link
                          to="/operacao"
                          className="flex items-start justify-between gap-2 group"
                        >
                          <div>
                            <p className="font-semibold text-foreground group-hover:text-primary transition-colors tabular-nums">
                              {q.data.pontosPendentes} ponto(s) aguardando aprovação
                            </p>
                            <p className="text-xs text-muted-foreground mt-0.5">
                              Supervisão de entrada e saída em campo
                            </p>
                          </div>
                          <ArrowUpRight className="size-4 text-muted-foreground group-hover:text-primary shrink-0 mt-0.5" />
                        </Link>
                      </li>
                    ) : null}

                    {q.data.pontosForaHorario > 0 ? (
                      <li className="py-3">
                        <Link
                          to="/operacao"
                          className="flex items-start justify-between gap-2 group"
                        >
                          <div>
                            <p className="font-semibold text-foreground group-hover:text-primary transition-colors tabular-nums">
                              {q.data.pontosForaHorario} registro(s) fora da tolerância
                            </p>
                            <p className="text-xs text-muted-foreground mt-0.5">
                              Marcações fora do horário previsto
                            </p>
                          </div>
                          <ArrowUpRight className="size-4 text-muted-foreground group-hover:text-primary shrink-0 mt-0.5" />
                        </Link>
                      </li>
                    ) : null}

                    {q.data.fechamentosPendentes > 0 ? (
                      <li className="py-3">
                        <Link
                          to="/fechamento"
                          className="flex items-start justify-between gap-2 group"
                        >
                          <div>
                            <p className="font-semibold text-foreground group-hover:text-primary transition-colors tabular-nums">
                              {q.data.fechamentosPendentes} fechamento(s) para conferência
                            </p>
                            <p className="text-xs text-muted-foreground mt-0.5">
                              Aprovação de jornadas e valores
                            </p>
                          </div>
                          <ArrowUpRight className="size-4 text-muted-foreground group-hover:text-primary shrink-0 mt-0.5" />
                        </Link>
                      </li>
                    ) : null}

                    {q.data.selfiesExpirando > 0 ? (
                      <li className="py-3">
                        <Link
                          to="/operacao"
                          className="flex items-start justify-between gap-2 group"
                        >
                          <div>
                            <p className="font-semibold text-foreground group-hover:text-primary transition-colors tabular-nums">
                              {q.data.selfiesExpirando} selfie(s) perto do vencimento
                            </p>
                            <p className="text-xs text-muted-foreground mt-0.5">
                              Retenção documental expira em até 3 dias
                            </p>
                          </div>
                          <ArrowUpRight className="size-4 text-muted-foreground group-hover:text-primary shrink-0 mt-0.5" />
                        </Link>
                      </li>
                    ) : null}

                    {q.data.pagamentosFalhos > 0 ? (
                      <li className="py-3 last:pb-0">
                        <Link
                          to="/financeiro"
                          className="flex items-start justify-between gap-2 group text-destructive"
                        >
                          <div>
                            <p className="font-semibold tabular-nums">
                              {q.data.pagamentosFalhos} pagamento(s) com erro Pix
                            </p>
                            <p className="text-xs text-muted-foreground mt-0.5">
                              Chave rejeitada ou saldo insuficiente
                            </p>
                          </div>
                          <ArrowUpRight className="size-4 shrink-0 mt-0.5" />
                        </Link>
                      </li>
                    ) : null}
                  </ul>
                )}
              </div>

              {/* Posição financeira */}
              <div className="rounded-xl border border-border bg-card p-5">
                <div className="flex items-center justify-between border-b border-border/80 pb-3">
                  <h2 className="font-display text-sm font-semibold text-foreground">
                    Posição financeira
                  </h2>
                  <Link
                    to="/saldo"
                    className="text-xs font-semibold text-primary hover:underline whitespace-nowrap"
                  >
                    Ver extrato
                  </Link>
                </div>

                <div className="mt-3.5 space-y-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">Saldo disponível</span>
                    <span className="font-mono font-semibold text-foreground tabular-nums">
                      {moeda(q.data.saldoReal)}
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">Repasses pendentes (Pix)</span>
                    <span className="font-mono font-semibold text-foreground tabular-nums">
                      {moeda(q.data.aPagar)}
                    </span>
                  </div>

                  <div className="border-t border-border/80 pt-2.5 flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">Balanço líquido</span>
                    <span
                      className={cn(
                        "font-mono font-bold tabular-nums",
                        saldoLiquido < 0 ? "text-destructive" : "text-foreground",
                      )}
                    >
                      {moeda(saldoLiquido)}
                    </span>
                  </div>

                  {saldoDeficitario ? (
                    <div className="pt-2 space-y-2.5">
                      <p className="text-xs text-destructive font-medium leading-relaxed tabular-nums">
                        Saldo insuficiente para quitar todos os repasses. Aporte necessário de{" "}
                        {moeda(Math.abs(saldoLiquido))}.
                      </p>
                      {pode("financeiro.gerenciar") ? (
                        <Button
                          asChild
                          size="sm"
                          variant="destructive"
                          className="w-full h-9 text-xs font-semibold rounded-lg"
                        >
                          <Link to="/saldo">Recarregar saldo via Pix</Link>
                        </Button>
                      ) : null}
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground pt-1 leading-relaxed">
                      Saldo disponível cobre os repasses pendentes na fila.
                    </p>
                  )}
                </div>
              </div>

              {/* Atalhos operacionais */}
              <div className="rounded-xl border border-border bg-card p-5">
                <h2 className="font-display text-sm font-semibold text-foreground border-b border-border/80 pb-3">
                  Atalhos rápidos
                </h2>
                <div className="mt-1 divide-y divide-border/70 text-xs">
                  {pode("cadastros.gerenciar") ? (
                    <Link
                      to="/freelancers"
                      className="flex items-center justify-between py-2.5 text-muted-foreground hover:text-foreground transition-colors group"
                    >
                      <span>Cadastrar novo colaborador</span>
                      <ChevronRight className="size-4 text-muted-foreground group-hover:text-foreground" />
                    </Link>
                  ) : null}
                  {pode("operacao.supervisionar") ? (
                    <Link
                      to="/operacao"
                      className="flex items-center justify-between py-2.5 text-muted-foreground hover:text-foreground transition-colors group"
                    >
                      <span>Supervisão geral de presença</span>
                      <ChevronRight className="size-4 text-muted-foreground group-hover:text-foreground" />
                    </Link>
                  ) : null}
                  {pode("relatorios.ver") ? (
                    <Link
                      to="/relatorios"
                      className="flex items-center justify-between py-2.5 last:pb-0 text-muted-foreground hover:text-foreground transition-colors group"
                    >
                      <span>Relatórios e exportação CSV</span>
                      <ChevronRight className="size-4 text-muted-foreground group-hover:text-foreground" />
                    </Link>
                  ) : null}
                </div>
              </div>
            </aside>
          </div>
        </div>
      )}
    </AppShell>
  );
}
