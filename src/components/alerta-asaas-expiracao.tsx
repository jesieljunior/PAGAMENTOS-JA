import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { AlertCircle, AlertTriangle, CheckCircle2, ExternalLink, KeyRound } from "lucide-react";

import { obterStatusApiAsaas } from "@/lib/plataforma.functions";

export function AlertaAsaasExpiracao() {
  const consultarStatus = useServerFn(obterStatusApiAsaas);

  const q = useQuery({
    queryKey: ["admin", "asaas-status-expiracao"],
    queryFn: () => consultarStatus(),
    refetchInterval: 1000 * 60 * 30,
  });

  if (q.isPending || q.isError || !q.data) {
    return null;
  }

  const {
    configurada,
    ambiente,
    diasRestantes,
    chaveMascarada,
    expirada,
    alertaUrgente,
    alertaAtencao,
  } = q.data;

  const urlAsaas =
    ambiente === "producao"
      ? "https://www.asaas.com/configuracoes/integracoes"
      : "https://sandbox.asaas.com/configuracoes/integracoes";

  let containerClass = "border-border bg-card text-foreground";
  let statusTextClass = "text-emerald-700";
  let iconWrapClass = "bg-muted text-foreground";
  let Icone = CheckCircle2;

  if (expirada) {
    containerClass = "border-red-200 bg-red-50/70 text-red-950";
    statusTextClass = "text-red-700";
    iconWrapClass = "bg-red-100 text-red-700";
    Icone = AlertCircle;
  } else if (alertaUrgente) {
    containerClass = "border-rose-200 bg-rose-50/70 text-rose-950";
    statusTextClass = "text-rose-700";
    iconWrapClass = "bg-rose-100 text-rose-700";
    Icone = AlertTriangle;
  } else if (alertaAtencao) {
    containerClass = "border-amber-200 bg-amber-50/70 text-amber-950";
    statusTextClass = "text-amber-800";
    iconWrapClass = "bg-amber-100 text-amber-800";
    Icone = AlertTriangle;
  }

  const statusRotulo = expirada
    ? "Chave expirada"
    : alertaUrgente
      ? `Expira em ${diasRestantes} dias (urgente)`
      : alertaAtencao
        ? `Expira em ${diasRestantes} dias`
        : `Válida (${diasRestantes} dias restantes)`;

  return (
    <section className={`mb-6 rounded-xl border p-4 sm:p-5 ${containerClass}`}>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 items-start gap-3">
          <div
            className={`mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg ${iconWrapClass}`}
          >
            <KeyRound className="size-4" />
          </div>
          <div className="min-w-0">
            <h3 className="font-display text-sm font-semibold tracking-tight sm:text-base">
              Monitoramento da API Asaas (Pix e cobranças)
            </h3>

            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
              <span className={`inline-flex items-center gap-1 font-medium ${statusTextClass}`}>
                <Icone className="size-3.5 shrink-0" />
                {statusRotulo}
              </span>
              <span aria-hidden="true" className="text-muted-foreground">
                ·
              </span>
              <span className="text-muted-foreground">
                {ambiente === "producao" ? "Ambiente de produção" : "Ambiente sandbox"}
              </span>
              {configurada && chaveMascarada ? (
                <>
                  <span aria-hidden="true" className="text-muted-foreground">
                    ·
                  </span>
                  <span className="font-mono text-muted-foreground">Chave: {chaveMascarada}</span>
                </>
              ) : null}
            </div>

            <p className="mt-2 text-xs leading-relaxed text-muted-foreground sm:text-sm">
              {expirada ? (
                <strong className="font-semibold text-red-700">
                  Atenção: a chave de API do Asaas expirou em 31/12 às 00:00. Os envios de Pix aos
                  colaboradores e a emissão de cobranças ficam paralisados até a inserção da nova
                  chave.
                </strong>
              ) : (
                <>
                  Esta chave de produção expira em{" "}
                  <strong className="font-semibold text-foreground">31/12 às 00:00</strong>. Gere
                  uma nova chave no painel do Asaas antes do prazo para manter a operação financeira
                  ativa.
                </>
              )}
            </p>
          </div>
        </div>

        <div className="shrink-0">
          <a
            href={urlAsaas}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border bg-card px-3.5 text-xs font-medium text-foreground whitespace-nowrap transition-colors hover:bg-muted"
          >
            <span>Gerar ou renovar chave</span>
            <ExternalLink className="size-3.5 shrink-0" />
          </a>
        </div>
      </div>
    </section>
  );
}
