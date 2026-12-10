import type { SVGProps } from "react";

export interface OpticalIconProps extends SVGProps<SVGSVGElement> {
  size?: number;
}

export function ApertureIcon({ size = 20, ...props }: OpticalIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <circle cx="12" cy="12" r="9.5" />
      <circle cx="12" cy="12" r="2.75" />
      <path d="M14.31 9.69L19.5 6" />
      <path d="M9.69 9.69L6 4.5" />
      <path d="M9.25 12H3" />
      <path d="M9.69 14.31L4.5 18" />
      <path d="M14.31 14.31L18 19.5" />
      <path d="M14.75 12H21" />
    </svg>
  );
}

export function FilmRollIcon({ size = 20, ...props }: OpticalIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <rect x="4" y="5" width="9" height="14" rx="1.5" />
      <path d="M6.5 3h4v2h-4z" />
      <path d="M13 8h6a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-6" />
      <path d="M16 11v3" />
      <circle cx="8.5" cy="12" r="1.5" />
    </svg>
  );
}

export function StarIcon({
  size = 18,
  filled = false,
  ...props
}: OpticalIconProps & { filled?: boolean }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M12 3.25l2.58 5.23 5.77.84-4.18 4.07.99 5.75L12 16.42l-5.16 2.72.99-5.75-4.18-4.07 5.77-.84L12 3.25z" />
    </svg>
  );
}

export function ReferencePlusIcon({ size = 18, ...props }: OpticalIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <rect x="3.5" y="5" width="13" height="14" rx="1.5" />
      <path d="M6 15l3.2-3.2a1 1 0 0 1 1.4 0L13 14.2" />
      <circle cx="8.25" cy="9.25" r="1" />
      <path d="M19 7v6" />
      <path d="M16 10h6" />
    </svg>
  );
}

export function DiceIcon({ size = 18, ...props }: OpticalIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <rect x="4" y="4" width="16" height="16" rx="2.5" />
      <circle cx="8.5" cy="8.5" r="1" fill="currentColor" stroke="none" />
      <circle cx="15.5" cy="8.5" r="1" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="8.5" cy="15.5" r="1" fill="currentColor" stroke="none" />
      <circle cx="15.5" cy="15.5" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function ArrowLeftIcon({ size = 18, ...props }: OpticalIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M19 12H5" />
      <path d="M11 6l-6 6 6 6" />
    </svg>
  );
}

export function RerollIcon({ size = 18, ...props }: OpticalIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M20 11a8 8 0 0 0-13.66-5.66L4 7.7" />
      <path d="M4 3.5v4.2h4.2" />
      <path d="M4 13a8 8 0 0 0 13.66 5.66L20 16.3" />
      <path d="M20 20.5v-4.2h-4.2" />
    </svg>
  );
}

export function SplitCurtainIcon({ size = 18, ...props }: OpticalIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <rect x="3.5" y="5" width="17" height="14" rx="1.5" />
      <path d="M12 3v18" />
      <path d="M9 12H6.5" />
      <path d="M17.5 12H15" />
      <path d="M8 10.5L6.5 12 8 13.5" />
      <path d="M16 10.5l1.5 1.5-1.5 1.5" />
    </svg>
  );
}

export function CheckIcon({ size = 18, ...props }: OpticalIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}

export function LockIcon({ size = 18, ...props }: OpticalIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <rect x="5" y="10.5" width="14" height="9.5" rx="1.5" />
      <path d="M8 10.5V7.75a4 4 0 0 1 8 0v2.75" />
      <circle cx="12" cy="15.25" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function CloseIcon({ size = 18, ...props }: OpticalIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M6 6l12 12" />
      <path d="M18 6L6 18" />
    </svg>
  );
}

export function MicIcon({ size = 18, ...props }: OpticalIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <rect x="9" y="3.5" width="6" height="11" rx="3" />
      <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0" />
      <path d="M12 18v3" />
      <path d="M9 21h6" />
    </svg>
  );
}

export function DownloadTrayIcon({ size = 18, ...props }: OpticalIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M12 4v11" />
      <path d="M7.5 10.5L12 15l4.5-4.5" />
      <path d="M4.5 16.5v2.25A1.75 1.75 0 0 0 6.25 20.5h11.5a1.75 1.75 0 0 0 1.75-1.75V16.5" />
    </svg>
  );
}

export function TuneSlidersIcon({ size = 18, ...props }: OpticalIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M4 7h7m5 0h4" />
      <circle cx="13.5" cy="7" r="2" />
      <path d="M4 12h4m5 0h7" />
      <circle cx="10.5" cy="12" r="2" />
      <path d="M4 17h9m5 0h2" />
      <circle cx="15.5" cy="17" r="2" />
    </svg>
  );
}

export function ShutterIrisSvg({ size = 64, ...props }: OpticalIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <circle
        cx="50"
        cy="50"
        r="46"
        stroke="currentColor"
        strokeWidth="1"
        strokeDasharray="1.5 3.5"
        opacity="0.65"
      />
      <circle cx="50" cy="50" r="39" stroke="currentColor" strokeWidth="1.2" opacity="0.9" />
      <circle cx="50" cy="50" r="23" stroke="currentColor" strokeWidth="1" opacity="0.55" />
      <g stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" opacity="0.92">
        <path d="M50 13 L68 38" />
        <path d="M76 24 L69 55" />
        <path d="M87 50 L62 68" />
        <path d="M76 76 L45 69" />
        <path d="M50 87 L32 62" />
        <path d="M24 76 L31 45" />
        <path d="M13 50 L38 32" />
        <path d="M24 24 L55 31" />
      </g>
    </svg>
  );
}

export function PhotoTrayPlusIcon({ size = 44, ...props }: OpticalIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <rect
        x="7"
        y="12"
        width="24"
        height="19"
        rx="3"
        transform="rotate(-7 19 21.5)"
        opacity="0.45"
      />
      <rect x="13" y="13" width="24" height="19" rx="3" fill="rgba(16,16,20,0.65)" />
      <path d="M17.5 27.5l4.2-4.2a1.4 1.4 0 0 1 2 0L27 26.5" />
      <circle cx="21.5" cy="19" r="1.4" />
      <circle cx="37" cy="32" r="6.5" fill="rgba(228,168,75,0.92)" stroke="#15110A" strokeWidth="1.2" />
      <path d="M37 29.3v5.4" stroke="#15110A" strokeWidth="1.8" />
      <path d="M34.3 32h5.4" stroke="#15110A" strokeWidth="1.8" />
    </svg>
  );
}

export function RecipeBookmarkIcon({ size = 18, ...props }: OpticalIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M7 4.5h10a1.5 1.5 0 0 1 1.5 1.5v14l-6.5-3.8L5.5 20V6A1.5 1.5 0 0 1 7 4.5z" />
    </svg>
  );
}
