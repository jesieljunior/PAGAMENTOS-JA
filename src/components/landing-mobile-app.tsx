import { Link } from "@tanstack/react-router";
import {
  ArrowRight,
  ChevronRight,
  ExternalLink,
  Home,
  Layers,
  LogIn,
  ShieldCheck,
} from "lucide-react";
import { useState } from "react";

import { JaMascotScene, type MascotGestureMode } from "@/components/ja-mascot-scene";

export interface CamadaArquitetura {
  indice: 0 | 1 | 2;
  numero: string;
  rotulo: string;
  titulo: string;
  resumoCurto: string;
  descricao: string;
}

export interface PilarInstitucional {
  titulo: string;
  subtitulo: string;
}

interface LandingMobileAppProps {
  camadas: CamadaArquitetura[];
  pilares: PilarInstitucional[];
  gestureMode: MascotGestureMode;
  onChangeGesture: (mode: MascotGestureMode) => void;
  onToggleGesture: () => void;
}

type MobileTab = "inicio" | "solucao" | "empresa";

export function LandingMobileApp({
  camadas,
  pilares,
  gestureMode,
  onChangeGesture,
  onToggleGesture,
}: LandingMobileAppProps) {
  const [activeTab, setActiveTab] = useState<MobileTab>("inicio");
  const [selectedCamada, setSelectedCamada] = useState<0 | 1 | 2>(0);

  const handleSelectTab = (tab: MobileTab) => {
    setActiveTab(tab);
    if (typeof window !== "undefined") {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  };

  const camadaAtual = camadas[selectedCamada] ?? camadas[0];

  return (
    <div className="min-h-dvh bg-[#F4F6FA] text-[#0B1221] font-sans flex flex-col selection:bg-blue-100 selection:text-blue-950">
      {/* Compact Native-Style Mobile Top App Bar (Scrolls naturally to stay under 15% sticky cap) */}
      <header className="px-5 pt-4 pb-2 flex items-center justify-between gap-4">
        <button
          type="button"
          onClick={() => handleSelectTab("inicio")}
          className="font-display text-2xl font-extrabold tracking-tight text-[#0B1221] whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700 rounded-sm"
        >
          Já
        </button>

        <Link
          to="/auth"
          className="inline-flex min-h-[44px] items-center justify-center rounded-xl bg-[#0B1221] px-4 text-xs font-semibold text-white active:scale-[0.97] transition-transform duration-150 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700"
        >
          Acessar
        </Link>
      </header>

      {/* Active App Screen Content */}
      <main id="conteudo-principal" className="flex-1 px-4 pt-2 pb-28">
        {activeTab === "inicio" && (
          <div className="space-y-5">
            {/* Interactive 3D Mascot App Showcase Card */}
            <section aria-label="Mascote interativo Já" className="space-y-3">
              <div className="relative aspect-[4/3] max-h-[290px] w-full">
                <JaMascotScene gestureMode={gestureMode} onToggleGesture={onToggleGesture} />
              </div>

              {/* Native Segmented Gesture Control */}
              <div
                role="tablist"
                aria-label="Gestos do mascote 3D"
                className="grid grid-cols-3 gap-1 rounded-2xl bg-slate-200/70 p-1"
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
                      onClick={() => onChangeGesture(item.id)}
                      className={`min-h-[44px] rounded-xl px-2 text-xs font-semibold transition-all duration-150 active:scale-[0.98] whitespace-nowrap shrink-0 cursor-pointer ${
                        isSelected
                          ? "bg-white text-[#0B1221] shadow-xs"
                          : "text-slate-600 hover:text-[#0B1221]"
                      }`}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Primary Value Statement & Thumb-Zone CTA */}
            <section className="px-1 pt-1">
              <div className="flex items-center gap-2 text-xs font-medium text-slate-500">
                <span className="font-semibold text-[#1D4ED8]">Swali Tecnologia</span>
                <span aria-hidden="true">·</span>
                <span>Plataforma Corporativa</span>
              </div>

              <h1 className="mt-2.5 font-display text-[1.7rem] font-bold leading-[1.14] tracking-[-0.025em] text-[#0B1221] text-balance">
                Operações de campo, presença e pagamentos em um único sistema.
              </h1>

              <p className="mt-3 text-[15px] leading-[1.58] text-slate-600">
                Planejamento de escalas, auditoria de jornadas e liquidação financeira com segurança
                jurídica.
              </p>

              <div className="mt-5">
                <Link
                  to="/auth"
                  className="flex h-[52px] w-full items-center justify-center gap-2 rounded-2xl bg-[#1D4ED8] px-6 text-[15px] font-semibold text-white shadow-sm active:scale-[0.98] transition-transform duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700 focus-visible:ring-offset-2 whitespace-nowrap"
                >
                  <span>Acessar plataforma</span>
                  <ArrowRight className="size-4" aria-hidden="true" />
                </Link>
              </div>
            </section>

            {/* Native App Grouped Quick-Navigation Rows */}
            <section
              aria-label="Explorar a plataforma"
              className="overflow-hidden rounded-2xl bg-white border border-slate-200/75 divide-y divide-slate-100"
            >
              <button
                type="button"
                onClick={() => handleSelectTab("solucao")}
                className="flex min-h-[60px] w-full items-center justify-between gap-3 px-4 py-3 text-left active:bg-slate-50 transition-colors cursor-pointer"
              >
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-[#0B1221]">Como o Já funciona</p>
                  <p className="text-xs text-slate-500 truncate">
                    Escalas, auditoria de presença e fechamento Pix
                  </p>
                </div>
                <ChevronRight className="size-4 text-slate-400 shrink-0" aria-hidden="true" />
              </button>

              <button
                type="button"
                onClick={() => handleSelectTab("empresa")}
                className="flex min-h-[60px] w-full items-center justify-between gap-3 px-4 py-3 text-left active:bg-slate-50 transition-colors cursor-pointer"
              >
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-[#0B1221]">Governança e conformidade</p>
                  <p className="text-xs text-slate-500 truncate">
                    Portaria MTE 671/2021, LGPD e dados da Swali
                  </p>
                </div>
                <ChevronRight className="size-4 text-slate-400 shrink-0" aria-hidden="true" />
              </button>
            </section>
          </div>
        )}

        {activeTab === "solucao" && (
          <div className="space-y-5">
            <section className="px-1 pt-1">
              <p className="text-xs font-semibold text-[#1D4ED8]">Arquitetura de ponta a ponta</p>
              <h1 className="mt-1.5 font-display text-2xl font-bold tracking-tight text-[#0B1221] text-balance leading-[1.18]">
                Da alocação ao comprovante financeiro.
              </h1>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">
                Cada etapa alimenta a seguinte com registros auditáveis, sem planilhas paralelas.
              </p>
            </section>

            {/* Interactive Segmented Pillar Explorer */}
            <section className="space-y-3">
              <div
                role="tablist"
                aria-label="Etapas do fluxo operacional"
                className="grid grid-cols-3 gap-1 rounded-2xl bg-slate-200/70 p-1"
              >
                {camadas.map((camada) => {
                  const isSelected = selectedCamada === camada.indice;
                  return (
                    <button
                      key={camada.numero}
                      type="button"
                      role="tab"
                      aria-selected={isSelected}
                      onClick={() => setSelectedCamada(camada.indice)}
                      className={`min-h-[44px] rounded-xl px-2 text-xs font-semibold transition-all duration-150 active:scale-[0.98] whitespace-nowrap shrink-0 cursor-pointer ${
                        isSelected
                          ? "bg-white text-[#0B1221] shadow-xs"
                          : "text-slate-600 hover:text-[#0B1221]"
                      }`}
                    >
                      <span className="font-mono text-[11px] opacity-65 mr-1">{camada.numero}</span>
                      {camada.rotulo}
                    </button>
                  );
                })}
              </div>

              {camadaAtual && (
                <div className="rounded-2xl bg-white border border-slate-200/75 p-5">
                  <p className="font-mono text-xs font-semibold text-[#1D4ED8] tabular-nums">
                    {camadaAtual.numero}. {camadaAtual.rotulo}
                  </p>
                  <h2 className="mt-2 font-display text-lg font-bold tracking-tight text-[#0B1221]">
                    {camadaAtual.titulo}
                  </h2>
                  <p className="mt-2 text-sm leading-relaxed text-slate-600">
                    {camadaAtual.descricao}
                  </p>
                </div>
              )}
            </section>

            {/* Compact 2x2 Institutional Spec Grid */}
            <section aria-label="Pilares operacionais" className="grid grid-cols-2 gap-3">
              {pilares.map((item) => (
                <div
                  key={item.titulo}
                  className="rounded-2xl bg-white border border-slate-200/75 p-4"
                >
                  <p className="font-display text-xs font-bold tracking-tight text-[#0B1221] tabular-nums">
                    {item.titulo}
                  </p>
                  <p className="mt-1.5 text-xs leading-relaxed text-slate-600">{item.subtitulo}</p>
                </div>
              ))}
            </section>

            {/* Dark Executive Governance Block */}
            <section className="rounded-3xl bg-[#0B1221] p-6 text-slate-100">
              <p className="text-xs font-medium text-blue-400">
                Governança Corporativa · Swali Tecnologia
              </p>
              <h2 className="mt-2.5 font-display text-xl font-bold tracking-tight text-white text-balance leading-[1.2]">
                Projetado para operações distribuídas com exigência de auditoria.
              </h2>
              <p className="mt-2.5 text-sm leading-relaxed text-slate-300">
                Isolamento completo por empresa, registro imutável de ações críticas e liquidação
                bancária validada no servidor.
              </p>

              <Link
                to="/auth"
                className="mt-5 flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-white px-5 text-sm font-semibold text-[#0B1221] active:scale-[0.98] transition-transform duration-150 whitespace-nowrap"
              >
                <span>Entrar na plataforma</span>
                <ArrowRight className="size-4" aria-hidden="true" />
              </Link>
            </section>
          </div>
        )}

        {activeTab === "empresa" && (
          <div className="space-y-5">
            <section className="px-1 pt-1">
              <p className="text-xs font-semibold text-[#1D4ED8]">Institucional</p>
              <h1 className="mt-1.5 font-display text-2xl font-bold tracking-tight text-[#0B1221]">
                Swali Tecnologia
              </h1>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">
                Já — Gestão de Equipes e Pagamentos. Desenvolvido e licenciado por{" "}
                <strong className="font-semibold text-[#0B1221]">Swali Tecnologia LTDA</strong>{" "}
                (CNPJ 54.321.987/0001-20).
              </p>
            </section>

            {/* Native Settings-Style Legal List */}
            <section aria-label="Conformidade legal" className="space-y-2">
              <p className="px-1 text-xs font-semibold text-slate-500">
                Conformidade e privacidade
              </p>
              <div className="overflow-hidden rounded-2xl bg-white border border-slate-200/75 divide-y divide-slate-100">
                <Link
                  to="/privacidade"
                  className="flex min-h-[52px] items-center justify-between px-4 text-sm font-medium text-[#0B1221] active:bg-slate-50 transition-colors"
                >
                  <span>Política de Privacidade (LGPD)</span>
                  <ChevronRight className="size-4 text-slate-400 shrink-0" aria-hidden="true" />
                </Link>
                <Link
                  to="/termos"
                  className="flex min-h-[52px] items-center justify-between px-4 text-sm font-medium text-[#0B1221] active:bg-slate-50 transition-colors"
                >
                  <span>Termos de Uso do Serviço</span>
                  <ChevronRight className="size-4 text-slate-400 shrink-0" aria-hidden="true" />
                </Link>
                <Link
                  to="/reembolso"
                  className="flex min-h-[52px] items-center justify-between px-4 text-sm font-medium text-[#0B1221] active:bg-slate-50 transition-colors"
                >
                  <span>Política de Reembolso (CDC)</span>
                  <ChevronRight className="size-4 text-slate-400 shrink-0" aria-hidden="true" />
                </Link>
                <Link
                  to="/solicitar-exclusao"
                  className="flex min-h-[52px] items-center justify-between px-4 text-sm font-medium text-[#0B1221] active:bg-slate-50 transition-colors"
                >
                  <span>Portal do Titular (Art. 18 LGPD)</span>
                  <ChevronRight className="size-4 text-slate-400 shrink-0" aria-hidden="true" />
                </Link>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof window !== "undefined") {
                      window.dispatchEvent(new CustomEvent("ja:abrir_preferencias_cookies"));
                    }
                  }}
                  className="flex min-h-[52px] w-full items-center justify-between px-4 text-left text-sm font-medium text-[#1D4ED8] active:bg-slate-50 transition-colors cursor-pointer"
                >
                  <span>Preferências de Cookies</span>
                  <ChevronRight className="size-4 text-blue-400 shrink-0" aria-hidden="true" />
                </button>
              </div>
            </section>

            {/* Native Settings-Style Support & Links List */}
            <section aria-label="Canais oficiais" className="space-y-2">
              <p className="px-1 text-xs font-semibold text-slate-500">Canais oficiais</p>
              <div className="overflow-hidden rounded-2xl bg-white border border-slate-200/75 divide-y divide-slate-100">
                <a
                  href="https://www.swali.com.br/"
                  target="_blank"
                  rel="noreferrer"
                  className="flex min-h-[52px] items-center justify-between px-4 text-sm font-medium text-[#0B1221] active:bg-slate-50 transition-colors"
                >
                  <span>Conhecer a Swali</span>
                  <ExternalLink className="size-4 text-slate-400 shrink-0" aria-hidden="true" />
                </a>
                <a
                  href="mailto:dpo@swali.com.br"
                  className="flex min-h-[52px] items-center justify-between gap-3 px-4 text-sm active:bg-slate-50 transition-colors"
                >
                  <span className="font-medium text-[#0B1221]">Encarregado (DPO)</span>
                  <span className="text-xs text-[#1D4ED8] truncate">dpo@swali.com.br</span>
                </a>
                <a
                  href="mailto:suporte@swali.com.br"
                  className="flex min-h-[52px] items-center justify-between gap-3 px-4 text-sm active:bg-slate-50 transition-colors"
                >
                  <span className="font-medium text-[#0B1221]">Suporte</span>
                  <span className="text-xs text-[#1D4ED8] truncate">suporte@swali.com.br</span>
                </a>
              </div>
            </section>

            <footer className="px-2 pt-2 text-center text-[11px] leading-relaxed text-slate-400">
              <p>© {new Date().getFullYear()} Swali Tecnologia LTDA</p>
              <p className="mt-0.5">Portaria MTE 671/2021 · LGPD · Marco Civil · CDC</p>
            </footer>
          </div>
        )}
      </main>

      {/* Fixed Native-App Bottom Tab Bar (Thumb Reach Zone, < 10% Viewport Height) */}
      <nav
        aria-label="Navegação do aplicativo"
        className="fixed bottom-0 inset-x-0 z-40 border-t border-slate-200/85 bg-white/96 pb-[env(safe-area-inset-bottom)]"
      >
        <div className="grid grid-cols-4 h-[62px] items-center">
          <button
            type="button"
            onClick={() => handleSelectTab("inicio")}
            aria-current={activeTab === "inicio" ? "page" : undefined}
            className={`relative flex h-full flex-col items-center justify-center gap-1 active:scale-95 transition-transform cursor-pointer ${
              activeTab === "inicio" ? "text-[#1D4ED8]" : "text-slate-500"
            }`}
          >
            {activeTab === "inicio" && (
              <span
                aria-hidden="true"
                className="absolute top-0 h-0.5 w-7 rounded-full bg-[#1D4ED8]"
              />
            )}
            <Home className="size-5" aria-hidden="true" />
            <span className="text-[11px] font-medium leading-none whitespace-nowrap">Início</span>
          </button>

          <button
            type="button"
            onClick={() => handleSelectTab("solucao")}
            aria-current={activeTab === "solucao" ? "page" : undefined}
            className={`relative flex h-full flex-col items-center justify-center gap-1 active:scale-95 transition-transform cursor-pointer ${
              activeTab === "solucao" ? "text-[#1D4ED8]" : "text-slate-500"
            }`}
          >
            {activeTab === "solucao" && (
              <span
                aria-hidden="true"
                className="absolute top-0 h-0.5 w-7 rounded-full bg-[#1D4ED8]"
              />
            )}
            <Layers className="size-5" aria-hidden="true" />
            <span className="text-[11px] font-medium leading-none whitespace-nowrap">Solução</span>
          </button>

          <button
            type="button"
            onClick={() => handleSelectTab("empresa")}
            aria-current={activeTab === "empresa" ? "page" : undefined}
            className={`relative flex h-full flex-col items-center justify-center gap-1 active:scale-95 transition-transform cursor-pointer ${
              activeTab === "empresa" ? "text-[#1D4ED8]" : "text-slate-500"
            }`}
          >
            {activeTab === "empresa" && (
              <span
                aria-hidden="true"
                className="absolute top-0 h-0.5 w-7 rounded-full bg-[#1D4ED8]"
              />
            )}
            <ShieldCheck className="size-5" aria-hidden="true" />
            <span className="text-[11px] font-medium leading-none whitespace-nowrap">Empresa</span>
          </button>

          <Link
            to="/auth"
            className="flex h-full flex-col items-center justify-center gap-1 text-[#0B1221] active:scale-95 transition-transform"
          >
            <LogIn className="size-5 text-[#1D4ED8]" aria-hidden="true" />
            <span className="text-[11px] font-semibold leading-none whitespace-nowrap">Entrar</span>
          </Link>
        </div>
      </nav>
    </div>
  );
}
