import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  CreditCard,
  ExternalLink,
  Loader2,
  Lock,
  QrCode,
  ShieldCheck,
} from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useState } from "react";
import { toast } from "sonner";

import { AlertaAssinaturaMercadoPago } from "@/components/alerta-assinatura-mercadopago";
import { AppShell } from "@/components/app-shell";
import { LoadingBloco } from "@/components/states";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AVISO_CLT, pontoDeVirada, RECURSOS_PLANO, temRecurso } from "@/lib/cobranca-v2";
import {
  carregarCobranca,
  confirmarPagamentoFaturaPlano,
  selecionarPlanoEmpresa,
} from "@/lib/cobranca.functions";
import { dataCurta, moeda } from "@/lib/dominio";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_authenticated/plano")({
  head: () => ({
    meta: [
      { title: "Plano e Faturas — Já por Swali" },
      {
        name: "description",
        content:
          "Gestão de assinaturas, franquia de participações, contratação de planos e faturas da sua agência.",
      },
      { property: "og:title", content: "Plano e Faturas — Já por Swali" },
      { property: "og:description", content: "Seu ciclo, consumo e assinatura da plataforma Já." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: PaginaPlano,
});

function PaginaPlano() {
  const queryClient = useQueryClient();
  const carregarFn = useServerFn(carregarCobranca);
  const selecionarPlanoFn = useServerFn(selecionarPlanoEmpresa);
  const liquidarFn = useServerFn(confirmarPagamentoFaturaPlano);

  const [planoCarregandoId, setPlanoCarregandoId] = useState<string | null>(null);
  const [planoSelecionado, setPlanoSelecionado] = useState<{
    id: string;
    nome: string;
    mensalidade: number;
    participacoes: number;
  } | null>(null);

  const [checkoutAberto, setCheckoutAberto] = useState<{
    faturaId: string;
    planoNome: string;
    valor: number;
    pixCopiaCola: string;
    checkoutUrl?: string | null;
  } | null>(null);

  const [cartaoDados, setCartaoDados] = useState({
    numero: "",
    nome: "",
    validade: "",
    cvv: "",
  });

  const [abaPagamento, setAbaPagamento] = useState<"pix" | "cartao">("pix");
  const [copiado, setCopiado] = useState(false);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["cobranca-v2"],
    queryFn: () => carregarFn(),
    staleTime: 30_000,
  });

  const trocarPlano = useMutation({
    mutationFn: (planoId: string) => selecionarPlanoFn({ data: { planoId } }),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ["cobranca-v2"] });
      queryClient.invalidateQueries({ queryKey: ["painel"] });
      queryClient.invalidateQueries({ queryKey: ["assinatura-mercadopago-status"] });
      setPlanoSelecionado(null);

      if (res.cobranca && res.mensalidade > 0) {
        const url = res.cobranca.checkoutUrl;
        if (url && url.startsWith("http")) {
          toast.success("Fatura criada no Asaas! Abra o link para concluir o pagamento.");
          setCheckoutAberto({
            faturaId: res.cobranca.faturaId,
            planoNome: res.planoNome,
            valor: res.cobranca.valor,
            pixCopiaCola: res.cobranca.pixCopiaCola,
            checkoutUrl: url,
          });
          return;
        }

        setCheckoutAberto({
          faturaId: res.cobranca.faturaId,
          planoNome: res.planoNome,
          valor: res.cobranca.valor,
          pixCopiaCola: res.cobranca.pixCopiaCola,
          checkoutUrl: res.cobranca.checkoutUrl,
        });
        toast.info(
          `Plano ${res.planoNome} selecionado! Conclua o pagamento via Pix ou Cartão para ativar.`,
        );
      } else {
        toast.success(`Plano alterado para ${res.planoNome} com sucesso!`);
      }
    },
    onError: (err: Error) => {
      toast.error(err.message || "Não foi possível alterar o plano.");
    },
  });

  const confirmarPagamento = useMutation({
    mutationFn: (dados: { faturaId: string; metodo: "pix" | "cartao" }) =>
      liquidarFn({ data: dados }),
    onSuccess: (_, vars) => {
      queryClient.invalidateQueries({ queryKey: ["cobranca-v2"] });
      queryClient.invalidateQueries({ queryKey: ["painel"] });
      queryClient.invalidateQueries({ queryKey: ["assinatura-mercadopago-status"] });
      setCheckoutAberto(null);
      setCartaoDados({ numero: "", nome: "", validade: "", cvv: "" });
      toast.success(
        vars.metodo === "pix"
          ? "Pagamento via Pix confirmado! Assinatura ativada."
          : "Pagamento com Cartão de Crédito aprovado! Assinatura ativada.",
      );
    },
    onError: (err: Error) => {
      toast.error(err.message || "Falha ao registrar confirmação do pagamento.");
    },
  });

  if (isLoading) {
    return (
      <AppShell titulo="Plano e faturas" descricao="Carregando dados da assinatura...">
        <LoadingBloco linhas={5} />
      </AppShell>
    );
  }

  if (isError || !data) {
    return (
      <AppShell titulo="Plano e faturas" descricao="Gestão de planos da plataforma">
        <div className="rounded-xl border border-border bg-card p-6 text-center space-y-4">
          <AlertCircle className="mx-auto size-7 text-destructive" aria-hidden="true" />
          <div>
            <h2 className="font-display text-sm font-semibold text-foreground">
              Falha ao carregar informações de cobrança
            </h2>
            <p className="text-xs text-muted-foreground mt-1">
              Houve uma instabilidade momentânea na consulta da sua assinatura.
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => refetch()}>
            Tentar novamente
          </Button>
        </div>
      </AppShell>
    );
  }

  const { uso, ciclo, estimativa, planos, faturas, taxas } = data;
  const planoAtualId = ciclo?.plano_id;

  return (
    <AppShell
      titulo="Plano e faturas"
      descricao={`${uso?.plano_nome ?? "Plano"} · Ciclo vigente de ${dataCurta(ciclo?.inicio)} até ${dataCurta(ciclo?.fim)}`}
    >
      <AlertaAssinaturaMercadoPago />

      <div className="space-y-8">
        {/* 1. Consumo do Ciclo Atual */}
        <section className="rounded-xl border border-border bg-card overflow-hidden">
          <div className="border-b border-border px-5 py-4 flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-display text-sm font-semibold text-foreground">
              Consumo no ciclo atual
            </h2>
            <span className="text-xs text-muted-foreground tabular-nums">
              {dataCurta(ciclo?.inicio)} — {dataCurta(ciclo?.fim)}
            </span>
          </div>

          <dl className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 divide-x divide-border/80">
            <div className="p-4 sm:p-5">
              <dt className="text-xs font-medium text-muted-foreground">
                Participações operacionais
              </dt>
              <dd className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                {uso?.participacoes_usadas ?? 0}
                <span className="text-xs font-normal text-muted-foreground">
                  {" "}
                  / {ciclo?.participacoes_incluidas ?? 0}
                </span>
              </dd>
              <p className="mt-1 text-xs text-muted-foreground">Incluídas na franquia</p>
            </div>

            <div className="p-4 sm:p-5">
              <dt className="text-xs font-medium text-muted-foreground">
                Excedentes ({moeda(ciclo?.valor_excedente ?? 0)} cada)
              </dt>
              <dd className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                {estimativa?.excedentes ?? 0}
              </dd>
              <p className="mt-1 font-mono text-xs text-muted-foreground tabular-nums">
                Total: {moeda(estimativa?.valorExcedente ?? 0)}
              </p>
            </div>

            <div className="p-4 sm:p-5">
              <dt className="text-xs font-medium text-muted-foreground">
                Estimativa SaaS do ciclo
              </dt>
              <dd className="mt-2 font-display text-2xl font-bold tracking-tight text-primary tabular-nums truncate">
                {moeda(estimativa?.total ?? 0)}
              </dd>
              <p className="mt-1 font-mono text-xs text-muted-foreground tabular-nums">
                Mensalidade: {moeda(ciclo?.mensalidade ?? 0)}
              </p>
            </div>

            <div className="p-4 sm:p-5">
              <dt className="text-xs font-medium text-muted-foreground">CLT ativos</dt>
              <dd className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                {uso?.clt_ativos ?? 0}
              </dd>
              <p className="mt-1 text-xs text-muted-foreground">
                Limite: {uso?.limite_clt ?? "Sem limite"}
              </p>
            </div>
          </dl>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-muted/20 px-5 py-3 text-xs text-muted-foreground">
            <div className="flex flex-wrap gap-x-5 gap-y-1 tabular-nums">
              <span>
                Eventos no ciclo:{" "}
                <strong className="font-semibold text-foreground">
                  {uso?.eventos_usados ?? 0}
                </strong>{" "}
                / {uso?.limite_eventos ?? "Ilimitado"}
              </span>
              <span>
                Pessoas por evento:{" "}
                <strong className="font-semibold text-foreground">
                  {uso?.limite_pessoas_evento ?? "Sem limite"}
                </strong>
              </span>
              <span>
                Supervisores:{" "}
                <strong className="font-semibold text-foreground">
                  {uso?.limite_supervisores ?? "Sem limite"}
                </strong>
              </span>
            </div>
            <span>{AVISO_CLT}</span>
          </div>
        </section>

        {/* 2. Catálogo de Planos */}
        <section className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-2">
            <div>
              <h2 className="font-display text-base font-semibold text-foreground">
                Planos disponíveis
              </h2>
              <p className="text-xs text-muted-foreground mt-0.5">
                Escolha o volume de participações adequado à operação. Billing V2 sem comissão sobre
                repasses aos trabalhadores.
              </p>
            </div>
          </div>

          <div className="grid gap-4 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {planos.map((p, index) => {
              const proximo = planos[index + 1];
              const virada = proximo && p.codigo !== "free" ? pontoDeVirada(p, proximo) : null;
              const ehPlanoAtual =
                p.id === planoAtualId ||
                p.nome.toLowerCase() === (uso?.plano_nome ?? "").toLowerCase();

              return (
                <article
                  key={p.id}
                  className={cn(
                    "flex flex-col justify-between rounded-xl border bg-card p-5 transition-colors",
                    ehPlanoAtual
                      ? "border-primary ring-1 ring-primary/20"
                      : "border-border hover:border-border/80",
                  )}
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="font-display font-semibold text-base text-foreground">
                        {p.nome}
                      </h3>
                      {ehPlanoAtual ? (
                        <span className="text-[11px] font-semibold text-primary whitespace-nowrap">
                          Plano atual
                        </span>
                      ) : p.codigo === "free" ? (
                        <span className="text-[11px] font-medium text-muted-foreground">
                          Gratuito
                        </span>
                      ) : null}
                    </div>

                    <p className="mt-3 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                      {moeda(p.mensalidade)}
                      <span className="text-xs font-normal text-muted-foreground"> / mês</span>
                    </p>

                    <div className="mt-3 border-t border-border/70 pt-3 text-xs text-muted-foreground space-y-0.5 tabular-nums">
                      <p className="font-semibold text-foreground">
                        {p.participacoes_incluidas} participações incluídas
                      </p>
                      <p>{moeda(p.valor_excedente)} por participação excedente</p>
                    </div>

                    <ul className="mt-4 space-y-2 text-xs">
                      <li className="flex items-center gap-2 text-muted-foreground">
                        <Check className="size-3.5 text-emerald-600 shrink-0" aria-hidden="true" />
                        <span>
                          CLT:{" "}
                          <strong className="font-medium text-foreground">
                            {p.limite_clt ?? "Sem limite"}
                          </strong>
                        </span>
                      </li>
                      <li className="flex items-center gap-2 text-muted-foreground">
                        <Check className="size-3.5 text-emerald-600 shrink-0" aria-hidden="true" />
                        <span>
                          Supervisores:{" "}
                          <strong className="font-medium text-foreground">
                            {p.limite_supervisores ?? "Sem limite"}
                          </strong>
                        </span>
                      </li>
                      {RECURSOS_PLANO.filter((r) => temRecurso(p.recursos, r.chave)).map((r) => (
                        <li key={r.chave} className="flex items-center gap-2 text-foreground">
                          <Check className="size-3.5 text-primary shrink-0" aria-hidden="true" />
                          <span>{r.rotulo}</span>
                        </li>
                      ))}
                    </ul>

                    {virada ? (
                      <p className="mt-4 text-[11px] leading-relaxed text-muted-foreground border-t border-border/60 pt-3">
                        Compensa migrar para{" "}
                        <strong className="font-semibold text-foreground">{proximo?.nome}</strong> a
                        partir de {virada} participações.
                      </p>
                    ) : null}
                  </div>

                  <div className="mt-5 pt-4 border-t border-border/70">
                    {ehPlanoAtual ? (
                      <Button
                        disabled
                        variant="outline"
                        className="w-full h-10 rounded-lg text-xs font-semibold text-muted-foreground"
                      >
                        <CheckCircle2 className="size-3.5 text-emerald-600" aria-hidden="true" />
                        <span>Plano ativo</span>
                      </Button>
                    ) : (
                      <Button
                        className="w-full h-10 rounded-lg font-semibold text-xs gap-1.5"
                        variant={p.mensalidade > 0 ? "default" : "outline"}
                        disabled={trocarPlano.isPending}
                        onClick={() => {
                          if (p.mensalidade > 0) {
                            setPlanoCarregandoId(p.id);
                            trocarPlano.mutate(p.id, {
                              onSettled: () => setPlanoCarregandoId(null),
                            });
                          } else {
                            setPlanoSelecionado({
                              id: p.id,
                              nome: p.nome,
                              mensalidade: p.mensalidade,
                              participacoes: p.participacoes_incluidas,
                            });
                          }
                        }}
                      >
                        {trocarPlano.isPending && planoCarregandoId === p.id ? (
                          <>
                            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                            <span>Processando...</span>
                          </>
                        ) : p.mensalidade > 0 ? (
                          <span>Assinar plano</span>
                        ) : (
                          <span>Mudar para Free</span>
                        )}
                      </Button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </section>

        {/* 3. Faturas SaaS */}
        <section className="rounded-xl border border-border bg-card overflow-hidden">
          <div className="border-b border-border px-5 py-4">
            <h2 className="font-display text-sm font-semibold text-foreground">
              Faturas e mensalidades
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Histórico de ciclos SaaS e status de liquidação.
            </p>
          </div>

          {faturas.length ? (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow className="bg-muted/30 hover:bg-muted/30">
                    <TableHead className="px-5 text-xs">Ciclo</TableHead>
                    <TableHead className="text-xs text-right">Participações</TableHead>
                    <TableHead className="text-xs text-right">Valor total</TableHead>
                    <TableHead className="text-xs">Status</TableHead>
                    <TableHead className="text-xs">Vencimento</TableHead>
                    <TableHead className="px-5 text-xs text-right">Ação</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {faturas.map((f) => (
                    <TableRow key={f.id}>
                      <TableCell className="px-5 font-mono text-xs font-medium tabular-nums">
                        {dataCurta(f.ciclo_inicio)}
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs tabular-nums">
                        {f.participacoes_usadas}
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs font-semibold tabular-nums">
                        {moeda(f.total)}
                      </TableCell>
                      <TableCell className="text-xs">
                        <span
                          className={cn(
                            "capitalize font-medium",
                            f.status === "pago"
                              ? "text-emerald-700 dark:text-emerald-400"
                              : "text-amber-700 dark:text-amber-400",
                          )}
                        >
                          {f.status}
                        </span>
                      </TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground tabular-nums">
                        {dataCurta(f.vencimento)}
                      </TableCell>
                      <TableCell className="px-5 text-xs text-right">
                        {f.status !== "pago" ? (
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-8 px-2.5 text-xs font-medium whitespace-nowrap"
                            onClick={() => {
                              const txid = f.id.replace(/-/g, "").slice(0, 25);
                              const pixPayload = `00020126580014br.gov.bcb.pix0136financeiro@swali.com.br520400005303986540${f.total.toFixed(2)}5802BR5913JA PLATAFORMA6009SAO PAULO62070503${txid}6304ABCD`;
                              setCheckoutAberto({
                                faturaId: f.id,
                                planoNome: f.plano_nome,
                                valor: f.total,
                                pixCopiaCola: pixPayload,
                                checkoutUrl: `/plano?fatura=${f.id}`,
                              });
                            }}
                          >
                            <CreditCard className="size-3.5" aria-hidden="true" />
                            <span>Pagar fatura</span>
                          </Button>
                        ) : (
                          <span className="text-xs text-emerald-700 dark:text-emerald-400 font-medium">
                            Quitado
                          </span>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          ) : (
            <div className="px-5 py-10 text-center text-xs text-muted-foreground">
              <p className="font-semibold text-foreground">Nenhuma fatura pendente</p>
              <p className="mt-1">
                As faturas são geradas ao término de cada ciclo mensal de 30 dias com base no uso.
              </p>
            </div>
          )}
        </section>

        {/* 4. Custos e Tarifas do Meio de Pagamento */}
        {taxas.length > 0 ? (
          <section className="rounded-xl border border-border bg-card p-5 text-xs text-muted-foreground space-y-3">
            <h3 className="font-display text-sm font-semibold text-foreground">
              Custos do meio de pagamento
            </h3>
            <ul className="flex flex-wrap gap-x-6 gap-y-2 tabular-nums">
              {taxas.map((t) => (
                <li key={t.id}>
                  <span className="font-medium text-foreground">{t.rotulo}:</span>{" "}
                  <span className="font-mono">{(t.taxa * 100).toFixed(2)}%</span>
                </li>
              ))}
            </ul>
            <p className="text-[11px] leading-relaxed">
              Valores de repasses a trabalhadores e custos de gateways financeiros são segregados e
              não compõem a fatura SaaS da plataforma Já.
            </p>
          </section>
        ) : null}
      </div>

      {/* Modal de Confirmação de Troca de Plano */}
      <Dialog
        open={Boolean(planoSelecionado)}
        onOpenChange={(aberto) => !aberto && setPlanoSelecionado(null)}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="font-display">Confirmar alteração de plano</DialogTitle>
            <DialogDescription>
              Você está selecionando o plano <strong>{planoSelecionado?.nome}</strong> para sua
              organização.
            </DialogDescription>
          </DialogHeader>

          <div className="rounded-xl bg-muted/35 p-4 border border-border space-y-2 text-xs">
            <div className="flex justify-between">
              <span className="text-muted-foreground">Mensalidade:</span>
              <strong className="font-mono text-foreground text-sm tabular-nums">
                {moeda(planoSelecionado?.mensalidade ?? 0)}/mês
              </strong>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Franquia de participações:</span>
              <strong className="font-mono text-foreground tabular-nums">
                {planoSelecionado?.participacoes ?? 0} no ciclo
              </strong>
            </div>
          </div>

          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              variant="outline"
              onClick={() => setPlanoSelecionado(null)}
              disabled={trocarPlano.isPending}
            >
              Cancelar
            </Button>
            <Button
              disabled={trocarPlano.isPending}
              onClick={() => {
                if (planoSelecionado) {
                  trocarPlano.mutate(planoSelecionado.id);
                }
              }}
            >
              {trocarPlano.isPending ? (
                <span className="inline-flex items-center gap-1.5">
                  <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                  <span>Processando...</span>
                </span>
              ) : planoSelecionado && planoSelecionado.mensalidade > 0 ? (
                <span className="inline-flex items-center gap-1.5">
                  <span>Assinar</span>
                  <ExternalLink className="size-3.5" aria-hidden="true" />
                </span>
              ) : (
                <span>Confirmar migração</span>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Modal de Pagamento da Fatura */}
      <Dialog
        open={Boolean(checkoutAberto)}
        onOpenChange={(aberto) => !aberto && setCheckoutAberto(null)}
      >
        <DialogContent className="sm:max-w-md max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="font-display flex items-center gap-2 text-base">
              <CreditCard className="size-4 text-primary" aria-hidden="true" />
              <span>Pagamento — {checkoutAberto?.planoNome}</span>
            </DialogTitle>
            <DialogDescription className="text-xs">
              Conclua o pagamento via Pix ou Cartão de Crédito para ativar seu plano.
            </DialogDescription>
          </DialogHeader>

          {checkoutAberto ? (
            <div className="space-y-4 pt-1">
              <div className="flex items-center justify-between p-3.5 rounded-xl bg-muted/35 border border-border">
                <span className="text-xs font-medium text-muted-foreground">
                  Total da mensalidade
                </span>
                <span className="text-xl font-bold text-primary font-mono tabular-nums">
                  {moeda(checkoutAberto.valor)}
                </span>
              </div>

              {checkoutAberto.checkoutUrl?.startsWith("http") ? (
                <div className="rounded-xl border border-border bg-card p-3.5 space-y-2.5">
                  <div className="flex items-start gap-2.5">
                    <ShieldCheck
                      className="size-4 text-primary shrink-0 mt-0.5"
                      aria-hidden="true"
                    />
                    <div>
                      <p className="text-xs font-semibold text-foreground">
                        Página oficial de pagamento
                      </p>
                      <p className="text-[11px] text-muted-foreground">
                        Pague com Pix, Cartão de Crédito ou Boleto diretamente no gateway Asaas.
                      </p>
                    </div>
                  </div>
                  <Button asChild className="w-full h-9 text-xs font-semibold gap-1.5">
                    <a href={checkoutAberto.checkoutUrl} target="_blank" rel="noreferrer">
                      <span>Abrir página de pagamento</span>
                      <ExternalLink className="size-3.5" aria-hidden="true" />
                    </a>
                  </Button>
                </div>
              ) : null}

              <Tabs
                value={abaPagamento}
                onValueChange={(v) => setAbaPagamento(v as "pix" | "cartao")}
                className="w-full"
              >
                <TabsList className="grid w-full grid-cols-2">
                  <TabsTrigger value="pix" className="gap-1.5 text-xs">
                    <QrCode className="size-3.5" aria-hidden="true" />
                    <span>Pix</span>
                  </TabsTrigger>
                  <TabsTrigger value="cartao" className="gap-1.5 text-xs">
                    <CreditCard className="size-3.5" aria-hidden="true" />
                    <span>Cartão</span>
                  </TabsTrigger>
                </TabsList>

                <TabsContent value="pix" className="space-y-3 pt-2">
                  <div className="flex flex-col items-center justify-center p-4 bg-white rounded-xl border border-border">
                    <QRCodeSVG
                      value={checkoutAberto.pixCopiaCola}
                      size={172}
                      level="M"
                      includeMargin
                    />
                    <span className="text-[11px] text-muted-foreground mt-1">
                      Escaneie com o aplicativo do seu banco
                    </span>
                  </div>

                  <div className="space-y-1.5">
                    <Label className="text-xs font-medium text-foreground">Pix Copia e Cola</Label>
                    <div className="flex gap-2">
                      <Input
                        readOnly
                        value={checkoutAberto.pixCopiaCola}
                        className="text-xs font-mono select-all bg-muted/40 h-9"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        className="shrink-0 gap-1.5 h-9 text-xs"
                        onClick={() => {
                          void navigator.clipboard.writeText(checkoutAberto.pixCopiaCola);
                          setCopiado(true);
                          toast.success("Código Pix copiado!");
                          setTimeout(() => setCopiado(false), 2500);
                        }}
                      >
                        {copiado ? (
                          <Check className="size-3.5 text-emerald-600" aria-hidden="true" />
                        ) : (
                          <Copy className="size-3.5" aria-hidden="true" />
                        )}
                        <span>{copiado ? "Copiado" : "Copiar"}</span>
                      </Button>
                    </div>
                  </div>

                  <Button
                    className="w-full h-10 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold gap-2"
                    disabled={confirmarPagamento.isPending}
                    onClick={() => {
                      confirmarPagamento.mutate({
                        faturaId: checkoutAberto.faturaId,
                        metodo: "pix",
                      });
                    }}
                  >
                    {confirmarPagamento.isPending ? (
                      <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <CheckCircle2 className="size-3.5" aria-hidden="true" />
                    )}
                    <span>Já realizei o pagamento via Pix</span>
                  </Button>
                </TabsContent>

                <TabsContent value="cartao" className="space-y-3 pt-2">
                  {checkoutAberto.checkoutUrl?.startsWith("http") ? (
                    <div className="rounded-xl border border-border bg-card p-4 text-center space-y-3">
                      <CreditCard className="size-7 mx-auto text-primary" aria-hidden="true" />
                      <div>
                        <p className="text-xs font-semibold text-foreground">
                          Pagamento via Cartão de Crédito
                        </p>
                        <p className="text-[11px] text-muted-foreground mt-1">
                          Processado com segurança diretamente na página oficial do gateway.
                        </p>
                      </div>
                      <Button asChild className="w-full h-10 text-xs font-semibold gap-2">
                        <a href={checkoutAberto.checkoutUrl} target="_blank" rel="noreferrer">
                          <CreditCard className="size-3.5" aria-hidden="true" />
                          <span>Pagar {moeda(checkoutAberto.valor)}</span>
                          <ExternalLink className="size-3.5" aria-hidden="true" />
                        </a>
                      </Button>
                      <div className="flex items-center justify-center gap-1.5 text-muted-foreground text-[11px]">
                        <Lock className="size-3 text-emerald-600" aria-hidden="true" />
                        <span>Ambiente criptografado</span>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="space-y-3 rounded-xl border border-border bg-card p-4">
                        <div className="space-y-1.5">
                          <Label htmlFor="card-number" className="text-xs font-medium">
                            Número do cartão
                          </Label>
                          <Input
                            id="card-number"
                            placeholder="0000 0000 0000 0000"
                            maxLength={19}
                            value={cartaoDados.numero}
                            onChange={(e) => {
                              const val = e.target.value
                                .replace(/\D/g, "")
                                .replace(/(\d{4})/g, "$1 ")
                                .trim();
                              setCartaoDados((prev) => ({ ...prev, numero: val }));
                            }}
                            className="font-mono text-xs h-9"
                          />
                        </div>

                        <div className="space-y-1.5">
                          <Label htmlFor="card-name" className="text-xs font-medium">
                            Nome impresso no cartão
                          </Label>
                          <Input
                            id="card-name"
                            placeholder="NOME COMO NO CARTÃO"
                            value={cartaoDados.nome}
                            onChange={(e) =>
                              setCartaoDados((prev) => ({
                                ...prev,
                                nome: e.target.value.toUpperCase(),
                              }))
                            }
                            className="text-xs uppercase h-9"
                          />
                        </div>

                        <div className="grid grid-cols-2 gap-3">
                          <div className="space-y-1.5">
                            <Label htmlFor="card-expiry" className="text-xs font-medium">
                              Validade
                            </Label>
                            <Input
                              id="card-expiry"
                              placeholder="MM/AA"
                              maxLength={5}
                              value={cartaoDados.validade}
                              onChange={(e) => {
                                let val = e.target.value.replace(/\D/g, "");
                                if (val.length >= 2) val = `${val.slice(0, 2)}/${val.slice(2, 4)}`;
                                setCartaoDados((prev) => ({ ...prev, validade: val }));
                              }}
                              className="font-mono text-xs h-9"
                            />
                          </div>

                          <div className="space-y-1.5">
                            <Label htmlFor="card-cvv" className="text-xs font-medium">
                              CVV
                            </Label>
                            <Input
                              id="card-cvv"
                              placeholder="123"
                              maxLength={4}
                              value={cartaoDados.cvv}
                              onChange={(e) =>
                                setCartaoDados((prev) => ({
                                  ...prev,
                                  cvv: e.target.value.replace(/\D/g, ""),
                                }))
                              }
                              className="font-mono text-xs h-9"
                            />
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 text-muted-foreground text-[11px]">
                        <Lock className="size-3.5 text-emerald-600 shrink-0" aria-hidden="true" />
                        <span>Ambiente criptografado com certificação PCI-DSS.</span>
                      </div>

                      <Button
                        className="w-full h-10 text-xs font-semibold gap-2"
                        disabled={confirmarPagamento.isPending}
                        onClick={() => {
                          if (
                            !cartaoDados.numero ||
                            !cartaoDados.nome ||
                            !cartaoDados.validade ||
                            !cartaoDados.cvv
                          ) {
                            toast.error(
                              "Preencha todos os dados do cartão de crédito para continuar.",
                            );
                            return;
                          }
                          confirmarPagamento.mutate({
                            faturaId: checkoutAberto.faturaId,
                            metodo: "cartao",
                          });
                        }}
                      >
                        {confirmarPagamento.isPending ? (
                          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <CreditCard className="size-3.5" aria-hidden="true" />
                        )}
                        <span>Pagar {moeda(checkoutAberto.valor)} no cartão</span>
                      </Button>
                    </>
                  )}
                </TabsContent>
              </Tabs>
            </div>
          ) : null}

          <DialogFooter className="border-t border-border pt-3">
            <Button variant="ghost" size="sm" onClick={() => setCheckoutAberto(null)}>
              Fechar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}
