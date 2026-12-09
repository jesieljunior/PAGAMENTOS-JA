import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
  AlertCircle,
  ArrowDownLeft,
  ArrowUpRight,
  CalendarClock,
  Copy,
  ExternalLink,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
} from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { AppShell } from "@/components/app-shell";
import { EmptyState, ErrorState, LoadingBloco } from "@/components/states";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useSessao } from "@/hooks/use-sessao";
import { supabase } from "@/integrations/supabase/client";
import { dataHora, lista, moeda, um } from "@/lib/dominio";
import {
  agendarPagamentos,
  criarCobranca,
  executarPagamentoPix,
  gerarPagamento,
  reabrirPagamentoFalho,
  reconciliarPagamentoPixFn,
  sincronizarCobranca,
} from "@/lib/financeiro.functions";
import { parseValorPositivo } from "@/lib/moeda";
import {
  calcularMetricasTesouraria,
  calcularPosicaoPorCliente,
  estaNoPeriodo,
  ROTULO_PERIODO,
  type PeriodoDias,
} from "@/lib/tesouraria";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_authenticated/financeiro")({
  head: () => ({
    meta: [
      { title: "Financeiro & Pix — Já" },
      {
        name: "description",
        content:
          "Saldo real da agência, cobranças aos clientes, saldo em custódia e fila de repasses Pix para prestadores nos últimos 30, 60 e 90 dias.",
      },
      { property: "og:title", content: "Financeiro & Pix — Já" },
      {
        property: "og:description",
        content: "Saldo em conta, cobranças e repasses Pix para a equipe.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Financeiro,
});

const hojeMais = (dias: number) => {
  const d = new Date();
  d.setDate(d.getDate() + dias);
  return d.toISOString().slice(0, 10);
};

function Financeiro() {
  const queryClient = useQueryClient();
  const { empresaId } = useSessao();

  const chamarCriarCobranca = useServerFn(criarCobranca);
  const chamarSincronizar = useServerFn(sincronizarCobranca);
  const chamarPix = useServerFn(executarPagamentoPix);
  const chamarGerarPagamento = useServerFn(gerarPagamento);
  const chamarAgendarPagamentos = useServerFn(agendarPagamentos);
  const chamarReabrirPagamento = useServerFn(reabrirPagamentoFalho);
  const chamarReconciliar = useServerFn(reconciliarPagamentoPixFn);

  // Estados de Filtro de Período
  const [periodo, setPeriodo] = useState<PeriodoDias>("30");

  // Estados do Formulário de Cobrança
  const [clienteId, setClienteId] = useState("");
  const [eventoId, setEventoId] = useState("");
  const [valor, setValor] = useState("");
  const [forma, setForma] = useState<"pix" | "boleto" | "cartao">("pix");
  const [vencimento, setVencimento] = useState(hojeMais(3));
  const [descricao, setDescricao] = useState("");

  // Estados de Pagamento e Fila
  const [dataPagamento, setDataPagamento] = useState(hojeMais(1));
  const [pagamentosSelecionados, setPagamentosSelecionados] = useState<string[]>([]);
  const [filtroStatusPagamento, setFiltroStatusPagamento] = useState<string>("todos");
  const [buscaPagamento, setBuscaPagamento] = useState("");

  // Busca de Cobranças e Clientes
  const [buscaCobranca, setBuscaCobranca] = useState("");

  // 1. Saldo Real em Conta
  const saldo = useQuery({
    queryKey: ["financeiro", "saldo", empresaId],
    enabled: Boolean(empresaId),
    queryFn: async () => {
      const { data, error } = await supabase.rpc("saldo_empresa", {
        _empresa_id: empresaId!,
      });
      if (error) throw error;
      return Number(data ?? 0);
    },
  });

  // 2. Cobranças Emitidas
  const cobrancas = useQuery({
    queryKey: ["financeiro", "cobrancas", empresaId],
    enabled: Boolean(empresaId),
    queryFn: async () => {
      const { data, error } = await supabase
        .from("cobrancas")
        .select("*, clientes(nome), eventos(nome)")
        .eq("empresa_id", empresaId!)
        .order("criado_em", { ascending: false });
      if (error) throw error;
      return data ?? [];
    },
  });

  // 3. Auxiliares (Clientes e Eventos da Agência)
  const auxiliares = useQuery({
    queryKey: ["financeiro", "auxiliares", empresaId],
    enabled: Boolean(empresaId),
    queryFn: async () => {
      const [c, e] = await Promise.all([
        supabase
          .from("clientes")
          .select("id, nome, cpf_cnpj")
          .eq("empresa_id", empresaId!)
          .order("nome"),
        supabase
          .from("eventos")
          .select("id, nome, cliente_id")
          .eq("empresa_id", empresaId!)
          .order("data_inicio", { ascending: false })
          .limit(100),
      ]);
      if (c.error) throw c.error;
      if (e.error) throw e.error;
      return { clientes: c.data ?? [], eventos: e.data ?? [] };
    },
  });

  // 4. Fila de Fechamentos e Pagamentos
  const fila = useQuery({
    queryKey: ["financeiro", "fila", empresaId],
    enabled: Boolean(empresaId),
    queryFn: async () => {
      const { data, error } = await supabase
        .from("fechamentos")
        .select(
          "id, valor_calculado, status, escala:escalas(valor_combinado, tipo_valor, freelancer:freelancers(nome, chave_pix), equipe:equipes(nome, evento:eventos(id, nome, cliente_id))), pagamentos(*)",
        )
        .eq("escalas.equipes.eventos.empresa_id", empresaId!)
        .eq("status", "aprovado")
        .order("criado_em", { ascending: false });
      if (error) throw error;
      return data ?? [];
    },
  });

  const invalidar = () => {
    queryClient.invalidateQueries({ queryKey: ["financeiro"] });
    queryClient.invalidateQueries({ queryKey: ["saldo"] });
    queryClient.invalidateQueries({ queryKey: ["painel"] });
  };

  const emitir = useMutation({
    mutationFn: async () => {
      const numero = parseValorPositivo(valor);
      return chamarCriarCobranca({
        data: {
          clienteId,
          eventoId: eventoId || null,
          valor: numero,
          forma,
          vencimento,
          descricao: descricao.trim() || "Cobrança do evento",
        },
      });
    },
    onSuccess: () => {
      toast.success("Cobrança emitida com sucesso.");
      setValor("");
      setDescricao("");
      invalidar();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const sincronizar = useMutation({
    mutationFn: (id: string) => chamarSincronizar({ data: { id } }),
    onSuccess: (r) => {
      toast.success(
        r.status === "pago" ? "Pagamento confirmado, saldo liberado." : `Status: ${r.status}`,
      );
      invalidar();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const gerar = useMutation({
    mutationFn: (fechamentoId: string) => chamarGerarPagamento({ data: { fechamentoId } }),
    onSuccess: () => {
      toast.success("Pagamento criado na fila.");
      invalidar();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const agendar = useMutation({
    mutationFn: async (id: string) => {
      const data = new Date(`${dataPagamento}T09:00:00`);
      if (!dataPagamento || Number.isNaN(data.getTime()) || data <= new Date()) {
        throw new Error("Escolha uma data futura para o pagamento.");
      }
      return chamarAgendarPagamentos({
        data: { pagamentoIds: [id], dataAgendada: data.toISOString() },
      });
    },
    onSuccess: () => {
      toast.success("Pagamento agendado.");
      invalidar();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const agendarEmMassa = useMutation({
    mutationFn: async () => {
      const data = new Date(`${dataPagamento}T09:00:00`);
      if (!pagamentosSelecionados.length) throw new Error("Selecione ao menos um pagamento.");
      if (!dataPagamento || Number.isNaN(data.getTime()) || data <= new Date()) {
        throw new Error("Escolha uma data futura para os pagamentos.");
      }
      return chamarAgendarPagamentos({
        data: { pagamentoIds: pagamentosSelecionados, dataAgendada: data.toISOString() },
      });
    },
    onSuccess: () => {
      setPagamentosSelecionados([]);
      toast.success("Pagamentos agendados em lote.");
      invalidar();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const executar = useMutation({
    mutationFn: (id: string) => chamarPix({ data: { pagamentoId: id } }),
    onSuccess: (r) => {
      toast.success(
        r.taxa > 0
          ? `Pix enviado com sucesso. Taxa: ${moeda(r.taxa)}.`
          : "Pix enviado com sucesso.",
      );
      invalidar();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const tentarNovamente = useMutation({
    mutationFn: (id: string) => chamarReabrirPagamento({ data: { pagamentoId: id } }),
    onSuccess: () => {
      toast.success("Pagamento reaberto para envio.");
      invalidar();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const reconciliar = useMutation({
    mutationFn: (id: string) => chamarReconciliar({ data: { pagamentoId: id } }),
    onSuccess: (r) => {
      toast.success(r.mensagem);
      invalidar();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  // Lista plana de pagamentos com metadados
  const todosPagamentos = useMemo(() => {
    return (fila.data ?? []).flatMap((f) => {
      const escala = um(f.escala);
      const freelancer = um(escala?.freelancer);
      const equipe = um(escala?.equipe);
      const evento = um(equipe?.evento);
      return lista(f.pagamentos).map((p) => ({
        ...p,
        fechamentoId: f.id,
        valorCalculado: f.valor_calculado,
        freelancerNome: freelancer?.nome ?? "Colaborador",
        chavePix: freelancer?.chave_pix ?? "",
        equipeNome: equipe?.nome ?? "",
        eventoNome: evento?.nome ?? "",
        eventoId: evento?.id ?? null,
        clienteId: evento?.cliente_id ?? null,
      }));
    });
  }, [fila.data]);

  const qtdReconciliacaoPendente = useMemo(
    () => todosPagamentos.filter((p) => p.status === "reconciliacao_pendente").length,
    [todosPagamentos],
  );

  // Mapa de evento -> cliente
  const eventoClienteMap = useMemo(() => {
    const map = new Map<string, string>();
    (auxiliares.data?.eventos ?? []).forEach((ev) => {
      if (ev.cliente_id) map.set(ev.id, ev.cliente_id);
    });
    return map;
  }, [auxiliares.data?.eventos]);

  // Métricas Consolidadas de Tesouraria
  const metricas = useMemo(() => {
    return calcularMetricasTesouraria({
      saldoReal: saldo.data ?? 0,
      cobrancas: cobrancas.data ?? [],
      pagamentos: todosPagamentos,
      periodo,
    });
  }, [saldo.data, cobrancas.data, todosPagamentos, periodo]);

  // Balanço por Cliente
  const posicoesClientes = useMemo(() => {
    return calcularPosicaoPorCliente({
      clientes: auxiliares.data?.clientes ?? [],
      cobrancas: cobrancas.data ?? [],
      pagamentos: todosPagamentos,
      eventoClienteMap,
    });
  }, [auxiliares.data?.clientes, cobrancas.data, todosPagamentos, eventoClienteMap]);

  // Pagamentos filtrados por status, período e busca
  const pagamentosFiltrados = useMemo(() => {
    return (fila.data ?? []).filter((f) => {
      const p = um(f.pagamentos);
      const escala = um(f.escala);
      const freelancer = um(escala?.freelancer);
      const equipe = um(escala?.equipe);
      const evento = um(equipe?.evento);

      if (filtroStatusPagamento === "sem_pagamento") {
        if (p) return false;
      } else if (filtroStatusPagamento !== "todos") {
        if (!p || p.status !== filtroStatusPagamento) return false;
      }

      if (p && !estaNoPeriodo(p.executado_em || p.criado_em, periodo)) {
        return false;
      }

      if (buscaPagamento.trim()) {
        const termo = buscaPagamento.toLowerCase();
        const nome = (freelancer?.nome ?? "").toLowerCase();
        const pix = (freelancer?.chave_pix ?? "").toLowerCase();
        const ev = (evento?.nome ?? "").toLowerCase();
        if (!nome.includes(termo) && !pix.includes(termo) && !ev.includes(termo)) {
          return false;
        }
      }

      return true;
    });
  }, [fila.data, filtroStatusPagamento, periodo, buscaPagamento]);

  // Cobranças filtradas por busca
  const cobrancasFiltradas = useMemo(() => {
    const list = cobrancas.data ?? [];
    if (!buscaCobranca.trim()) return list;
    const termo = buscaCobranca.toLowerCase();
    return list.filter((c) => {
      const cliente = um(c.clientes)?.nome?.toLowerCase() ?? "";
      const evento = um(c.eventos)?.nome?.toLowerCase() ?? "";
      const desc = (c.descricao ?? "").toLowerCase();
      return cliente.includes(termo) || evento.includes(termo) || desc.includes(termo);
    });
  }, [cobrancas.data, buscaCobranca]);

  const entradasPixPeriodo = useMemo(
    () =>
      (cobrancas.data ?? []).filter(
        (c) => c.status === "pago" && estaNoPeriodo(c.pago_em || c.criado_em, periodo),
      ),
    [cobrancas.data, periodo],
  );

  const saidasPixPeriodo = useMemo(
    () =>
      todosPagamentos.filter(
        (p) => p.status === "executado" && estaNoPeriodo(p.executado_em || p.criado_em, periodo),
      ),
    [todosPagamentos, periodo],
  );

  return (
    <AppShell
      titulo="Financeiro e Pix"
      descricao="Saldo em conta, cobranças de clientes e fila de repasses Pix"
      acoes={
        <div
          role="tablist"
          aria-label="Período de apuração financeira"
          className="inline-flex items-center gap-0.5 rounded-lg bg-muted/70 p-0.5 text-xs"
        >
          {(["30", "60", "90", "todos"] as PeriodoDias[]).map((p) => (
            <button
              key={p}
              type="button"
              role="tab"
              aria-selected={periodo === p}
              onClick={() => setPeriodo(p)}
              className={cn(
                "h-8 px-2.5 rounded-md transition-colors text-xs whitespace-nowrap cursor-pointer",
                periodo === p
                  ? "bg-card text-foreground font-semibold shadow-2xs"
                  : "text-muted-foreground font-medium hover:text-foreground",
              )}
            >
              {p === "todos" ? "Total" : `${p}d`}
            </button>
          ))}
        </div>
      }
    >
      <div className="space-y-6">
        {/* Faixa Unificada de Tesouraria */}
        <section
          aria-label="Indicadores de tesouraria"
          className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 rounded-xl border border-border bg-card overflow-hidden divide-y sm:divide-y-0 sm:divide-x divide-border/80"
        >
          <div className="p-4 sm:p-5">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground">Saldo real em conta</p>
              <Link
                to="/saldo"
                className="text-xs font-semibold text-primary hover:underline whitespace-nowrap"
              >
                Recarregar
              </Link>
            </div>
            <p className="mt-2 font-display text-xl sm:text-2xl font-bold tracking-tight text-foreground tabular-nums truncate">
              {moeda(metricas.saldoReal)}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">Disponível para Pix imediato</p>
          </div>

          <div className="p-4 sm:p-5">
            <p className="text-xs font-medium text-muted-foreground">Aportado por clientes</p>
            <p className="mt-2 font-display text-xl sm:text-2xl font-bold tracking-tight text-foreground tabular-nums truncate">
              {moeda(metricas.saldoClientesColocadoTotal)}
            </p>
            <p className="mt-1 text-xs text-muted-foreground tabular-nums truncate">
              {moeda(metricas.saldoClientesColocadoPeriodo)} em{" "}
              {ROTULO_PERIODO[periodo].toLowerCase()}
            </p>
          </div>

          <div className="p-4 sm:p-5">
            <p className="text-xs font-medium text-muted-foreground">Pendente de entrar</p>
            <p
              className={cn(
                "mt-2 font-display text-xl sm:text-2xl font-bold tracking-tight tabular-nums truncate",
                metricas.saldoPendenteEntrar > 0
                  ? "text-amber-700 dark:text-amber-400"
                  : "text-foreground",
              )}
            >
              {moeda(metricas.saldoPendenteEntrar)}
            </p>
            <p className="mt-1 text-xs text-muted-foreground tabular-nums">
              {metricas.qtdCobrancasPendentes} cobrança(s) em aberto
            </p>
          </div>

          <div className="p-4 sm:p-5">
            <p className="text-xs font-medium text-muted-foreground">
              Repassado ({ROTULO_PERIODO[periodo]})
            </p>
            <p className="mt-2 font-display text-xl sm:text-2xl font-bold tracking-tight text-foreground tabular-nums truncate">
              {moeda(metricas.saldoRepassadoPeriodo)}
            </p>
            <p className="mt-1 font-mono text-[11px] text-muted-foreground tabular-nums truncate">
              30d {moeda(metricas.saldoRepassado30Dias)} · 60d{" "}
              {moeda(metricas.saldoRepassado60Dias)}
            </p>
          </div>
        </section>

        {/* Abas Financeiras */}
        <Tabs defaultValue="pagamentos" className="space-y-4">
          <div className="overflow-x-auto no-scrollbar">
            <TabsList className="inline-flex w-auto">
              <TabsTrigger value="pagamentos" className="whitespace-nowrap">
                Fila de Pix
              </TabsTrigger>
              <TabsTrigger value="entradas" className="whitespace-nowrap">
                Cobranças de clientes
              </TabsTrigger>
              <TabsTrigger value="clientes" className="whitespace-nowrap">
                Posição por cliente
              </TabsTrigger>
              <TabsTrigger value="extrato-pix" className="whitespace-nowrap">
                Extrato Pix
              </TabsTrigger>
            </TabsList>
          </div>

          {/* ABA 1: Fila de Pagamentos Pix (Saídas) */}
          <TabsContent value="pagamentos" className="mt-0">
            <section className="rounded-xl border border-border bg-card overflow-hidden">
              <div className="flex flex-col gap-3 border-b border-border px-4 py-4 lg:flex-row lg:items-center lg:justify-between sm:px-5">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative flex-1 sm:flex-initial">
                    <Search
                      className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <Input
                      type="search"
                      placeholder="Buscar colaborador, Pix ou evento"
                      aria-label="Buscar colaborador, Pix ou evento"
                      value={buscaPagamento}
                      onChange={(e) => setBuscaPagamento(e.target.value)}
                      className="h-9 w-full sm:w-64 pl-8 text-xs rounded-lg bg-background"
                    />
                  </div>

                  <Select value={filtroStatusPagamento} onValueChange={setFiltroStatusPagamento}>
                    <SelectTrigger className="h-9 w-full sm:w-44 text-xs rounded-lg bg-background">
                      <SelectValue placeholder="Status" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="todos">Todos os status</SelectItem>
                      <SelectItem value="pendente">Pendente</SelectItem>
                      <SelectItem value="agendado">Agendado</SelectItem>
                      <SelectItem value="processando">Processando</SelectItem>
                      <SelectItem value="aguardando_aprovacao">Aguardando aprovação</SelectItem>
                      <SelectItem value="reconciliacao_pendente">Reconciliação pendente</SelectItem>
                      <SelectItem value="executado">Pago / Executado</SelectItem>
                      <SelectItem value="falhou">Falhou</SelectItem>
                      <SelectItem value="estornado">Estornado</SelectItem>
                      <SelectItem value="sem_pagamento">A gerar pagamento</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    type="date"
                    min={hojeMais(1)}
                    value={dataPagamento}
                    onChange={(e) => setDataPagamento(e.target.value)}
                    aria-label="Data para agendamento"
                    className="h-9 w-36 text-xs font-mono rounded-lg bg-background"
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={agendarEmMassa.isPending || pagamentosSelecionados.length === 0}
                    onClick={() => agendarEmMassa.mutate()}
                    className="h-9 px-3 text-xs whitespace-nowrap"
                  >
                    <CalendarClock className="size-3.5" aria-hidden="true" />
                    <span>Agendar lote ({pagamentosSelecionados.length})</span>
                  </Button>
                </div>
              </div>

              {qtdReconciliacaoPendente > 0 ? (
                <div
                  role="status"
                  className="flex flex-col gap-2 border-b border-amber-500/25 bg-amber-500/5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5"
                >
                  <div className="flex items-start gap-2 text-xs text-amber-800 dark:text-amber-300">
                    <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                    <p>
                      <span className="font-semibold tabular-nums">
                        {qtdReconciliacaoPendente} pagamento(s)
                      </span>{" "}
                      aguardam reconciliação com o Asaas após resposta indeterminada. Use{" "}
                      <span className="font-semibold">Verificar no Asaas</span> antes de qualquer
                      novo envio para evitar pagamento duplicado.
                    </p>
                  </div>
                  {filtroStatusPagamento !== "reconciliacao_pendente" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setFiltroStatusPagamento("reconciliacao_pendente")}
                      className="h-7 shrink-0 px-2.5 text-xs whitespace-nowrap"
                    >
                      Filtrar pendentes
                    </Button>
                  ) : null}
                </div>
              ) : null}

              {fila.isPending ? (
                <div className="p-5">
                  <LoadingBloco />
                </div>
              ) : fila.isError ? (
                <div className="p-5">
                  <ErrorState error={fila.error} onRetry={() => fila.refetch()} />
                </div>
              ) : pagamentosFiltrados.length === 0 ? (
                <div className="p-6 sm:p-8">
                  <EmptyState
                    titulo="Nenhum pagamento encontrado"
                    descricao="Aprove fechamentos de eventos ou ajuste os filtros de status e período para visualizar a fila de repasses."
                  />
                </div>
              ) : (
                <ul className="divide-y divide-border/70">
                  {pagamentosFiltrados.map((f) => {
                    const p = um(f.pagamentos);
                    const escala = um(f.escala);
                    const freelancer = um(escala?.freelancer);
                    const equipe = um(escala?.equipe);
                    const evento = um(equipe?.evento);
                    return (
                      <li
                        key={f.id}
                        className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3.5 sm:px-5 transition-colors hover:bg-muted/30"
                      >
                        <div className="flex items-start gap-3 min-w-0">
                          {p?.status === "pendente" ? (
                            <Checkbox
                              className="mt-1"
                              checked={pagamentosSelecionados.includes(p.id)}
                              onCheckedChange={(checked) =>
                                setPagamentosSelecionados((atual) =>
                                  checked ? [...atual, p.id] : atual.filter((id) => id !== p.id),
                                )
                              }
                              aria-label={`Selecionar pagamento de ${freelancer?.nome ?? "colaborador"}`}
                            />
                          ) : null}
                          <div className="min-w-0 space-y-0.5">
                            <p className="truncate text-sm font-semibold text-foreground">
                              {freelancer?.nome}
                            </p>
                            <p className="truncate text-xs text-muted-foreground">
                              {evento?.nome ?? "Evento"} · {equipe?.nome ?? "Equipe"} · Pix:{" "}
                              <span className="font-mono text-foreground">
                                {freelancer?.chave_pix ?? "Não cadastrada"}
                              </span>
                            </p>
                            {p?.txid_parceiro ? (
                              <p className="truncate font-mono text-[11px] text-muted-foreground tabular-nums">
                                TXID {p.txid_parceiro}
                                {p.executado_em
                                  ? ` · Liquidado em ${dataHora(p.executado_em)}`
                                  : ""}
                              </p>
                            ) : null}
                            {p?.erro ? (
                              <p
                                className={cn(
                                  "flex items-center gap-1.5 text-xs font-medium",
                                  p.status === "reconciliacao_pendente"
                                    ? "text-amber-700 dark:text-amber-400"
                                    : "text-destructive",
                                )}
                              >
                                <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
                                <span>
                                  {p.status === "reconciliacao_pendente"
                                    ? `Reconciliação: ${p.erro}`
                                    : `Falha: ${p.erro}`}
                                </span>
                              </p>
                            ) : null}
                            {p?.data_agendada ? (
                              <p className="text-xs text-muted-foreground tabular-nums">
                                Agendado para{" "}
                                <span className="font-mono font-medium text-foreground">
                                  {dataHora(p.data_agendada)}
                                </span>
                              </p>
                            ) : null}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center justify-end gap-2 shrink-0">
                          <span className="font-mono text-sm font-bold tabular-nums text-foreground mr-1">
                            {moeda(f.valor_calculado)}
                          </span>
                          {p ? (
                            <>
                              <StatusBadge status={p.status} />
                              {p.status === "pendente" ? (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => agendar.mutate(p.id)}
                                  className="h-8 px-2.5 text-xs whitespace-nowrap"
                                >
                                  <CalendarClock className="size-3.5" aria-hidden="true" />
                                  <span>Agendar</span>
                                </Button>
                              ) : null}
                              {p.status === "pendente" || p.status === "agendado" ? (
                                <Button
                                  size="sm"
                                  disabled={executar.isPending}
                                  onClick={() => executar.mutate(p.id)}
                                  className="h-8 px-3 text-xs whitespace-nowrap"
                                >
                                  <Play className="size-3.5" aria-hidden="true" />
                                  <span>Enviar Pix</span>
                                </Button>
                              ) : null}
                              {p.status === "reconciliacao_pendente" ||
                              p.status === "processando" ||
                              p.status === "aguardando_aprovacao" ? (
                                <Button
                                  size="sm"
                                  variant={
                                    p.status === "reconciliacao_pendente" ? "default" : "outline"
                                  }
                                  disabled={reconciliar.isPending}
                                  onClick={() => reconciliar.mutate(p.id)}
                                  className="h-8 px-2.5 text-xs whitespace-nowrap"
                                >
                                  <RefreshCw className="size-3.5" aria-hidden="true" />
                                  <span>Verificar no Asaas</span>
                                </Button>
                              ) : null}
                              {p.status === "falhou" ? (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => tentarNovamente.mutate(p.id)}
                                  className="h-8 px-2.5 text-xs whitespace-nowrap"
                                >
                                  <RotateCcw className="size-3.5" aria-hidden="true" />
                                  <span>Tentar de novo</span>
                                </Button>
                              ) : null}
                            </>
                          ) : (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={gerar.isPending}
                              onClick={() => gerar.mutate(f.id)}
                              className="h-8 px-3 text-xs whitespace-nowrap"
                            >
                              Gerar pagamento
                            </Button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </TabsContent>

          {/* ABA 2: Cobranças de Clientes */}
          <TabsContent value="entradas" className="mt-0 space-y-5">
            <section className="rounded-xl border border-border bg-card p-5">
              <div className="mb-4 border-b border-border/80 pb-3.5">
                <h2 className="font-display text-sm font-semibold text-foreground">
                  Emitir cobrança para cliente
                </h2>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Gere uma cobrança via Pix, boleto ou cartão. Ao ser compensada, o valor entra no
                  saldo real da organização.
                </p>
              </div>

              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <div className="space-y-1.5">
                  <Label className="text-xs font-medium text-foreground">Cliente contratante</Label>
                  <Select value={clienteId} onValueChange={setClienteId}>
                    <SelectTrigger className="h-9 text-xs">
                      <SelectValue placeholder="Selecione o cliente" />
                    </SelectTrigger>
                    <SelectContent>
                      {(auxiliares.data?.clientes ?? []).map((c) => (
                        <SelectItem key={c.id} value={c.id}>
                          {c.nome} {c.cpf_cnpj ? `(${c.cpf_cnpj})` : "(sem documento)"}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1.5">
                  <Label className="text-xs font-medium text-foreground">
                    Evento vinculado (opcional)
                  </Label>
                  <Select value={eventoId} onValueChange={setEventoId}>
                    <SelectTrigger className="h-9 text-xs">
                      <SelectValue placeholder="Sem vínculo específico" />
                    </SelectTrigger>
                    <SelectContent>
                      {(auxiliares.data?.eventos ?? []).map((e) => (
                        <SelectItem key={e.id} value={e.id}>
                          {e.nome}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="valor" className="text-xs font-medium text-foreground">
                    Valor da cobrança (R$)
                  </Label>
                  <Input
                    id="valor"
                    inputMode="decimal"
                    value={valor}
                    onChange={(e) => setValor(e.target.value)}
                    placeholder="0,00"
                    className="h-9 font-mono tabular-nums text-xs"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label className="text-xs font-medium text-foreground">Forma de pagamento</Label>
                  <Select value={forma} onValueChange={(v) => setForma(v as typeof forma)}>
                    <SelectTrigger className="h-9 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="pix">Pix (instantâneo)</SelectItem>
                      <SelectItem value="boleto">Boleto bancário</SelectItem>
                      <SelectItem value="cartao">Cartão de crédito</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="venc" className="text-xs font-medium text-foreground">
                    Vencimento
                  </Label>
                  <Input
                    id="venc"
                    type="date"
                    value={vencimento}
                    onChange={(e) => setVencimento(e.target.value)}
                    className="h-9 font-mono text-xs"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="desc" className="text-xs font-medium text-foreground">
                    Descrição
                  </Label>
                  <Input
                    id="desc"
                    value={descricao}
                    onChange={(e) => setDescricao(e.target.value)}
                    placeholder="Ex.: Aporte para equipe do Festival"
                    className="h-9 text-xs"
                  />
                </div>

                <div className="flex items-end sm:col-span-2 lg:col-span-3 pt-1">
                  <Button
                    className="h-9 px-4 text-xs font-semibold w-full sm:w-auto"
                    disabled={emitir.isPending}
                    onClick={() => emitir.mutate()}
                  >
                    <Plus className="size-3.5" aria-hidden="true" />
                    <span>{emitir.isPending ? "Emitindo..." : "Emitir cobrança"}</span>
                  </Button>
                </div>
              </div>
            </section>

            <section className="rounded-xl border border-border bg-card overflow-hidden">
              <div className="flex flex-col gap-3 border-b border-border px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
                <div className="flex items-baseline gap-2">
                  <h2 className="font-display text-sm font-semibold text-foreground">
                    Histórico de cobranças
                  </h2>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {cobrancasFiltradas.length}
                  </span>
                </div>
                <div className="relative w-full sm:w-64">
                  <Search
                    className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <Input
                    type="search"
                    placeholder="Filtrar cobranças..."
                    aria-label="Filtrar cobranças"
                    value={buscaCobranca}
                    onChange={(e) => setBuscaCobranca(e.target.value)}
                    className="h-9 w-full pl-8 text-xs rounded-lg bg-background"
                  />
                </div>
              </div>

              {cobrancas.isPending ? (
                <div className="p-5">
                  <LoadingBloco />
                </div>
              ) : cobrancas.isError ? (
                <div className="p-5">
                  <ErrorState error={cobrancas.error} onRetry={() => cobrancas.refetch()} />
                </div>
              ) : cobrancasFiltradas.length === 0 ? (
                <div className="p-6 sm:p-8">
                  <EmptyState
                    titulo="Nenhuma cobrança encontrada"
                    descricao="Emita uma cobrança vinculada a um cliente e evento para compor o saldo."
                  />
                </div>
              ) : (
                <ul className="divide-y divide-border/70">
                  {cobrancasFiltradas.map((c) => {
                    const cliente = um(c.clientes);
                    const evento = um(c.eventos);
                    return (
                      <li
                        key={c.id}
                        className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3.5 sm:px-5 transition-colors hover:bg-muted/30"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <p className="truncate font-semibold text-sm text-foreground">
                            {c.descricao}
                          </p>
                          <p className="truncate text-xs text-muted-foreground">
                            {cliente?.nome ?? "Cliente"}
                            {evento ? ` · ${evento.nome}` : ""} · Vencimento:{" "}
                            <span className="font-mono">{c.vencimento ?? "—"}</span>
                          </p>
                          {c.erro ? <p className="text-xs text-destructive">{c.erro}</p> : null}
                        </div>
                        <div className="flex flex-wrap items-center justify-end gap-2 shrink-0">
                          <span className="font-mono text-sm font-bold tabular-nums text-foreground mr-1">
                            {moeda(c.valor)}
                          </span>
                          <StatusBadge status={c.status} />
                          {c.pix_copia_cola ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                void navigator.clipboard.writeText(c.pix_copia_cola!);
                                toast.success("Pix copia e cola copiado.");
                              }}
                              className="h-8 px-2.5 text-xs whitespace-nowrap"
                            >
                              <Copy className="size-3.5" aria-hidden="true" />
                              <span>Copiar Pix</span>
                            </Button>
                          ) : null}
                          {c.link_pagamento ? (
                            <a
                              className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline whitespace-nowrap"
                              href={c.link_pagamento}
                              target="_blank"
                              rel="noreferrer"
                            >
                              <span>Fatura</span>
                              <ExternalLink className="size-3" aria-hidden="true" />
                            </a>
                          ) : null}
                          {c.status !== "pago" && c.parceiro_cobranca_id ? (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={sincronizar.isPending}
                              onClick={() => sincronizar.mutate(c.id)}
                              className="h-8 px-2.5 text-xs whitespace-nowrap"
                            >
                              <RefreshCw className="size-3.5" aria-hidden="true" />
                              <span>Conferir</span>
                            </Button>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </TabsContent>

          {/* ABA 3: Posição por Cliente */}
          <TabsContent value="clientes" className="mt-0">
            <section className="rounded-xl border border-border bg-card overflow-hidden">
              <div className="border-b border-border px-4 py-4 sm:px-5">
                <h2 className="font-display text-sm font-semibold text-foreground">
                  Balanço e custódia por contratante
                </h2>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Comparativo entre valores aportados por cada cliente e repasses realizados aos
                  colaboradores.
                </p>
              </div>

              {posicoesClientes.length === 0 ? (
                <div className="p-6 sm:p-8">
                  <EmptyState
                    titulo="Nenhum cliente cadastrado"
                    descricao="Cadastre clientes e emita cobranças para acompanhar o saldo em custódia."
                  />
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-border bg-muted/30 text-muted-foreground">
                      <tr>
                        <th className="px-5 py-3 font-medium">Cliente</th>
                        <th className="px-3 py-3 font-medium text-right">Aportado (pago)</th>
                        <th className="px-3 py-3 font-medium text-right">Pendente</th>
                        <th className="px-3 py-3 font-medium text-right">Repassado</th>
                        <th className="px-5 py-3 font-medium text-right">Saldo em custódia</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/70">
                      {posicoesClientes.map((c) => {
                        const emDia = c.saldoCustodia >= 0;
                        return (
                          <tr key={c.clienteId} className="hover:bg-muted/35 transition-colors">
                            <td className="px-5 py-3.5">
                              <p className="font-semibold text-foreground">{c.nome}</p>
                              <p className="text-[11px] text-muted-foreground tabular-nums">
                                {c.cpfCnpj ?? "Sem documento"} · {c.totalEventos} evento(s)
                              </p>
                            </td>
                            <td className="px-3 py-3.5 text-right font-mono font-medium tabular-nums text-foreground whitespace-nowrap">
                              {moeda(c.totalColocado)}
                            </td>
                            <td className="px-3 py-3.5 text-right font-mono font-medium tabular-nums text-amber-700 dark:text-amber-400 whitespace-nowrap">
                              {moeda(c.totalPendente)}
                            </td>
                            <td className="px-3 py-3.5 text-right font-mono font-medium tabular-nums text-foreground whitespace-nowrap">
                              {moeda(c.totalRepassado)}
                            </td>
                            <td className="px-5 py-3.5 text-right whitespace-nowrap">
                              <span
                                className={cn(
                                  "font-mono font-semibold tabular-nums",
                                  emDia
                                    ? "text-emerald-700 dark:text-emerald-400"
                                    : "text-destructive",
                                )}
                              >
                                {moeda(c.saldoCustodia)}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </TabsContent>

          {/* ABA 4: Extrato Pix Geral */}
          <TabsContent value="extrato-pix" className="mt-0 space-y-4">
            <div className="grid gap-4 lg:grid-cols-2">
              {/* Entradas Pix */}
              <section className="rounded-xl border border-border bg-card overflow-hidden">
                <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3.5 sm:px-5">
                  <span className="text-xs font-semibold inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400">
                    <ArrowDownLeft className="size-4" aria-hidden="true" />
                    <span>Entradas Pix ({ROTULO_PERIODO[periodo]})</span>
                  </span>
                  <span className="font-mono text-xs font-bold tabular-nums text-foreground">
                    {moeda(entradasPixPeriodo.reduce((acc, c) => acc + Number(c.valor || 0), 0))}
                  </span>
                </div>

                {entradasPixPeriodo.length === 0 ? (
                  <p className="px-5 py-8 text-center text-xs text-muted-foreground">
                    Nenhuma entrada confirmada neste período.
                  </p>
                ) : (
                  <ul className="divide-y divide-border/70 text-xs">
                    {entradasPixPeriodo.slice(0, 10).map((c) => (
                      <li
                        key={c.id}
                        className="flex items-center justify-between gap-3 px-4 py-3 sm:px-5"
                      >
                        <div className="min-w-0">
                          <p className="font-medium text-foreground truncate">
                            {c.descricao || "Aporte confirmado"}
                          </p>
                          <p className="font-mono text-[11px] text-muted-foreground tabular-nums">
                            {dataHora(c.pago_em || c.criado_em)}
                          </p>
                        </div>
                        <span className="font-mono font-semibold tabular-nums text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
                          + {moeda(c.valor)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {/* Saídas Pix */}
              <section className="rounded-xl border border-border bg-card overflow-hidden">
                <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3.5 sm:px-5">
                  <span className="text-xs font-semibold inline-flex items-center gap-1.5 text-primary">
                    <ArrowUpRight className="size-4" aria-hidden="true" />
                    <span>Repasses à equipe ({ROTULO_PERIODO[periodo]})</span>
                  </span>
                  <span className="font-mono text-xs font-bold tabular-nums text-foreground">
                    {moeda(metricas.saldoRepassadoPeriodo)}
                  </span>
                </div>

                {saidasPixPeriodo.length === 0 ? (
                  <p className="px-5 py-8 text-center text-xs text-muted-foreground">
                    Nenhum repasse executado neste período.
                  </p>
                ) : (
                  <ul className="divide-y divide-border/70 text-xs">
                    {saidasPixPeriodo.slice(0, 10).map((p) => (
                      <li
                        key={p.id}
                        className="flex items-center justify-between gap-3 px-4 py-3 sm:px-5"
                      >
                        <div className="min-w-0">
                          <p className="font-medium text-foreground truncate">{p.freelancerNome}</p>
                          <p className="truncate text-[11px] text-muted-foreground">
                            <span className="font-mono tabular-nums">
                              {dataHora(p.executado_em || p.criado_em)}
                            </span>{" "}
                            · Pix: <span className="font-mono">{p.chavePix || "—"}</span>
                          </p>
                        </div>
                        <span className="font-mono font-semibold tabular-nums text-foreground whitespace-nowrap">
                          - {moeda(p.valor)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          </TabsContent>
        </Tabs>
      </div>
    </AppShell>
  );
}
