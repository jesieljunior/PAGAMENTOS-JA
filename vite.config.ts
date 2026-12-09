// @lovable.dev/vite-tanstack-config already includes the following — do NOT add them manually
// or the app will break with duplicate plugins:
//   - TanStack devtools (dev-only, first), tanstackStart, viteReact, tailwindcss, tsConfigPaths,
//     nitro (build-only using cloudflare as a default target), VITE_* env injection, @ path alias,
//     React/TanStack dedupe, error logger plugins, and sandbox detection (port/host/strictPort).
// You can pass additional config via defineConfig({ vite: { ... }, etc... }) if needed.
import path from "node:path";
import type { Plugin } from "vite";
import { defineConfig } from "@lovable.dev/vite-tanstack-config";

/**
 * Workaround dev-only para @tanstack/start-plugin-core em cold-start:
 * quando o navegador mantém uma aba aberta entre reinícios do Vite dev server
 * e dispara /_serverFn/<id> antes de qualquer SSR carregar o módulo, o validador
 * interno consulta `transformRequest(absPath + '?server-fn-module-lookup')`, que
 * não executa o compilador de `createServerFn` e falha com "Invalid server function ID".
 * Pré-transformar o arquivo fonte no ambiente SSR antes do handler garante o
 * registro legítimo em `serverFnsById` mantendo a validação do TanStack Start intacta.
 */
function tanstackDevServerFnColdStartPlugin(): Plugin {
  return {
    name: "ja:tanstack-dev-serverfn-cold-start",
    apply: "serve",
    configureServer(server) {
      const srcRoot = path.resolve(server.config.root, "src");

      server.middlewares.use((req, _res, next) => {
        const url = req.url ?? "";
        const match = /^\/_serverFn\/([A-Za-z0-9_-]+)/.exec(url);
        if (!match?.[1]) {
          next();
          return;
        }

        let cleanPath: string | null = null;
        try {
          const decoded = JSON.parse(Buffer.from(match[1], "base64url").toString("utf8")) as {
            file?: unknown;
          };
          if (typeof decoded.file === "string") {
            const withoutQuery = decoded.file.split("?")[0] ?? "";
            if (
              withoutQuery.startsWith("/src/") &&
              !withoutQuery.includes("..") &&
              !withoutQuery.includes("\0") &&
              /\.(ts|tsx)$/.test(withoutQuery)
            ) {
              const abs = path.resolve(server.config.root, withoutQuery.slice(1));
              if (abs.startsWith(srcRoot + path.sep)) {
                cleanPath = withoutQuery;
              }
            }
          }
        } catch {
          cleanPath = null;
        }

        const ssrEnv = server.environments?.ssr;
        if (!cleanPath || !ssrEnv) {
          next();
          return;
        }

        void ssrEnv
          .transformRequest(cleanPath)
          .catch(() => undefined)
          .finally(() => next());
      });
    },
  };
}

export default defineConfig({
  plugins: [tanstackDevServerFnColdStartPlugin()],
  tanstackStart: {
    // Redirect TanStack Start's bundled server entry to src/server.ts (our SSR error wrapper).
    // nitro/vite builds from this
    server: { entry: "server" },
  },
  vite: {
    define: {
      "import.meta.env.VITE_SUPABASE_URL": JSON.stringify(
        process.env["VITE_SUPABASE_URL"] &&
          !process.env["VITE_SUPABASE_URL"].includes("your-project")
          ? process.env["VITE_SUPABASE_URL"]
          : "https://vqkpirqipvigyqxdanau.supabase.co",
      ),
      "import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY": JSON.stringify(
        process.env["VITE_SUPABASE_PUBLISHABLE_KEY"] &&
          !process.env["VITE_SUPABASE_PUBLISHABLE_KEY"].includes("...")
          ? process.env["VITE_SUPABASE_PUBLISHABLE_KEY"]
          : "sb_publishable_kSrIm2-vOW0quRfq-3KMRQ_s7sBRze9",
      ),
      "import.meta.env.VITE_SUPABASE_PROJECT_ID": JSON.stringify(
        process.env["VITE_SUPABASE_PROJECT_ID"] &&
          !process.env["VITE_SUPABASE_PROJECT_ID"].includes("your-project")
          ? process.env["VITE_SUPABASE_PROJECT_ID"]
          : "vqkpirqipvigyqxdanau",
      ),
    },
    server: {
      host: true,
      allowedHosts: true,
    },
    preview: {
      host: true,
      allowedHosts: true,
    },
    optimizeDeps: {
      exclude: ["@tanstack/start-server-core"],
    },
  },
});
