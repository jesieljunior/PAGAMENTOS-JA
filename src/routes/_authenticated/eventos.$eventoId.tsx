import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
  ArrowLeft,
  ArrowRight,
  Ban,
  Check,
  Copy,
  Plus,
  Radio,
  RefreshCw,
  UserPlus,
  Users,
} from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useEffect, useState } from "react";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { supabase } from "@/integrations/supabase/client";
import {
  calcularStatusSugeridoEvento,
  dataHora,
  ehEtapaFinalizacao,
  moeda,
  ORDEM_STATUS_EVENTO,
  podeCancelar,
  proximoStatus,
  ROTULO_STATUS_EVENTO,
  ROTULO_TIPO_VALOR,
  statusAnterior,
  validarTransicao,
  type StatusEvento,
  type TipoValor,
} from "@/lib/dominio";
import { parseValorPositivo } from "@/lib/moeda";
import { rotacionarQrEvento } from "@/lib/operacao.functions";
import { sincronizarPontoEvento } from "@/lib/ponto.functions";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_authenticated/eventos/$eventoId")({
  head: () => ({
    meta: [
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
      { title: "Evento — Já" },
      {
        name: "description",
        content:
          "Equipe, escala, confirmações, QR Code de ponto e avanço do ciclo do evento na sua agência.",
      },
      { property: "og:title", content: "Evento — Já" },
      {
        property: "og:description",
        content: "Gerencie equipe, escala e o ciclo do evento.",
      },
    ],
  }),
  component: DetalheEvento,
});

function useEvento(eventoId: string) {
  return useQuery({
    queryKey: ["evento", eventoId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("eventos")
        .select("*, clientes(nome)")
        .eq("id", eventoId)
        .maybeSingle();
      if (error) throw error;
      if (!data) throw new Error("Evento não encontrado.");
      return data;
    },
  });
}

function useEquipes(eventoId: string) {
  return useQuery({
    queryKey: ["equipes", eventoId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("equipes")
        .select("*, usuarios(nome), escalas(*, freelancers(id, nome, funcao, chave_pix))")
        .eq("evento_id", eventoId)
        .order("criado_em");
      if (error) throw error;
      return data;
    },
  });
}

function Stepper({
  atual,
  onMudarStatus,
  carregando,
}: {
  atual: StatusEvento;
  onMudarStatus?: (novo: StatusEvento) => void;
  carregando?: boolean;
}) {
  if (atual === "cancelado") {
    return (
      <p className="text-xs text-muted-foreground">
        Este evento foi cancelado e não permite avanço de etapas.
      </p>
    );
  }

  const idx = ORDEM_STATUS_EVENTO.indexOf(atual);

  return (
    <div className="space-y-3 w-full">
      <div className="flex flex-wrap items-center gap-1.5">
        {ORDEM_STATUS_EVENTO.map((s, i) => {
          const ehAtivo = i === idx;
          const ehPassado = i < idx;
          const ehFinalizacao = ehEtapaFinalizacao(s);

          return (
            <button
              key={s}
              type="button"
              disabled={carregando}
              onClick={() => {
                if (onMudarStatus && s !== atual) {
                  onMudarStatus(s);
                }
              }}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer disabled:cursor-not-allowed select-none whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary",
                ehAtivo && "bg-primary text-primary-foreground font-semibold",
                ehPassado && "bg-muted/70 text-foreground border border-border hover:bg-muted",
                !ehAtivo &&
                  !ehPassado &&
                  ehFinalizacao &&
                  "border border-dashed border-primary/40 bg-background text-foreground/80 hover:bg-primary/5 hover:text-primary",
                !ehAtivo &&
                  !ehPassado &&
                  !ehFinalizacao &&
                  "border border-border bg-background text-muted-foreground hover:bg-muted/50 hover:text-foreground",
              )}
              title={
                ehAtivo
                  ? `Etapa atual: ${ROTULO_STATUS_EVENTO[s]}`
                  : `Mudar etapa para ${ROTULO_STATUS_EVENTO[s]}`
              }
            >
              {ehPassado ? (
                <Check className="size-3 text-emerald-600 shrink-0" aria-hidden="true" />
              ) : (
                <span
                  className={cn(
                    "font-mono text-[10px] tabular-nums",
                    ehAtivo ? "text-primary-foreground/80" : "text-muted-foreground",
                  )}
                >
                  {String(i + 1).padStart(2, "0")}
                </span>
              )}
              <span>{ROTULO_STATUS_EVENTO[s]}</span>
            </button>
          );
        })}
      </div>

      <p className="text-[11px] leading-relaxed text-muted-foreground">
        <span className="font-medium text-foreground">Fluxo automático:</span> Planejamento → Escala
        → Confirmações → Pronto → Em execução
        <span className="mx-2 text-border">|</span>
        <span className="font-medium text-foreground">Finalização manual:</span> Fechamento →
        Pagamento → Concluído
      </p>
    </div>
  );
}

function FormEquipe({
  eventoId,
  eventoStatus,
  onFechar,
}: {
  eventoId: string;
  eventoStatus: StatusEvento;
  onFechar: () => void;
}) {
  const queryClient = useQueryClient();
  const [nome, setNome] = useState("");
  const [supervisorId, setSupervisorId] = useState("");

  const usuarios = useQuery({
    queryKey: ["usuarios"],
    queryFn: async () => {
      const { data, error } = await supabase.from("usuarios").select("id, nome").order("nome");
      if (error) throw error;
      return data;
    },
  });

  const criar = useMutation({
    mutationFn: async () => {
      const { error } = await supabase.from("equipes").insert({
        evento_id: eventoId,
        nome: nome.trim(),
        supervisor_id: supervisorId || null,
      });
      if (error) throw error;

      if (eventoStatus === "planejamento") {
        await supabase.from("eventos").update({ status: "escala" }).eq("id", eventoId);
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["equipes", eventoId] });
      queryClient.invalidateQueries({ queryKey: ["evento", eventoId] });
      queryClient.invalidateQueries({ queryKey: ["eventos"] });
      toast.success(
        eventoStatus === "planejamento"
          ? "Equipe criada! O evento avançou automaticamente para 'Escala'."
          : "Equipe criada com sucesso.",
      );
      onFechar();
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
        <Label htmlFor="q-nome" className="text-xs font-medium text-foreground">
          Nome da equipe
        </Label>
        <Input
          id="q-nome"
          required
          placeholder="Bar, recepção, montagem…"
          value={nome}
          onChange={(e) => setNome(e.target.value)}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="q-sup" className="text-xs font-medium text-foreground">
          Supervisor
        </Label>
        <Select value={supervisorId} onValueChange={setSupervisorId}>
          <SelectTrigger id="q-sup">
            <SelectValue placeholder="Sem supervisor" />
          </SelectTrigger>
          <SelectContent>
            {(usuarios.data ?? []).map((u) => (
              <SelectItem key={u.id} value={u.id}>
                {u.nome}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <DialogFooter className="pt-2">
        <Button type="button" variant="outline" onClick={onFechar}>
          Cancelar
        </Button>
        <Button type="submit" disabled={criar.isPending}>
          {criar.isPending ? "Criando..." : "Criar equipe"}
        </Button>
      </DialogFooter>
    </form>
  );
}

function FormEscala({
  eventoId,
  equipeId,
  eventoStatus,
  substituindo,
  onFechar,
}: {
  eventoId: string;
  equipeId: string;
  eventoStatus: StatusEvento;
  substituindo?: { id: string; valor: number; tipo: TipoValor };
  onFechar: () => void;
}) {
  const queryClient = useQueryClient();
  const [freelancerId, setFreelancerId] = useState("");
  const [valor, setValor] = useState(String(substituindo?.valor ?? ""));
  const [tipo, setTipo] = useState<TipoValor>(substituindo?.tipo ?? "diaria");

  const freelancers = useQuery({
    queryKey: ["freelancers"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("freelancers")
        .select("*")
        .eq("ativo", true)
        .order("nome");
      if (error) throw error;
      return data;
    },
  });

  const salvar = useMutation({
    mutationFn: async () => {
      const valorNumerico = parseValorPositivo(valor);
      const { data, error } = await supabase
        .from("escalas")
        .insert({
          equipe_id: equipeId,
          freelancer_id: freelancerId,
          valor_combinado: valorNumerico,
          tipo_valor: tipo,
          status: "convidado",
          convite_enviado_em: new Date().toISOString(),
        })
        .select("id")
        .single();
      if (error) throw error;

      if (substituindo) {
        const { error: erro2 } = await supabase
          .from("escalas")
          .update({ status: "substituido", substituido_por_id: data.id })
          .eq("id", substituindo.id);
        if (erro2) throw erro2;
      }

      if (["planejamento", "escala"].includes(eventoStatus)) {
        await supabase.from("eventos").update({ status: "confirmacoes" }).eq("id", eventoId);
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["equipes", eventoId] });
      queryClient.invalidateQueries({ queryKey: ["evento", eventoId] });
      queryClient.invalidateQueries({ queryKey: ["eventos"] });
      toast.success(
        substituindo
          ? "Substituição registrada."
          : ["planejamento", "escala"].includes(eventoStatus)
            ? "Convite enviado! O evento avançou automaticamente para 'Confirmações'."
            : "Convite enviado.",
      );
      onFechar();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!freelancerId) {
          toast.error("Escolha o freelancer.");
          return;
        }
        salvar.mutate();
      }}
      className="space-y-4 pt-1"
    >
      <div className="space-y-1.5">
        <Label htmlFor="es-free" className="text-xs font-medium text-foreground">
          Freelancer
        </Label>
        <Select value={freelancerId} onValueChange={setFreelancerId}>
          <SelectTrigger id="es-free">
            <SelectValue placeholder="Escolher freelancer" />
          </SelectTrigger>
          <SelectContent>
            {(freelancers.data ?? []).map((f) => (
              <SelectItem key={f.id} value={f.id}>
                {f.nome}
                {f.funcao ? ` — ${f.funcao}` : ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="es-valor" className="text-xs font-medium text-foreground">
            Valor combinado (R$)
          </Label>
          <Input
            id="es-valor"
            required
            inputMode="decimal"
            placeholder="0,00"
            value={valor}
            onChange={(e) => setValor(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="es-tipo" className="text-xs font-medium text-foreground">
            Tipo
          </Label>
          <Select value={tipo} onValueChange={(v) => setTipo(v as TipoValor)}>
            <SelectTrigger id="es-tipo">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="diaria">Diária</SelectItem>
              <SelectItem value="hora">Por hora</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>
      <DialogFooter className="pt-2">
        <Button type="button" variant="outline" onClick={onFechar}>
          Cancelar
        </Button>
        <Button type="submit" disabled={salvar.isPending}>
          {salvar.isPending ? "Salvando..." : substituindo ? "Substituir" : "Escalar"}
        </Button>
      </DialogFooter>
    </form>
  );
}

function DetalheEvento() {
  const { eventoId } = Route.useParams();
  const queryClient = useQueryClient();
  const evento = useEvento(eventoId);
  const equipes = useEquipes(eventoId);
  const [novaEquipe, setNovaEquipe] = useState(false);
  const [escalando, setEscalando] = useState<string | null>(null);
  const [substituindo, setSubstituindo] = useState<{
    equipeId: string;
    id: string;
    valor: number;
    tipo: TipoValor;
  } | null>(null);
  const rotacionarFn = useServerFn(rotacionarQrEvento);
  const sincronizarFn = useServerFn(sincronizarPontoEvento);

  const sincronizacaoPonto = useQuery({
    queryKey: ["sincronizar-ponto", eventoId],
    queryFn: () => sincronizarFn({ data: { eventoId } }),
    staleTime: 60_000,
  });

  const mudarStatus = useMutation({
    mutationFn: async ({ novo, manual = true }: { novo: StatusEvento; manual?: boolean }) => {
      const atual = evento.data!.status;
      const erro = validarTransicao(atual, novo, { permitirManual: manual });
      if (erro) throw new Error(erro);
      const { error } = await supabase.from("eventos").update({ status: novo }).eq("id", eventoId);
      if (error) throw error;
    },
    onSuccess: (_, vars) => {
      queryClient.invalidateQueries({ queryKey: ["evento", eventoId] });
      queryClient.invalidateQueries({ queryKey: ["eventos"] });
      toast.success(`Etapa atualizada para "${ROTULO_STATUS_EVENTO[vars.novo]}".`);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const mudarEscala = useMutation({
    mutationFn: async ({ id, status }: { id: string; status: "confirmado" | "recusado" }) => {
      const { error } = await supabase
        .from("escalas")
        .update({
          status,
          confirmado_em: status === "confirmado" ? new Date().toISOString() : null,
        })
        .eq("id", id);
      if (error) throw error;
    },
    onSuccess: async () => {
      queryClient.invalidateQueries({ queryKey: ["equipes", eventoId] });
      if (evento.data?.status === "confirmacoes" && equipes.data) {
        const todas = equipes.data.flatMap((q) => q.escalas ?? []);
        const total = todas.length;
        const confirmadas = todas.filter((x) => x.status === "confirmado").length;
        if (total > 0 && confirmadas + 1 >= total) {
          try {
            await supabase.from("eventos").update({ status: "pronto" }).eq("id", eventoId);
            queryClient.invalidateQueries({ queryKey: ["evento", eventoId] });
            queryClient.invalidateQueries({ queryKey: ["eventos"] });
            toast.success(
              "Todas as confirmações recebidas! Evento avançou automaticamente para 'Pronto'.",
            );
          } catch {
            // segue
          }
        }
      }
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const rotacionarQr = useMutation({
    mutationFn: () => rotacionarFn({ data: { eventoId } }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["evento", eventoId] });
      queryClient.invalidateQueries({ queryKey: ["painel"] });
      queryClient.invalidateQueries({ queryKey: ["sincronizar-ponto", eventoId] });
      queryClient.refetchQueries({ queryKey: ["evento", eventoId] });
      queryClient.refetchQueries({ queryKey: ["sincronizar-ponto", eventoId] });
      toast.success("Novo QR Code gerado e ativado por 12 horas.");
    },
    onError: (error: Error) => toast.error(error.message),
  });

  // Avaliação contínua de auto-avanço conforme dados da montagem e datas
  useEffect(() => {
    if (!evento.data || !equipes.data) return;
    const todasEscalas = equipes.data.flatMap((eq) => eq.escalas ?? []);
    const confirmadas = todasEscalas.filter((es) => es.status === "confirmado").length;
    const sugestao = calcularStatusSugeridoEvento({
      statusAtual: evento.data.status,
      totalEquipes: equipes.data.length,
      totalEscalas: todasEscalas.length,
      escalasConfirmadas: confirmadas,
      dataInicioIso: evento.data.data_inicio,
      dataFimIso: evento.data.data_fim,
    });

    if (sugestao.mudou) {
      void supabase
        .from("eventos")
        .update({ status: sugestao.statusSugerido })
        .eq("id", eventoId)
        .then(({ error }) => {
          if (!error) {
            queryClient.invalidateQueries({ queryKey: ["evento", eventoId] });
            queryClient.invalidateQueries({ queryKey: ["eventos"] });
            toast.info(
              `Status avançou automaticamente para "${ROTULO_STATUS_EVENTO[sugestao.statusSugerido]}" (${sugestao.motivo})`,
            );
          }
        });
    }
  }, [evento.data, equipes.data, eventoId, queryClient]);

  if (evento.isPending) {
    return (
      <AppShell titulo="Evento">
        <LoadingBloco linhas={5} />
      </AppShell>
    );
  }
  if (evento.isError) {
    return (
      <AppShell titulo="Evento">
        <ErrorState error={evento.error} onRetry={() => evento.refetch()} />
      </AppShell>
    );
  }

  const e = evento.data;
  const proximo = proximoStatus(e.status);
  const anterior = statusAnterior(e.status);
  const tokenAtivo = e.qr_code_token || sincronizacaoPonto.data?.signedToken;
  const urlPonto =
    typeof window !== "undefined" ? `${window.location.origin}/ponto/${tokenAtivo}` : "";

  const listaEquipes = equipes.data ?? [];
  const todasEscalas = listaEquipes.flatMap((q) => q.escalas ?? []);
  const totalConfirmados = todasEscalas.filter((es) => es.status === "confirmado").length;
  const totalAtivos = todasEscalas.filter(
    (es) => es.status !== "substituido" && es.status !== "recusado",
  ).length;

  return (
    <AppShell
      titulo={e.nome}
      descricao={`${dataHora(e.data_inicio)}${e.local ? ` · ${e.local}` : ""}${
        e.clientes?.nome ? ` · ${e.clientes.nome}` : ""
      }`}
      acoes={
        <div className="flex flex-wrap items-center gap-2">
          {anterior ? (
            <Button
              size="sm"
              variant="outline"
              className="h-9 px-3 text-xs whitespace-nowrap"
              disabled={mudarStatus.isPending}
              onClick={() => mudarStatus.mutate({ novo: anterior, manual: true })}
            >
              <ArrowLeft className="size-3.5" aria-hidden="true" />
              <span>Voltar para {ROTULO_STATUS_EVENTO[anterior]}</span>
            </Button>
          ) : null}

          {proximo ? (
            <Button
              size="sm"
              className="h-9 px-3.5 text-xs font-semibold whitespace-nowrap"
              disabled={mudarStatus.isPending}
              onClick={() => mudarStatus.mutate({ novo: proximo, manual: true })}
            >
              <span>Avançar para {ROTULO_STATUS_EVENTO[proximo]}</span>
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </Button>
          ) : null}

          {podeCancelar(e.status) ? (
            <Button
              size="sm"
              variant="outline"
              className="h-9 px-3 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive whitespace-nowrap"
              disabled={mudarStatus.isPending}
              onClick={() => mudarStatus.mutate({ novo: "cancelado", manual: true })}
            >
              <Ban className="size-3.5" aria-hidden="true" />
              <span>Cancelar</span>
            </Button>
          ) : null}
        </div>
      }
    >
      <div className="space-y-6">
        {/* Linha do tempo do ciclo do evento */}
        <section className="rounded-xl border border-border bg-card p-4 sm:p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/80 pb-3.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <StatusBadge status={e.status} />
              <span className="text-xs text-muted-foreground">
                {ehEtapaFinalizacao(e.status)
                  ? "Etapa de finalização sob controle manual"
                  : "Avanço automático conforme montagem e data do evento"}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
              <span className="inline-flex items-center gap-1.5">
                <Users className="size-3.5 text-muted-foreground/80" aria-hidden="true" />
                <strong className="font-semibold text-foreground">
                  {listaEquipes.length}
                </strong>{" "}
                {listaEquipes.length === 1 ? "equipe" : "equipes"}
              </span>
              <span>
                <strong className="font-semibold text-foreground">{totalConfirmados}</strong> de{" "}
                <strong className="font-semibold text-foreground">{totalAtivos}</strong> confirmados
              </span>
            </div>
          </div>

          <Stepper
            atual={e.status}
            onMudarStatus={(novo) => mudarStatus.mutate({ novo, manual: true })}
            carregando={mudarStatus.isPending}
          />
        </section>

        {/* Abas operacionais: Equipes e QR Code */}
        <Tabs defaultValue="equipes" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <TabsList>
              <TabsTrigger value="equipes">
                Equipes e escala
                {totalAtivos > 0 ? (
                  <span className="ml-1.5 font-mono text-[11px] tabular-nums text-muted-foreground">
                    ({totalAtivos})
                  </span>
                ) : null}
              </TabsTrigger>
              <TabsTrigger value="ponto">QR Code de ponto</TabsTrigger>
            </TabsList>

            <div className="flex items-center gap-2">
              <Button
                asChild
                size="sm"
                variant="outline"
                className="h-9 px-3 text-xs whitespace-nowrap"
              >
                <Link to="/operacao/$eventoId" params={{ eventoId }}>
                  <Radio className="size-3.5 text-primary" aria-hidden="true" />
                  <span>Painel de operação</span>
                </Link>
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="h-9 px-3 text-xs whitespace-nowrap"
                onClick={() => setNovaEquipe(true)}
              >
                <Plus className="size-3.5" aria-hidden="true" />
                <span>Nova equipe</span>
              </Button>
            </div>
          </div>

          <TabsContent value="equipes" className="space-y-4 mt-0">
            {equipes.isPending ? (
              <LoadingBloco />
            ) : equipes.isError ? (
              <ErrorState error={equipes.error} onRetry={() => equipes.refetch()} />
            ) : listaEquipes.length === 0 ? (
              <div className="rounded-xl border border-border bg-card p-6 sm:p-8">
                <EmptyState
                  titulo="Nenhuma equipe cadastrada"
                  descricao="Crie uma equipe para organizar supervisores e escalar os freelancers deste evento."
                  acao={
                    <Button size="sm" onClick={() => setNovaEquipe(true)}>
                      <Plus className="size-3.5" aria-hidden="true" />
                      <span>Criar primeira equipe</span>
                    </Button>
                  }
                />
              </div>
            ) : (
              listaEquipes.map((q) => {
                const confirmadosEquipe = q.escalas.filter(
                  (es) => es.status === "confirmado",
                ).length;
                const ativosEquipe = q.escalas.filter(
                  (es) => es.status !== "substituido" && es.status !== "recusado",
                ).length;

                return (
                  <section
                    key={q.id}
                    className="rounded-xl border border-border bg-card overflow-hidden"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3.5 sm:px-5">
                      <div>
                        <h2 className="font-display text-sm font-semibold text-foreground">
                          {q.nome}
                        </h2>
                        <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                          Supervisor: {q.usuarios?.nome ?? "não definido"} · {confirmadosEquipe} de{" "}
                          {ativosEquipe} confirmados
                        </p>
                      </div>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 px-3 text-xs whitespace-nowrap"
                        onClick={() => setEscalando(q.id)}
                      >
                        <UserPlus className="size-3.5" aria-hidden="true" />
                        <span>Escalar</span>
                      </Button>
                    </div>

                    {q.escalas.length === 0 ? (
                      <p className="px-5 py-8 text-center text-xs text-muted-foreground">
                        Ninguém escalado nesta equipe ainda. Clique em Escalar para convidar um
                        colaborador.
                      </p>
                    ) : (
                      <>
                        {/* Mobile: linhas limpas */}
                        <ul className="sm:hidden divide-y divide-border/70">
                          {q.escalas.map((es) => (
                            <li key={es.id} className="p-4 space-y-2.5">
                              <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                  <p className="truncate text-sm font-semibold text-foreground">
                                    {es.freelancers?.nome}
                                  </p>
                                  <p className="truncate text-xs text-muted-foreground">
                                    {es.freelancers?.funcao ? `${es.freelancers.funcao} · ` : ""}
                                    <span className="font-mono tabular-nums">
                                      {moeda(es.valor_combinado)}
                                    </span>{" "}
                                    ({ROTULO_TIPO_VALOR[es.tipo_valor]})
                                  </p>
                                </div>
                                <StatusBadge status={es.status} />
                              </div>

                              {es.status === "convidado" || es.status === "recusado" ? (
                                <div className="flex items-center justify-end gap-2 pt-1">
                                  {es.status === "convidado" ? (
                                    <>
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        className="h-9 px-3 text-xs"
                                        disabled={mudarEscala.isPending}
                                        onClick={() =>
                                          mudarEscala.mutate({ id: es.id, status: "confirmado" })
                                        }
                                      >
                                        Confirmar
                                      </Button>
                                      <Button
                                        size="sm"
                                        variant="ghost"
                                        className="h-9 px-3 text-xs text-muted-foreground hover:text-destructive"
                                        disabled={mudarEscala.isPending}
                                        onClick={() =>
                                          mudarEscala.mutate({ id: es.id, status: "recusado" })
                                        }
                                      >
                                        Recusar
                                      </Button>
                                    </>
                                  ) : null}
                                  {es.status === "recusado" ? (
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      className="h-9 px-3 text-xs"
                                      onClick={() =>
                                        setSubstituindo({
                                          equipeId: q.id,
                                          id: es.id,
                                          valor: Number(es.valor_combinado),
                                          tipo: es.tipo_valor,
                                        })
                                      }
                                    >
                                      Substituir
                                    </Button>
                                  ) : null}
                                </div>
                              ) : null}
                            </li>
                          ))}
                        </ul>

                        {/* Desktop: tabela estruturada */}
                        <div className="hidden sm:block overflow-x-auto">
                          <table className="w-full text-left text-xs">
                            <thead className="border-b border-border bg-muted/30 text-xs font-medium text-muted-foreground">
                              <tr>
                                <th className="px-5 py-2.5 font-medium">Colaborador</th>
                                <th className="px-3 py-2.5 font-medium">Função</th>
                                <th className="px-3 py-2.5 font-medium">Acordo</th>
                                <th className="px-3 py-2.5 font-medium">Status</th>
                                <th className="px-5 py-2.5 text-right font-medium">Ações</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-border/70">
                              {q.escalas.map((es) => (
                                <tr key={es.id} className="transition-colors hover:bg-muted/35">
                                  <td className="px-5 py-3 font-medium text-foreground">
                                    {es.freelancers?.nome}
                                  </td>
                                  <td className="px-3 py-3 text-muted-foreground">
                                    {es.freelancers?.funcao || "—"}
                                  </td>
                                  <td className="px-3 py-3 whitespace-nowrap">
                                    <span className="font-mono font-semibold text-foreground tabular-nums">
                                      {moeda(es.valor_combinado)}
                                    </span>
                                    <span className="ml-1.5 text-muted-foreground">
                                      {ROTULO_TIPO_VALOR[es.tipo_valor]}
                                    </span>
                                  </td>
                                  <td className="px-3 py-3 whitespace-nowrap">
                                    <StatusBadge status={es.status} />
                                  </td>
                                  <td className="px-5 py-3 text-right whitespace-nowrap">
                                    <div className="inline-flex items-center justify-end gap-1.5">
                                      {es.status === "convidado" ? (
                                        <>
                                          <Button
                                            size="sm"
                                            variant="outline"
                                            className="h-8 px-2.5 text-xs"
                                            disabled={mudarEscala.isPending}
                                            onClick={() =>
                                              mudarEscala.mutate({
                                                id: es.id,
                                                status: "confirmado",
                                              })
                                            }
                                          >
                                            Confirmar
                                          </Button>
                                          <Button
                                            size="sm"
                                            variant="ghost"
                                            className="h-8 px-2.5 text-xs text-muted-foreground hover:text-destructive"
                                            disabled={mudarEscala.isPending}
                                            onClick={() =>
                                              mudarEscala.mutate({
                                                id: es.id,
                                                status: "recusado",
                                              })
                                            }
                                          >
                                            Recusar
                                          </Button>
                                        </>
                                      ) : null}
                                      {es.status === "recusado" ? (
                                        <Button
                                          size="sm"
                                          variant="outline"
                                          className="h-8 px-2.5 text-xs"
                                          onClick={() =>
                                            setSubstituindo({
                                              equipeId: q.id,
                                              id: es.id,
                                              valor: Number(es.valor_combinado),
                                              tipo: es.tipo_valor,
                                            })
                                          }
                                        >
                                          Substituir
                                        </Button>
                                      ) : null}
                                      {es.status !== "convidado" && es.status !== "recusado" ? (
                                        <span className="text-muted-foreground">—</span>
                                      ) : null}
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
                );
              })
            )}
          </TabsContent>

          <TabsContent value="ponto" className="mt-0">
            <section className="rounded-xl border border-border bg-card p-5 sm:p-6">
              <div className="grid gap-6 md:grid-cols-[196px_1fr] items-start">
                <div className="flex flex-col items-center justify-center rounded-xl border border-border bg-white p-3.5">
                  {urlPonto ? (
                    <QRCodeSVG value={urlPonto} size={164} />
                  ) : (
                    <div className="size-[164px] rounded-lg bg-muted/50" />
                  )}
                </div>

                <div className="min-w-0 space-y-4">
                  <div>
                    <h2 className="font-display text-base font-semibold text-foreground">
                      QR Code de ponto deste evento
                    </h2>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      A equipe registra entrada, intervalo e saída lendo este código, informando o
                      CPF e enviando uma selfie auditável para conferência do supervisor.
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <p className="text-[11px] font-medium text-muted-foreground">
                      Link público de registro
                    </p>
                    <div className="rounded-lg border border-border bg-muted/35 px-3 py-2 font-mono text-xs text-foreground break-all select-all">
                      {urlPonto}
                    </div>
                    {e.qr_code_expira_em ? (
                      <p className="text-xs text-muted-foreground tabular-nums">
                        Válido até{" "}
                        <span className="font-mono text-foreground">
                          {dataHora(e.qr_code_expira_em)}
                        </span>
                        .
                      </p>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-9 px-3 text-xs whitespace-nowrap"
                      onClick={() => {
                        navigator.clipboard.writeText(urlPonto);
                        toast.success("Link copiado.");
                      }}
                    >
                      <Copy className="size-3.5" aria-hidden="true" />
                      <span>Copiar link</span>
                    </Button>
                    <Button
                      asChild
                      size="sm"
                      variant="outline"
                      className="h-9 px-3 text-xs whitespace-nowrap"
                    >
                      <Link to="/operacao/$eventoId" params={{ eventoId }}>
                        <Radio className="size-3.5 text-primary" aria-hidden="true" />
                        <span>Painel de operação</span>
                      </Link>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-9 px-3 text-xs whitespace-nowrap"
                      disabled={rotacionarQr.isPending}
                      onClick={() => rotacionarQr.mutate()}
                    >
                      <RefreshCw
                        className={cn("size-3.5", rotacionarQr.isPending && "animate-spin")}
                        aria-hidden="true"
                      />
                      <span>{rotacionarQr.isPending ? "Gerando..." : "Trocar QR"}</span>
                    </Button>
                  </div>

                  {typeof window !== "undefined" &&
                  (window.location.hostname === "localhost" ||
                    window.location.hostname === "127.0.0.1") ? (
                    <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-200">
                      <p className="font-semibold">Aviso de teste local (localhost)</p>
                      <p className="mt-0.5 leading-relaxed">
                        Você está no computador em <code>localhost</code>. Para escanear o QR Code
                        no celular, acesse este painel pelo IP da sua rede (ex:{" "}
                        <code>http://192.168.x.x:3000</code>) ou pelo link público da sua publicação
                        na Vercel.
                      </p>
                    </div>
                  ) : null}
                </div>
              </div>
            </section>
          </TabsContent>
        </Tabs>
      </div>

      <Dialog open={novaEquipe} onOpenChange={setNovaEquipe}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-display">Nova equipe</DialogTitle>
          </DialogHeader>
          <FormEquipe
            eventoId={eventoId}
            eventoStatus={e.status}
            onFechar={() => setNovaEquipe(false)}
          />
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(escalando)} onOpenChange={(o) => !o && setEscalando(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-display">Escalar freelancer</DialogTitle>
          </DialogHeader>
          {escalando ? (
            <FormEscala
              eventoId={eventoId}
              equipeId={escalando}
              eventoStatus={e.status}
              onFechar={() => setEscalando(null)}
            />
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(substituindo)} onOpenChange={(o) => !o && setSubstituindo(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-display">Substituir freelancer</DialogTitle>
          </DialogHeader>
          {substituindo ? (
            <FormEscala
              eventoId={eventoId}
              equipeId={substituindo.equipeId}
              eventoStatus={e.status}
              substituindo={substituindo}
              onFechar={() => setSubstituindo(null)}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}
