import { AlertTriangle, Inbox, RefreshCw } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

export function LoadingBloco({ linhas = 4, className }: { linhas?: number; className?: string }) {
  return (
    <div className={cn("space-y-3", className)} aria-busy="true">
      {Array.from({ length: linhas }).map((_, i) => (
        <Skeleton key={i} className="h-11 w-full rounded-xl" />
      ))}
    </div>
  );
}

export function EmptyState({
  titulo,
  descricao,
  acao,
}: {
  titulo: string;
  descricao?: string;
  acao?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-muted/25 px-6 py-12 text-center">
      <div className="flex size-11 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground mb-3.5">
        <Inbox className="size-5" aria-hidden="true" />
      </div>
      <p className="font-display text-sm font-semibold text-foreground">{titulo}</p>
      {descricao ? (
        <p className="mt-1.5 max-w-sm text-xs leading-relaxed text-muted-foreground">{descricao}</p>
      ) : null}
      {acao ? <div className="mt-5">{acao}</div> : null}
    </div>
  );
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div role="alert" className="rounded-xl border border-destructive/25 bg-destructive/5 p-5">
      <div className="flex items-start gap-3.5">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-destructive/10 text-destructive">
          <AlertTriangle className="size-4" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="font-display text-sm font-semibold text-foreground">
            Não foi possível carregar
          </p>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            {error instanceof Error ? error.message : "Erro inesperado."}
          </p>
          {onRetry ? (
            <Button size="sm" variant="outline" className="mt-3.5 gap-1.5" onClick={onRetry}>
              <RefreshCw className="size-3.5" /> Tentar novamente
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
