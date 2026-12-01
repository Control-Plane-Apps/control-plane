import { resolveProjectMark, type ProjectMarkId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { cn } from "~/lib/utils";

const shapes = {
  twin: (
    <>
      <circle cx="12" cy="8.2" r="6" fill="#5B93D1" />
      <circle cx="12" cy="15.8" r="6" fill="#9AA7E8" className="mix-blend-multiply" />
    </>
  ),
  moon: (
    <>
      <circle cx="11" cy="12.5" r="8" fill="#8C63B8" />
      <circle cx="16" cy="8.5" r="5" fill="#E58FB0" className="mix-blend-multiply" />
    </>
  ),
  arch: (
    <>
      <path d="M4 21V12a8 8 0 0 1 16 0v9z" fill="#C4553A" />
      <circle cx="12" cy="15" r="3.4" fill="#F4B48C" />
    </>
  ),
  cross: (
    <>
      <rect x="3" y="8.5" width="18" height="7" rx="3.5" fill="#3FA39B" />
      <rect
        x="8.5"
        y="3"
        width="7"
        height="18"
        rx="3.5"
        fill="#B5D46A"
        className="mix-blend-multiply"
      />
    </>
  ),
  peak: (
    <>
      <path
        d="M12 3.5 21.5 20H2.5z"
        fill="#5865C8"
        stroke="#5865C8"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <circle cx="17" cy="15.5" r="4.6" fill="#F08A6C" className="mix-blend-multiply" />
    </>
  ),
  diamond: (
    <>
      <path
        d="M12 2.5 21.5 12 12 21.5 2.5 12z"
        fill="#C0477A"
        stroke="#C0477A"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="12" r="4" fill="#F5B27A" />
    </>
  ),
  trio: (
    <>
      <circle cx="8" cy="9" r="4.8" fill="#6E9B4F" />
      <circle cx="16" cy="9" r="4.8" fill="#6E9B4F" />
      <circle cx="12" cy="16" r="4.8" fill="#E0B13A" className="mix-blend-multiply" />
    </>
  ),
  waves: (
    <>
      <path d="M3 7.5c3-3 6 3 9 0s6-3 9 0v4.5c-3-3-6 3-9 0s-6-3-9 0z" fill="#2F7FB5" />
      <path d="M3 14c3-3 6 3 9 0s6-3 9 0v4.5c-3-3-6 3-9 0s-6-3-9 0z" fill="#7FD1C2" />
    </>
  ),
  leaf: (
    <>
      <path d="M4 20C4 10 10 4 20 4c0 10-6 16-16 16z" fill="#6A9A5F" />
      <circle cx="15.5" cy="8.5" r="2.8" fill="#D9A441" />
    </>
  ),
  ring: (
    <>
      <circle cx="12" cy="12" r="7.6" fill="none" stroke="#C25A2E" strokeWidth="4" />
      <circle cx="12" cy="12" r="2.8" fill="#E9C9A0" />
    </>
  ),
  petals: (
    <>
      <circle cx="12" cy="6.6" r="4.4" fill="#A58BD8" />
      <circle cx="12" cy="17.4" r="4.4" fill="#A58BD8" />
      <circle cx="6.6" cy="12" r="4.4" fill="#F2A7A0" className="mix-blend-multiply" />
      <circle cx="17.4" cy="12" r="4.4" fill="#F2A7A0" className="mix-blend-multiply" />
    </>
  ),
  stack: (
    <>
      <rect x="4" y="3.8" width="16" height="4.8" rx="2.4" fill="#5E7486" />
      <rect x="4" y="9.6" width="16" height="4.8" rx="2.4" fill="#8FD1B0" />
      <rect x="4" y="15.4" width="16" height="4.8" rx="2.4" fill="#5E7486" />
    </>
  ),
  sunset: (
    <>
      <circle cx="12" cy="10.5" r="7.6" fill="#EE8A3C" />
      <rect
        x="2.5"
        y="13.5"
        width="19"
        height="7.5"
        rx="2.5"
        fill="#D9567E"
        className="mix-blend-multiply"
      />
    </>
  ),
  corner: (
    <>
      <path d="M4 20V4a16 16 0 0 1 16 16z" fill="#3E7B5A" />
      <rect
        x="11"
        y="11"
        width="9"
        height="9"
        rx="2.2"
        fill="#EAD25A"
        className="mix-blend-multiply"
      />
    </>
  ),
  seed: (
    <>
      <path
        d="M11 3.2c4.6 0 8 3.4 7.9 7.9-.1 4.6-3.6 8.2-8.2 8.1-4.4-.1-7.6-3.6-7.6-7.9C3.1 6.7 6.6 3.2 11 3.2z"
        fill="#8A5A3C"
      />
      <circle cx="17.6" cy="17.4" r="3.8" fill="#D9A06A" className="mix-blend-multiply" />
    </>
  ),
  hex: (
    <>
      <path
        d="M12 2.8 20 7.4v9.2L12 21.2 4 16.6V7.4z"
        fill="#7A4FA0"
        stroke="#7A4FA0"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="12" r="4.2" fill="#7FB6E8" className="mix-blend-multiply" />
    </>
  ),
  crescent: (
    <>
      <path d="M14.5 3.2a9 9 0 1 0 6.3 14A7.6 7.6 0 1 1 14.5 3.2z" fill="#3B5A9A" />
      <circle cx="18.2" cy="6.6" r="2.2" fill="#F0C24E" />
    </>
  ),
  ridge: (
    <>
      <path
        d="M2.5 20 9.5 7l7 13z"
        fill="#7C8A3A"
        stroke="#7C8A3A"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path
        d="M9 20l6.5-11L22 20z"
        fill="#D2774E"
        stroke="#D2774E"
        strokeWidth="1.4"
        strokeLinejoin="round"
        className="mix-blend-multiply"
      />
    </>
  ),
  tile: (
    <>
      <rect x="3" y="3" width="13" height="13" rx="4" fill="#EE7B66" />
      <circle cx="15.5" cy="15.5" r="6" fill="#F7C08A" className="mix-blend-multiply" />
    </>
  ),
  drop: (
    <>
      <path
        d="M12 2.4c3.5 3.7 8.4 8.2 8.4 12.2a8.4 8.4 0 0 1-16.8 0c0-4 4.9-8.5 8.4-12.2z"
        fill="#39A9C4"
      />
      <circle cx="12" cy="15.2" r="3.4" fill="#B79CE6" className="mix-blend-multiply" />
    </>
  ),
} satisfies Record<ProjectMarkId, ReactNode>;

export function MarkArtwork({
  children,
  className,
}: {
  children: ReactNode;
  className?: string | undefined;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={cn("block size-5 shrink-0 overflow-visible", className)}
    >
      <g filter="url(#cp-rough-s)" className="isolate">
        {children}
      </g>
    </svg>
  );
}

export function ProjectMark({
  projectName,
  projectId,
  mark,
  className,
}: {
  projectName: string;
  projectId: string;
  mark?: string | null | undefined;
  className?: string | undefined;
}) {
  const shape = resolveProjectMark({ id: projectId, title: projectName, mark });
  return <MarkArtwork className={className}>{shapes[shape]}</MarkArtwork>;
}
