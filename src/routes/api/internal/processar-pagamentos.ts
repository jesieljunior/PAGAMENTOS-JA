import { createFileRoute } from "@tanstack/react-router";
import { authenticateCronRequest } from "@/integrations/supabase/cron-auth";

export const Route = createFileRoute("/api/internal/processar-pagamentos")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const unauthorized = await authenticateCronRequest(request);
        if (unauthorized) return unauthorized;

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { processarPagamentosAgendados } = await import("@/lib/pagamentos.server");
        const resultado = await processarPagamentosAgendados(supabaseAdmin);
        return Response.json(resultado);
      },
    },
  },
});
