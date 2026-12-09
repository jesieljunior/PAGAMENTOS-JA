import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
  ArrowDownLeft,
  ArrowUpRight,
  Copy,
  ExternalLink,
  Plus,
  RefreshCw,
  Search,
} from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { AppShell } from "@/components/app-shell";
import { EmptyState, ErrorState, LoadingBloco } from "@/components/states";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useSessao } from "@/hooks/use-sessao";
import { supabase } from "@/integrations/supabase/client";
import { dataHora, moeda, um } from "@/lib/dominio";
import { sincronizarCobranca } from "@/lib/financeiro.functions";
import { parseValorPositivo } from "@/lib/moeda";
import { iniciarRecarga } from "@/lib/saldo.functions";
import {
  calcularMetricasTesouraria,
  calcularPosicaoPorCliente,
  estaNoPeriodo,
  ROTULO_PERIODO,
  type PeriodoDias,
} from "@/lib/tesouraria";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_authenticated/saldo")({
  head: () => ({
    meta: [
      { title: "Tesouraria & Saldo — Já" },
      {
        name: "description",
        content:
          "Saldo real da agência, aportes dos clientes, valores pendentes e repasses Pix nos últimos 30, 60 e 90 dias.",
      },
      { property: "og:title", content: "Tesouraria & Saldo — Já" },
      {
        property: "og:description",
        content: "Gestão completa de saldo, aportes de clientes e repasses Pix.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Saldo,
});

const ATALHOS = [500, 1000, 2500, 5000];
type Forma = "pix" | "cartao" | "boleto";

function Saldo() {
  const { empresaId } = useSessao();
  const queryClient = useQueryClient();
  const chamarRecarga = useServerFn(iniciarRecarga);
  const chamarSincronizar = useServerFn(sincronizarCobranca);

  const [periodo, setPeriodo] = useState<PeriodoDias>("30");
  const [buscaCliente, setBuscaCliente] = useState("");
  const [valorRecarga, setValorRecarga] = useState("");
  const [formaRecarga, setFormaRecarga] = useState<Forma>("pix");
  const [resultadoRecarga, setResultadoRecarga] = useState<{
    link: string | null;
    pixCopiaCola: string | null;
    pixImagem: string | null;
  } | null>(null);

  // 1. Saldo real disponível em conta
  const saldoQuery = useQuery({
    queryKey: ["saldo", "total", empresaId],
    enabled: Boolean(empresaId),
    queryFn: async () => {
      if (!empresaId) throw new Error("Agência não identificada.");
      const { data, error } = await supabase.rpc("saldo_empresa", {
        _empresa_id: empresaId,
      });
      if (error) throw error;
      return Number(data ?? 0);
    },
  });

  // 2. Todas as cobranças (aportes da agência e cobranças de clientes)
  const cobrancasQuery = useQuery({
    queryKey: ["saldo", "cobrancas", empresaId],
    enabled: Boolean(empresaId),
    queryFn: async () => {
      const { data, error } = await supabase
        .from("cobrancas")
        .select(
          "id, tipo, status, valor, criado_em, pago_em, vencimento, descricao, forma, cliente_id, evento_id, pix_copia_cola, link_pagamento, parceiro_cobranca_id, erro",
        )
        .eq("empresa_id", empresaId!)
        .order("criado_em", { ascending: false });
      if (error) throw error;
      return data ?? [];
    },
  });

  // 3. Clientes da agência
  const clientesQuery = useQuery({
    queryKey: ["saldo", "clientes", empresaId],
    enabled: Boolean(empresaId),
    queryFn: async () => {
      const { data, error } = await supabase
        .from("clientes")
        .select("id, nome, cpf_cnpj, email, telefone")
        .eq("empresa_id", empresaId!)
        .order("nome");
      if (error) throw error;
      return data ?? [];
    },
  });

  // 4. Eventos
  const eventosQuery = useQuery({
    queryKey: ["saldo", "eventos", empresaId],
    enabled: Boolean(empresaId),
    queryFn: async () => {
      const { data, error } = await supabase
        .from("eventos")
        .select("id, nome, cliente_id")
        .eq("empresa_id", empresaId!);
      if (error) throw error;
      return data ?? [];
    },
  });

  // 5. Pagamentos com cadeia de evento/cliente
  const pagamentosQuery = useQuery({
    queryKey: ["saldo", "pagamentos", empresaId],
    enabled: Boolean(empresaId),
    queryFn: async () => {
      const { data, error } = await supabase
        .from("pagamentos")
        .select(
          "id, valor, status, data_agendada, executado_em, criado_em, txid_parceiro, fechamento:fechamentos(escala:escalas(equipe:equipes(evento:eventos(id, cliente_id))))",
        )
        .order("criado_em", { ascending: false });
      if (error) throw error;

      return (data ?? []).map((p) => {
        const fechamento = um(p.fechamento);
        const escala = um(fechamento?.escala);
        const equipe = um(escala?.equipe);
        const evento = um(equipe?.evento);
        return {
          id: p.id,
          valor: p.valor,
          status: p.status,
          data_agendada: p.data_agendada,
          executado_em: p.executado_em,
          criado_em: p.criado_em,
          txid_parceiro: p.txid_parceiro,
          evento_id: evento?.id ?? null,
          cliente_id: evento?.cliente_id ?? null,
        };
      });
    },
  });

  // 6. Extrato de movimentos de saldo
  const movimentosQuery = useQuery({
    queryKey: ["saldo", "movimentos", empresaId],
    enabled: Boolean(empresaId),
    queryFn: async () => {
      const { data, error } = await supabase
        .from("movimentos_saldo")
        .select("id, tipo, valor, descricao, criado_em, cobranca_id, pagamento_id")
        .eq("empresa_id", empresaId!)
        .order("criado_em", { ascending: false })
        .limit(60);
      if (error) throw error;
      return data ?? [];
    },
  });

  const invalidar = () => {
    queryClient.invalidateQueries({ queryKey: ["saldo"] });
    queryClient.invalidateQueries({ queryKey: ["financeiro"] });
    queryClient.invalidateQueries({ queryKey: ["painel"] });
  };

  const recarregar = useMutation({
    mutationFn: async () => {
      const numero = parseValorPositivo(valorRecarga);
      if (numero < 5) throw new Error("Informe um valor de pelo menos R$ 5,00.");
      return chamarRecarga({ data: { valor: numero, forma: formaRecarga } });
    },
    onSuccess: (r) => {
      setResultadoRecarga({
        link: r.link,
        pixCopiaCola: r.pixCopiaCola,
        pixImagem: r.pixImagem,
      });
      setValorRecarga("");
      toast.success("Recarga criada. Conclua o pagamento para liberar o saldo.");
      invalidar();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const conferir = useMutation({
    mutationFn: (id: string) => chamarSincronizar({ data: { id } }),
    onSuccess: (r) => {
      toast.success(
        r.status === "pago" ? "Pagamento confirmado, saldo liberado." : `Status: ${r.status}`,
      );
      invalidar();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const copiar = async (texto: string) => {
    await navigator.clipboard.writeText(texto);
    toast.success("Pix copia e cola copiado.");
  };

  const eventoClienteMap = useMemo(() => {
    const map = new Map<string, string>();
    (eventosQuery.data ?? []).forEach((ev) => {
      if (ev.cliente_id) map.set(ev.id, ev.cliente_id);
    });
    return map;
  }, [eventosQuery.data]);

  const metricas = useMemo(() => {
    return calcularMetricasTesouraria({
      saldoReal: saldoQuery.data ?? 0,
      cobrancas: cobrancasQuery.data ?? [],
      pagamentos: pagamentosQuery.data ?? [],
      periodo,
    });
  }, [saldoQuery.data, cobrancasQuery.data, pagamentosQuery.data, periodo]);

  const posicoesClientes = useMemo(() => {
    const lista = calcularPosicaoPorCliente({
      clientes: clientesQuery.data ?? [],
      cobrancas: cobrancasQuery.data ?? [],
      pagamentos: pagamentosQuery.data ?? [],
      eventoClienteMap,
    });

    if (!buscaCliente.trim()) return lista;
    const termo = buscaCliente.toLowerCase();
    return lista.filter(
      (c) => c.nome.toLowerCase().includes(termo) || (c.cpfCnpj && c.cpfCnpj.includes(termo)),
    );
  }, [
    clientesQuery.data,
    cobrancasQuery.data,
    pagamentosQuery.data,
    eventoClienteMap,
    buscaCliente,
  ]);

  const movimentosFiltrados = useMemo(() => {
    return (movimentosQuery.data ?? []).filter((m) => estaNoPeriodo(m.criado_em, periodo));
  }, [movimentosQuery.data, periodo]);

  const recargasAgencia = useMemo(() => {
    return (cobrancasQuery.data ?? []).filter((c) => c.tipo === "aporte_agencia");
  }, [cobrancasQuery.data]);

  return (
    <AppShell
      titulo="Tesouraria e saldo"
      descricao="Saldo em conta, aportes de clientes, custódia e recargas Pix"
      acoes={
        <div
          role="tablist"
          aria-label="Período de apuração"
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
          aria-label="Resumo financeiro"
          className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 rounded-xl border border-border bg-card overflow-hidden divide-y sm:divide-y-0 sm:divide-x divide-border/80"
        >
          <div className="p-4 sm:p-5">
            <p className="text-xs font-medium text-muted-foreground">Saldo real em conta</p>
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

        {/* Abas de Operação */}
        <Tabs defaultValue="clientes" className="space-y-4">
          <div className="overflow-x-auto no-scrollbar">
            <TabsList className="inline-flex w-auto">
              <TabsTrigger value="clientes" className="whitespace-nowrap">
                Saldos por cliente
              </TabsTrigger>
              <TabsTrigger value="recarga" className="whitespace-nowrap">
                Adicionar saldo
              </TabsTrigger>
              <TabsTrigger value="extrato" className="whitespace-nowrap">
                Extrato em conta
              </TabsTrigger>
              <TabsTrigger value="historico-recargas" className="whitespace-nowrap">
                Minhas recargas
              </TabsTrigger>
            </TabsList>
          </div>

          {/* ABA 1: Saldos por Cliente */}
          <TabsContent value="clientes" className="mt-0">
            <section className="rounded-xl border border-border bg-card overflow-hidden">
              <div className="flex flex-col gap-3 border-b border-border px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
                <div>
                  <h2 className="font-display text-sm font-semibold text-foreground">
                    Balanço por contratante
                  </h2>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Aportes confirmados, cobranças pendentes e repasses vinculados aos eventos.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative flex-1 sm:flex-initial">
                    <Search
                      className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <Input
                      type="search"
                      placeholder="Filtrar cliente ou CNPJ..."
                      aria-label="Filtrar cliente ou CNPJ"
                      value={buscaCliente}
                      onChange={(e) => setBuscaCliente(e.target.value)}
                      className="h-9 w-full sm:w-56 pl-8 text-xs rounded-lg bg-background"
                    />
                  </div>
                  <Button
                    asChild
                    size="sm"
                    variant="outline"
                    className="h-9 px-3 text-xs whitespace-nowrap"
                  >
                    <Link to="/financeiro">
                      <Plus className="size-3.5" aria-hidden="true" />
                      <span>Nova cobrança</span>
                    </Link>
                  </Button>
                </div>
              </div>

              {clientesQuery.isPending ? (
                <div className="p-5">
                  <LoadingBloco />
                </div>
              ) : clientesQuery.isError ? (
                <div className="p-5">
                  <ErrorState error={clientesQuery.error} onRetry={() => clientesQuery.refetch()} />
                </div>
              ) : posicoesClientes.length === 0 ? (
                <div className="p-6 sm:p-8">
                  <EmptyState
                    titulo="Nenhum cliente encontrado"
                    descricao="Cadastre clientes e emita cobranças de eventos para visualizar a posição de custódia."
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
                        <th className="px-3 py-3 font-medium text-right">Saldo em custódia</th>
                        <th className="px-5 py-3 font-medium text-right">Ações</th>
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
                            <td className="px-3 py-3.5 text-right whitespace-nowrap">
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
                            <td className="px-5 py-3.5 text-right whitespace-nowrap">
                              <Button
                                asChild
                                size="sm"
                                variant="ghost"
                                className="h-8 px-2.5 text-xs text-muted-foreground hover:text-foreground"
                              >
                                <Link to="/financeiro">Cobrar Pix</Link>
                              </Button>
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

          {/* ABA 2: Adicionar Saldo */}
          <TabsContent value="recarga" className="mt-0">
            <section className="rounded-xl border border-border bg-card p-5 sm:p-6 space-y-5">
              <div className="border-b border-border/80 pb-3.5">
                <h2 className="font-display text-sm font-semibold text-foreground">
                  Adicionar saldo à conta da organização
                </h2>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Aporte imediato via Pix para liberar repasses aos prestadores e cobrir diárias da
                  equipe.
                </p>
              </div>

              <div className="flex flex-wrap gap-2">
                {ATALHOS.map((v) => (
                  <Button
                    key={v}
                    size="sm"
                    variant="outline"
                    type="button"
                    onClick={() => setValorRecarga(String(v))}
                    className="h-9 px-3.5 font-mono text-xs tabular-nums"
                  >
                    {moeda(v)}
                  </Button>
                ))}
              </div>

              <div className="grid gap-4 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor="valor" className="text-xs font-medium text-foreground">
                    Valor do aporte (R$)
                  </Label>
                  <Input
                    id="valor"
                    inputMode="decimal"
                    placeholder="0,00"
                    value={valorRecarga}
                    onChange={(e) => setValorRecarga(e.target.value)}
                    className="h-9 font-mono tabular-nums text-xs"
                  />
                </div>

                <div className="space-y-1.5 sm:col-span-2">
                  <Label className="text-xs font-medium text-foreground">Forma de pagamento</Label>
                  <div className="flex flex-wrap gap-2">
                    {(
                      [
                        ["pix", "Pix (imediato)"],
                        ["cartao", "Cartão de crédito"],
                        ["boleto", "Boleto bancário"],
                      ] as [Forma, string][]
                    ).map(([v, rotulo]) => (
                      <Button
                        key={v}
                        type="button"
                        size="sm"
                        className="h-9 px-3.5 text-xs whitespace-nowrap"
                        variant={formaRecarga === v ? "default" : "outline"}
                        onClick={() => setFormaRecarga(v)}
                      >
                        {rotulo}
                      </Button>
                    ))}
                  </div>
                </div>
              </div>

              <div>
                <Button
                  className="h-9 px-4 text-xs font-semibold"
                  disabled={recarregar.isPending}
                  onClick={() => recarregar.mutate()}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  <span>
                    {recarregar.isPending ? "Gerando cobrança..." : "Gerar pagamento de recarga"}
                  </span>
                </Button>
              </div>

              {resultadoRecarga ? (
                <div className="space-y-3 rounded-xl border border-border bg-muted/30 p-4">
                  <p className="text-xs font-semibold text-foreground">
                    Recarga gerada — efetue o pagamento para liberação do saldo:
                  </p>
                  {resultadoRecarga.pixImagem ? (
                    <div className="inline-block rounded-lg border border-border bg-white p-2.5">
                      <img
                        src={`data:image/png;base64,${resultadoRecarga.pixImagem}`}
                        alt="QR Code Pix para recarga"
                        className="size-44 object-contain"
                      />
                    </div>
                  ) : null}
                  {resultadoRecarga.pixCopiaCola ? (
                    <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                      <Input
                        readOnly
                        value={resultadoRecarga.pixCopiaCola}
                        className="h-9 font-mono text-xs bg-card"
                      />
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-9 px-3 text-xs whitespace-nowrap"
                        onClick={() => {
                          if (resultadoRecarga.pixCopiaCola)
                            void copiar(resultadoRecarga.pixCopiaCola);
                        }}
                      >
                        <Copy className="size-3.5" aria-hidden="true" />
                        <span>Copiar Pix</span>
                      </Button>
                    </div>
                  ) : null}
                  {resultadoRecarga.link ? (
                    <a
                      className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                      href={resultadoRecarga.link}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <span>Abrir fatura no navegador</span>
                      <ExternalLink className="size-3" aria-hidden="true" />
                    </a>
                  ) : null}
                </div>
              ) : null}
            </section>
          </TabsContent>

          {/* ABA 3: Extrato em Conta */}
          <TabsContent value="extrato" className="mt-0">
            <section className="rounded-xl border border-border bg-card overflow-hidden">
              <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-4 sm:px-5">
                <h2 className="font-display text-sm font-semibold text-foreground">
                  Movimentações de caixa ({ROTULO_PERIODO[periodo]})
                </h2>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {movimentosFiltrados.length} registro(s)
                </span>
              </div>

              {movimentosQuery.isPending ? (
                <div className="p-5">
                  <LoadingBloco />
                </div>
              ) : movimentosQuery.isError ? (
                <div className="p-5">
                  <ErrorState
                    error={movimentosQuery.error}
                    onRetry={() => movimentosQuery.refetch()}
                  />
                </div>
              ) : movimentosFiltrados.length === 0 ? (
                <div className="p-6 sm:p-8">
                  <EmptyState
                    titulo="Nenhuma movimentação no período"
                    descricao="Aportes confirmados e repasses Pix aparecerão listados aqui."
                  />
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-border bg-muted/30 text-muted-foreground">
                      <tr>
                        <th className="px-5 py-3 font-medium">Data</th>
                        <th className="px-3 py-3 font-medium">Tipo</th>
                        <th className="px-3 py-3 font-medium">Descrição</th>
                        <th className="px-5 py-3 font-medium text-right">Valor</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/70">
                      {movimentosFiltrados.map((m) => {
                        const isCredito = m.tipo === "credito";
                        return (
                          <tr key={m.id} className="hover:bg-muted/35 transition-colors">
                            <td className="px-5 py-3.5 font-mono text-[11px] tabular-nums text-muted-foreground whitespace-nowrap">
                              {dataHora(m.criado_em)}
                            </td>
                            <td className="px-3 py-3.5 whitespace-nowrap">
                              <span
                                className={cn(
                                  "inline-flex items-center gap-1 font-medium",
                                  isCredito
                                    ? "text-emerald-700 dark:text-emerald-400"
                                    : "text-foreground",
                                )}
                              >
                                {isCredito ? (
                                  <ArrowDownLeft className="size-3.5" aria-hidden="true" />
                                ) : (
                                  <ArrowUpRight
                                    className="size-3.5 text-muted-foreground"
                                    aria-hidden="true"
                                  />
                                )}
                                <span>{isCredito ? "Entrada" : "Saída"}</span>
                              </span>
                            </td>
                            <td className="px-3 py-3.5 text-foreground font-medium">
                              {m.descricao}
                            </td>
                            <td className="px-5 py-3.5 text-right font-mono font-semibold tabular-nums whitespace-nowrap">
                              <span
                                className={
                                  isCredito
                                    ? "text-emerald-700 dark:text-emerald-400"
                                    : "text-foreground"
                                }
                              >
                                {isCredito ? "+" : "-"} {moeda(m.valor)}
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

          {/* ABA 4: Minhas Recargas */}
          <TabsContent value="historico-recargas" className="mt-0">
            <section className="rounded-xl border border-border bg-card overflow-hidden">
              <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-4 sm:px-5">
                <h2 className="font-display text-sm font-semibold text-foreground">
                  Histórico de recargas da organização
                </h2>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {recargasAgencia.length} recarga(s)
                </span>
              </div>

              {cobrancasQuery.isPending ? (
                <div className="p-5">
                  <LoadingBloco />
                </div>
              ) : recargasAgencia.length === 0 ? (
                <div className="p-6 sm:p-8">
                  <EmptyState
                    titulo="Nenhuma recarga efetuada ainda"
                    descricao="Utilize a aba Adicionar saldo para gerar seu primeiro aporte."
                  />
                </div>
              ) : (
                <ul className="divide-y divide-border/70">
                  {recargasAgencia.map((c) => (
                    <li
                      key={c.id}
                      className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3.5 sm:px-5 transition-colors hover:bg-muted/30"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <p className="font-mono text-sm font-semibold tabular-nums text-foreground">
                          {moeda(c.valor)}
                        </p>
                        <p className="text-xs text-muted-foreground tabular-nums">
                          {c.forma === "pix" ? "Pix" : c.forma === "boleto" ? "Boleto" : "Cartão"} ·{" "}
                          <span className="font-mono text-[11px]">{dataHora(c.criado_em)}</span>
                        </p>
                        {c.erro ? <p className="text-xs text-destructive">{c.erro}</p> : null}
                      </div>
                      <div className="flex flex-wrap items-center justify-end gap-2 shrink-0">
                        <StatusBadge status={c.status} />
                        {c.pix_copia_cola ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-8 px-2.5 text-xs whitespace-nowrap"
                            onClick={() => {
                              if (c.pix_copia_cola) void copiar(c.pix_copia_cola);
                            }}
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
                            className="h-8 px-2.5 text-xs whitespace-nowrap"
                            disabled={conferir.isPending}
                            onClick={() => conferir.mutate(c.id)}
                          >
                            <RefreshCw className="size-3.5" aria-hidden="true" />
                            <span>Verificar</span>
                          </Button>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </TabsContent>
        </Tabs>
      </div>
    </AppShell>
  );
}
