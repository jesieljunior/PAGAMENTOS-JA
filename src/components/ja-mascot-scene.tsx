import { Volume2, VolumeX } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export type MascotGestureMode = "auto" | "wave" | "thumbsUp";

interface JaMascotSceneProps {
  gestureMode: MascotGestureMode;
  onToggleGesture?: () => void;
}

const MASCOT_VIDEO_SRC = "/assets/aistudio/gemini_generated_video_73776979_c66feb5c.mp4";

const GESTURE_SEGMENTS: Record<MascotGestureMode, { start: number; end: number }> = {
  auto: { start: 0, end: 9.85 },
  thumbsUp: { start: 3.55, end: 5.6 },
  wave: { start: 5.75, end: 8.9 },
};

export function JaMascotScene({ gestureMode, onToggleGesture }: JaMascotSceneProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [isMuted, setIsMuted] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [tilt, setTilt] = useState<{ rx: number; ry: number }>({ rx: 0, ry: 0 });
  const prefersReducedMotionRef = useRef(false);

  useEffect(() => {
    prefersReducedMotionRef.current =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  }, []);

  // Sync video playback segment whenever the selected gesture mode changes
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const segment = GESTURE_SEGMENTS[gestureMode];

    const seekAndPlay = () => {
      if (prefersReducedMotionRef.current) {
        video.currentTime = gestureMode === "wave" ? 7.1 : 4.45;
        video.pause();
        return;
      }

      if (gestureMode !== "auto") {
        if (video.currentTime < segment.start || video.currentTime >= segment.end - 0.15) {
          video.currentTime = segment.start;
        }
      }

      void video.play().catch(() => {
        // Ignore browser autoplay restrictions until user interaction
      });
    };

    if (video.readyState >= 1) {
      seekAndPlay();
      return undefined;
    }
    video.addEventListener("loadedmetadata", seekAndPlay, { once: true });
    return () => video.removeEventListener("loadedmetadata", seekAndPlay);
  }, [gestureMode]);

  const handleTimeUpdate = () => {
    const video = videoRef.current;
    if (!video || prefersReducedMotionRef.current) return;

    const segment = GESTURE_SEGMENTS[gestureMode];
    if (video.currentTime >= segment.end) {
      video.currentTime = segment.start;
      if (video.paused) {
        void video.play().catch(() => {});
      }
    }
  };

  const handleToggleAudio = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const video = videoRef.current;
    const nextMuted = !isMuted;
    setIsMuted(nextMuted);
    if (video) {
      video.muted = nextMuted;
      if (video.paused) {
        void video.play().catch(() => {});
      }
    }
  };

  const handleStageClick = () => {
    const video = videoRef.current;
    if (video && video.paused) {
      void video.play().catch(() => {});
    }
    onToggleGesture?.();
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "mouse" || prefersReducedMotionRef.current) return;
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const nx = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    const ny = ((event.clientY - rect.top) / rect.height) * 2 - 1;
    setTilt({
      rx: Number((-ny * 3.5).toFixed(2)),
      ry: Number((nx * 4.5).toFixed(2)),
    });
  };

  const handlePointerLeave = () => {
    setTilt({ rx: 0, ry: 0 });
  };

  if (hasError) {
    return (
      <div
        className="flex h-full w-full items-center justify-center rounded-[28px] bg-[#EEF2F6] border border-slate-200/80"
        aria-label="Mascote Já da Swali"
      >
        <div className="flex flex-col items-center gap-2 text-center px-6">
          <div className="flex h-20 w-20 items-center justify-center rounded-2xl bg-[#23354D] text-2xl font-extrabold text-white shadow-sm">
            JÁ
          </div>
          <p className="text-xs font-medium text-slate-600">Mascote Já · Swali</p>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={stageRef}
      onClick={handleStageClick}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      className="group relative h-full w-full cursor-pointer select-none overflow-hidden rounded-[28px] bg-[#EEF2F6] ring-1 ring-slate-200/80 shadow-[0_24px_56px_-28px_rgba(11,18,33,0.18)]"
      style={{ perspective: "1100px" }}
      role="button"
      tabIndex={0}
      aria-label="Mascote 3D Já fazendo joia e dando tchauzinho. Clique para alternar o gesto."
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          handleStageClick();
        }
      }}
    >
      <div
        className="h-full w-full transition-transform duration-200 ease-out will-change-transform"
        style={{
          transform:
            tilt.rx === 0 && tilt.ry === 0
              ? "none"
              : `rotateX(${tilt.rx}deg) rotateY(${tilt.ry}deg) scale(1.015)`,
        }}
      >
        <video
          ref={videoRef}
          src={MASCOT_VIDEO_SRC}
          autoPlay
          loop
          muted={isMuted}
          playsInline
          preload="auto"
          onTimeUpdate={handleTimeUpdate}
          onError={() => setHasError(true)}
          className="h-full w-full object-cover object-center"
        />
      </div>

      {/* Subtle audio toggle so visitors can hear the mascot if desired */}
      <button
        type="button"
        onClick={handleToggleAudio}
        aria-label={isMuted ? "Ativar som do mascote" : "Silenciar som do mascote"}
        title={isMuted ? "Ativar som" : "Silenciar"}
        className="absolute right-3 bottom-3 flex h-11 w-11 items-center justify-center rounded-full bg-[#0B1221]/75 text-white transition-transform duration-150 hover:bg-[#0B1221] active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 cursor-pointer"
      >
        {isMuted ? (
          <VolumeX className="size-4" aria-hidden="true" />
        ) : (
          <Volume2 className="size-4" aria-hidden="true" />
        )}
      </button>
    </div>
  );
}
