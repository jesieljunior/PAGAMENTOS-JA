/**
 * Webhook público do Asaas.
 * Toda a validação, controle de lease atômico e liquidação transacional vive em
 * `@/lib/webhook-asaas.server`.
 */

import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/public/webhooks/asaas")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { processarWebhookAsaasRequest } = await import("@/lib/webhook-asaas.server");
        return processarWebhookAsaasRequest(request);
      },
    },
  },
});
