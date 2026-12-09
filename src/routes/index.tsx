import { createFileRoute, Link, redirect, useNavigate } from "@tanstack/react-router";
import { ArrowRight, ArrowUpRight } from "lucide-react";
import { useEffect, useState } from "react";

import { JaMascotScene, type MascotGestureMode } from "@/components/ja-mascot-scene";
import { LandingMobileApp } from "@/components/landing-mobile-app";
import { supabase } from "@/integrations/supabase/client";
import {
  detectarFluxoRecuperacaoUrl,
  RECOVERY_SESSION_FLAG,
  temCallbackAuthUrl,
} from "@/lib/auth-navigation";

export const Route = createFileRoute("/")({
  ssr: false,
  beforeLoad: async () => {
    if (typeof window !== "undefined") {
      const { search, hash } = window.location;
      if (temCallbackAuthUrl(search, hash)) {
        if (detectarFluxoRecuperacaoUrl(search, hash)) {
          window.sessionStorage.setItem(RECOVERY_SESSION_FLAG, "1");
        }
        window.location.replace(`/auth${search}${hash}`);
        await new Promise(() => {});
      }

      if (window.sessionStorage.getItem(RECOVERY_SESSION_FLAG) === "1") {
        throw redirect({ to: "/auth" });
      }
    }

    try {
      const { data } = await supabase.auth.getUser();
      if (data?.user) throw redirect({ to: "/painel" });
    } catch (e) {
      if (e && typeof e === "object" && "to" in e) throw e;
    }
  },
  head: () => ({
    meta: [
      { title: "Já — Plataforma Corporativa de Gestão Operacional e Pagamentos | Swali" },
      {
        name: "description",
        content:
          "Infraestrutura corporativa desenvolvida pela Swali Tecnologia para coordenação de equipes, auditoria de presença digital e fechamento financeiro integrado.",
      },
      {
        property: "og:title",
        content: "Já — Operações de campo, presença e pagamentos em um único sistema",
      },
      {
        property: "og:description",
        content:
          "Plataforma corporativa da Swali para planejamento de escalas, controle de presença auditável e liquidação financeira centralizada.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: Landing,
});

const CAMADAS_ARQUITETURA: Array<{
  indice: 0 | 1 | 2;
  numero: string;
  rotulo: string;
  titulo: string;
  resumoCurto: string;
  descricao: string;
}> = [
  {
    indice: 0,
    numero: "01",
    rotulo: "Operação",
    titulo: "Coordenação de Escalas e Equipes",
    resumoCurto: "Alocação de turnos, supervisão em campo e controle de cobertura.",
    descricao:
      "Estruture frentes operacionais, organize supervisores e acompanhe confirmações em tempo real sem depender de planilhas ou controles paralelos.",
  },
  {
    indice: 1,
    numero: "02",
    rotulo: "Presença",
    titulo: "Auditoria de Presença Digital",
    resumoCurto: "Registro móvel com QR Code dinâmico, geolocalização e evidência fotográfica.",
    descricao:
      "Validação de entrada e saída diretamente no local da operação com trilha auditável e conformidade estrutural à Portaria MTE 671/2021.",
  },
  {
    indice: 2,
    numero: "03",
    rotulo: "Tesouraria",
    titulo: "Fechamento e Liquidação Financeira",
    resumoCurto: "Apuração automática de jornadas aprovadas e repasse em lote via Pix.",
    descricao:
      "Consolidação líquida sem duplicidades, controle de saldo operacional e liquidação financeira com comprovante rastreável por operação.",
  },
];

const PILARES_INSTITUCIONAIS = [
  {
    titulo: "Portaria MTE 671/2021",
    subtitulo: "Registro digital com rastreabilidade operacional",
  },
  {
    titulo: "LGPD · Lei 13.709/18",
    subtitulo: "Governança, consentimento e retenção configurável",
  },
  {
    titulo: "Múltiplos Regimes",
    subtitulo: "Equipes efetivas (CLT) e prestadores sob demanda",
  },
  {
    titulo: "Conciliação Pix",
    subtitulo: "Fechamento contábil com liquidação auditada",
  },
];

function useIsMobileViewport(): boolean {
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 767px)").matches : false,
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mediaQuery = window.matchMedia("(max-width: 767px)");
    const handleChange = (event: MediaQueryListEvent) => setIsMobile(event.matches);
    setIsMobile(mediaQuery.matches);
    mediaQuery.addEventListener("change", handleChange);
    return () => mediaQuery.removeEventListener("change", handleChange);
  }, []);

  return isMobile;
}

function Landing() {
  const navigate = useNavigate();
  const isMobile = useIsMobileViewport();
  const [gestureMode, setGestureMode] = useState<MascotGestureMode>("auto");

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      if (data.session?.user) {
        navigate({ to: "/painel", replace: true });
      }
    });

    const { data: authListener } = supabase.auth.onAuthStateChange((event, session) => {
      if (session?.user && (event === "SIGNED_IN" || event === "INITIAL_SESSION")) {
        navigate({ to: "/painel", replace: true });
      }
    });

    return () => authListener.subscription.unsubscribe();
  }, [navigate]);

  const handleToggleMascotGesture = () => {
    setGestureMode((prev) => (prev === "thumbsUp" ? "wave" : "thumbsUp"));
  };

  if (isMobile) {
    return (
      <LandingMobileApp
        camadas={CAMADAS_ARQUITETURA}
        pilares={PILARES_INSTITUCIONAIS}
        gestureMode={gestureMode}
        onChangeGesture={setGestureMode}
        onToggleGesture={handleToggleMascotGesture}
      />
    );
  }

  return (
    <div className="min-h-screen bg-[#F7F8FA] text-[#0B1221] font-sans flex flex-col justify-between selection:bg-blue-100 selection:text-blue-950">
      <div>
        {/* Top Bar — Strict 3-Zone Contract */}
        <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-[#F7F8FA]/95">
          <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-8 px-6 lg:px-10">
            {/* Zone 1: Single-element display wordmark */}
            <Link
              to="/"
              className="font-display text-2xl font-extrabold tracking-tight text-[#0B1221] whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700 rounded-sm"
            >
              Já
            </Link>

            {/* Zone 2: Clean single-line navigation links */}
            <nav
              aria-label="Navegação principal"
              className="hidden md:flex items-center gap-8 text-sm font-medium text-slate-600"
            >
              <a
                href="#arquitetura"
                className="hover:text-[#0B1221] transition-colors whitespace-nowrap shrink-0"
              >
                Arquitetura
              </a>
              <a
                href="#capacidades"
                className="hover:text-[#0B1221] transition-colors whitespace-nowrap shrink-0"
              >
                Capacidades
              </a>
              <a
                href="#governanca"
                className="hover:text-[#0B1221] transition-colors whitespace-nowrap shrink-0"
              >
                Governança
              </a>
              <a
                href="https://www.swali.com.br/"
                target="_blank"
                rel="noreferrer"
                className="hover:text-[#0B1221] transition-colors whitespace-nowrap shrink-0"
              >
                Swali
              </a>
            </nav>

            {/* Zone 3: Single primary action */}
            <div className="shrink-0">
              <Link
                to="/auth"
                className="inline-flex h-10 items-center justify-center rounded-lg bg-[#0B1221] px-5 text-sm font-medium text-white transition-colors duration-150 hover:bg-[#1E293B] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700 focus-visible:ring-offset-2 whitespace-nowrap shrink-0"
              >
                Acessar plataforma
              </Link>
            </div>
          </div>
        </header>

        <main id="conteudo-principal">
          {/* Hero Section — Editorial Statement + Interactive 3D Architectural Centerpiece */}
          <section
            id="arquitetura"
            className="mx-auto max-w-7xl px-6 pt-12 pb-16 lg:px-10 lg:pt-16 lg:pb-24"
          >
            <div className="grid items-stretch gap-10 lg:grid-cols-12 lg:gap-12">
              {/* Left Column: Clean Institutional Copy (Zero Text Boxes) */}
              <div className="flex flex-col justify-center lg:col-span-6">
                <div className="flex items-center gap-2.5 text-xs font-medium tracking-wide text-slate-500">
                  <span className="text-[#1D4ED8] font-semibold">Swali Tecnologia</span>
                  <span aria-hidden="true">·</span>
                  <span>Infraestrutura Corporativa</span>
                </div>

                <h1 className="mt-6 font-display text-[clamp(2.25rem,4.1vw,3.65rem)] font-bold leading-[1.08] tracking-[-0.03em] text-[#0B1221] text-balance">
                  Operações de campo, presença e pagamentos em um único sistema.
                </h1>

                <p className="mt-6 max-w-xl text-base sm:text-lg leading-[1.65] text-slate-600">
                  A plataforma corporativa da Swali para organizações que exigem rigor no
                  planejamento de escalas, auditoria de jornadas e liquidação financeira com
                  segurança jurídica.
                </p>

                <div className="mt-10 flex flex-wrap items-center gap-6">
                  <Link
                    to="/auth"
                    className="inline-flex h-12 items-center justify-center gap-2.5 rounded-lg bg-[#1D4ED8] px-7 text-sm font-semibold text-white transition-colors duration-150 hover:bg-[#1E40AF] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700 focus-visible:ring-offset-2 whitespace-nowrap shrink-0"
                  >
                    <span>Acessar plataforma</span>
                    <ArrowRight className="size-4" aria-hidden="true" />
                  </Link>

                  <a
                    href="https://www.swali.com.br/"
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex h-12 items-center gap-1.5 text-sm font-medium text-slate-700 transition-colors hover:text-[#0B1221] underline-offset-4 hover:underline whitespace-nowrap shrink-0"
                  >
                    <span>Conhecer a Swali</span>
                    <ArrowUpRight className="size-4 text-slate-400" aria-hidden="true" />
                  </a>
                </div>
              </div>

              {/* Right Column: Interactive 3D Mascot Viewport */}
              <div className="flex flex-col justify-between lg:col-span-6">
                <div className="relative h-[380px] w-full sm:h-[450px] lg:h-[500px]">
                  <JaMascotScene
                    gestureMode={gestureMode}
                    onToggleGesture={handleToggleMascotGesture}
                  />
                </div>

                {/* Minimal Interactive Gesture Controls below the 3D viewport */}
                <div className="mt-2 border-t border-slate-200/80 pt-4">
                  <div
                    role="tablist"
                    aria-label="Gestos do mascote 3D"
                    className="flex flex-wrap items-center gap-1.5"
                  >
                    {(
                      [
                        { id: "auto", label: "Automático" },
                        { id: "wave", label: "Tchauzinho" },
                        { id: "thumbsUp", label: "Joia" },
                      ] as const
                    ).map((item) => {
                      const isSelected = gestureMode === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          role="tab"
                          aria-selected={isSelected}
                          onClick={() => setGestureMode(item.id)}
                          className={`h-9 rounded-md px-3.5 text-xs font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                            isSelected
                              ? "bg-[#0B1221] text-white"
                              : "text-slate-600 hover:bg-slate-200/60 hover:text-[#0B1221]"
                          }`}
                        >
                          {item.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>

            {/* Full-Width Institutional Spec Strip (Hairline Separated, Zero Box Clutter) */}
            <div className="mt-16 border-y border-slate-200/90 py-8 lg:mt-20">
              <div className="grid gap-8 sm:grid-cols-2 lg:grid-cols-4 lg:divide-x lg:divide-slate-200/90">
                {PILARES_INSTITUCIONAIS.map((item, idx) => (
                  <div key={item.titulo} className={idx > 0 ? "lg:pl-8" : undefined}>
                    <p className="font-display text-sm font-bold tracking-tight text-[#0B1221] tabular-nums">
                      {item.titulo}
                    </p>
                    <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                      {item.subtitulo}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          </section>

          {/* Capabilities Section — Open Editorial Index (Zero Cards-Within-Cards) */}
          <section id="capacidades" className="mx-auto max-w-7xl px-6 py-16 lg:px-10 lg:py-24">
            <div className="grid gap-12 lg:grid-cols-12 lg:gap-16">
              <div className="lg:col-span-4">
                <p className="text-xs font-semibold tracking-wide text-[#1D4ED8]">
                  Arquitetura de ponta a ponta
                </p>
                <h2 className="mt-3 font-display text-2xl sm:text-3xl font-bold tracking-tight text-[#0B1221] text-balance leading-[1.18]">
                  Um fluxo contínuo da alocação ao comprovante financeiro.
                </h2>
                <p className="mt-4 text-sm sm:text-base leading-relaxed text-slate-600">
                  Cada etapa alimenta a seguinte com dados auditáveis, eliminando retrabalho
                  administrativo e divergências no fechamento.
                </p>
              </div>

              <div className="divide-y divide-slate-200/90 border-t border-b border-slate-200/90 lg:col-span-8">
                {CAMADAS_ARQUITETURA.map((camada) => (
                  <div
                    key={camada.numero}
                    className="group grid gap-4 py-8 sm:grid-cols-12 sm:items-baseline transition-colors"
                  >
                    <div className="sm:col-span-2">
                      <span className="font-mono text-sm font-medium tabular-nums text-slate-400 transition-colors group-hover:text-[#1D4ED8]">
                        {camada.numero}.
                      </span>
                    </div>
                    <div className="sm:col-span-10">
                      <h3 className="font-display text-lg sm:text-xl font-semibold tracking-tight text-[#0B1221]">
                        {camada.titulo}
                      </h3>
                      <p className="mt-2.5 max-w-2xl text-sm sm:text-base leading-relaxed text-slate-600">
                        {camada.descricao}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </section>

          {/* Institutional Governance Band — Quiet Authority & Single CTA */}
          <section id="governanca" className="bg-[#0B1221] text-slate-100">
            <div className="mx-auto max-w-7xl px-6 py-20 lg:px-10 lg:py-24">
              <div className="grid items-end gap-12 lg:grid-cols-12">
                <div className="lg:col-span-7">
                  <p className="text-xs font-medium tracking-wide text-blue-400">
                    Governança Corporativa · Swali Tecnologia
                  </p>
                  <h2 className="mt-4 font-display text-2xl sm:text-4xl font-bold tracking-tight text-white text-balance leading-[1.15]">
                    Projetado para operações distribuídas com exigência de auditoria.
                  </h2>
                  <p className="mt-5 max-w-2xl text-base leading-relaxed text-slate-300">
                    Controle centralizado para organizações com equipes efetivas e prestadores
                    temporários, com isolamento completo por empresa, registro imutável de ações
                    críticas e liquidação bancária validada no servidor.
                  </p>
                </div>

                <div className="flex flex-col items-start gap-6 lg:col-span-5 lg:items-end">
                  <div className="flex flex-wrap gap-x-5 gap-y-2 text-xs text-slate-400 lg:justify-end">
                    <span>Isolamento multi-empresa</span>
                    <span aria-hidden="true">·</span>
                    <span>Trilha de auditoria</span>
                    <span aria-hidden="true">·</span>
                    <span>Conformidade LGPD</span>
                  </div>

                  <Link
                    to="/auth"
                    className="inline-flex h-12 items-center justify-center gap-2.5 rounded-lg bg-white px-7 text-sm font-semibold text-[#0B1221] transition-colors duration-150 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-[#0B1221] whitespace-nowrap shrink-0"
                  >
                    <span>Entrar na plataforma</span>
                    <ArrowRight className="size-4" aria-hidden="true" />
                  </Link>
                </div>
              </div>
            </div>
          </section>
        </main>
      </div>

      {/* Institutional Legal Footer */}
      <footer className="border-t border-slate-200/80 bg-white py-12 text-xs text-slate-500">
        <div className="mx-auto max-w-7xl px-6 lg:px-10 space-y-8">
          <div className="grid gap-8 sm:grid-cols-2 md:grid-cols-4 border-b border-slate-100 pb-8">
            <div className="space-y-2 md:col-span-2">
              <p className="font-display text-sm font-bold text-[#0B1221]">
                Já — Gestão de Equipes e Pagamentos
              </p>
              <p className="max-w-md text-slate-600 leading-relaxed text-xs">
                Plataforma corporativa para controle de escalas operacionais, auditoria de presença
                móvel e liquidação financeira. Desenvolvido e licenciado por{" "}
                <strong className="font-semibold text-slate-800">Swali Tecnologia LTDA</strong>{" "}
                (CNPJ 54.321.987/0001-20).
              </p>
              <p className="text-xs text-slate-500 pt-1">
                Encarregado de Dados (DPO):{" "}
                <a href="mailto:dpo@swali.com.br" className="text-[#1D4ED8] hover:underline">
                  dpo@swali.com.br
                </a>{" "}
                <span aria-hidden="true">·</span> Suporte:{" "}
                <a href="mailto:suporte@swali.com.br" className="text-[#1D4ED8] hover:underline">
                  suporte@swali.com.br
                </a>
              </p>
            </div>

            <div className="space-y-2.5">
              <p className="font-semibold text-[#0B1221] text-xs">Conformidade Legal</p>
              <ul className="space-y-2 text-xs">
                <li>
                  <Link
                    to="/privacidade"
                    className="hover:text-[#0B1221] hover:underline transition-colors"
                  >
                    Política de Privacidade (LGPD)
                  </Link>
                </li>
                <li>
                  <Link
                    to="/termos"
                    className="hover:text-[#0B1221] hover:underline transition-colors"
                  >
                    Termos de Uso do Serviço
                  </Link>
                </li>
                <li>
                  <Link
                    to="/reembolso"
                    className="hover:text-[#0B1221] hover:underline transition-colors"
                  >
                    Política de Reembolso (CDC)
                  </Link>
                </li>
                <li>
                  <Link
                    to="/solicitar-exclusao"
                    className="hover:text-[#0B1221] hover:underline transition-colors"
                  >
                    Portal do Titular (Art. 18 LGPD)
                  </Link>
                </li>
              </ul>
            </div>

            <div className="space-y-2.5">
              <p className="font-semibold text-[#0B1221] text-xs">Institucional</p>
              <ul className="space-y-2 text-xs">
                <li>
                  <button
                    type="button"
                    onClick={() => {
                      if (typeof window !== "undefined") {
                        window.dispatchEvent(new CustomEvent("ja:abrir_preferencias_cookies"));
                      }
                    }}
                    className="text-left text-[#1D4ED8] hover:underline transition-colors font-medium cursor-pointer"
                  >
                    Preferências de Cookies
                  </button>
                </li>
                <li>
                  <a
                    href="https://www.swali.com.br/"
                    target="_blank"
                    rel="noreferrer"
                    className="hover:text-[#0B1221] hover:underline transition-colors"
                  >
                    Swali Tecnologia
                  </a>
                </li>
                <li className="text-slate-400">Conformidade Portaria MTE 671/2021</li>
                <li className="text-slate-400">Licenciamento corporativo B2B</li>
              </ul>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-slate-400">
            <p>© {new Date().getFullYear()} Swali Tecnologia LTDA. Todos os direitos reservados.</p>
            <p>LGPD (Lei nº 13.709/18) · Marco Civil (Lei nº 12.965/14) · CDC (Lei nº 8.078/90)</p>
          </div>
        </div>
      </footer>
    </div>
  );
}
