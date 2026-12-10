import type { ReactNode } from "react";
import { ShutterIrisSvg } from "./Icons";

export function CornerScrew({ className = "" }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={`pointer-events-none inline-flex h-2 w-2 items-center justify-center rounded-full border border-[#32323A] bg-[#141418] shadow-[inset_0_1px_1px_rgba(0,0,0,0.85)] ${className}`}
    >
      <span className="h-[1px] w-1.5 rotate-45 bg-[#3A3A44]" />
    </span>
  );
}

export function ViewfinderHousing({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`leica-bezel-frame relative flex min-h-0 flex-1 items-center justify-center rounded-[6px] p-2.5 sm:p-3.5 ${className}`}
    >
      {/* Inner recessed optical chamber */}
      <div className="relative flex h-full w-full items-center justify-center overflow-hidden rounded-[4px] border border-[#222228] bg-[#060608] p-2.5 sm:p-3.5 shadow-[inset_0_2px_10px_rgba(0,0,0,0.92)]">
        {/* Calibrated brass corner L-reticles */}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute left-2 top-2 z-10 h-4 w-4 border-l border-t border-[var(--accent-amber)]/65"
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute right-2 top-2 z-10 h-4 w-4 border-r border-t border-[var(--accent-amber)]/65"
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute bottom-2 left-2 z-10 h-4 w-4 border-b border-l border-[var(--accent-amber)]/65"
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute bottom-2 right-2 z-10 h-4 w-4 border-b border-r border-[var(--accent-amber)]/65"
        />

        {/* Side & bottom subtle optical scale ticks */}
        <span
          aria-hidden="true"
          className="leica-ruler-v pointer-events-none absolute left-0.5 top-1/2 z-10 h-24 w-2 -translate-y-1/2 opacity-55"
        />
        <span
          aria-hidden="true"
          className="leica-ruler-v pointer-events-none absolute right-0.5 top-1/2 z-10 h-24 w-2 -translate-y-1/2 scale-x-[-1] opacity-55"
        />
        <span
          aria-hidden="true"
          className="leica-ruler-h pointer-events-none absolute bottom-0.5 left-1/2 z-10 h-2 w-28 -translate-x-1/2 opacity-65"
        />

        <div className="relative flex h-full w-full items-center justify-center">
          {children}
        </div>
      </div>
    </div>
  );
}

export function ShutterApertureSpinner({ size = 64 }: { size?: number }) {
  return (
    <div className="relative flex items-center justify-center">
      <ShutterIrisSvg
        size={size}
        className="animate-[spin_6s_linear_infinite] text-[var(--accent-amber)] drop-shadow-[0_0_8px_rgba(232,173,66,0.28)]"
      />
    </div>
  );
}

export function RotaryKnob({
  turnedRight,
  size = 28,
}: {
  turnedRight: boolean;
  size?: number;
}) {
  return (
    <span
      aria-hidden="true"
      style={{ width: size, height: size }}
      className="relative inline-flex shrink-0 items-center justify-center rounded-full border border-[#3B3B45] bg-[radial-gradient(circle_at_35%_30%,#34343D_0%,#1A1A1F_65%,#0E0E11_100%)] shadow-[inset_0_1px_1px_rgba(255,255,255,0.18),0_2px_6px_rgba(0,0,0,0.85)]"
    >
      <span
        className={`h-[70%] w-[2px] rounded-full bg-[var(--accent-amber)] transition-transform duration-200 ${
          turnedRight ? "rotate-[42deg]" : "-rotate-[42deg]"
        }`}
      />
    </span>
  );
}
