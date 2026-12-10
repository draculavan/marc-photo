import { ShutterIrisSvg } from "./Icons";

export function ShutterApertureSpinner({ size = 64 }: { size?: number }) {
  return (
    <div className="relative flex items-center justify-center">
      <ShutterIrisSvg
        size={size}
        className="animate-[spin_6s_linear_infinite] text-[var(--accent-amber)] drop-shadow-[0_0_8px_rgba(228,168,75,0.28)]"
      />
    </div>
  );
}
