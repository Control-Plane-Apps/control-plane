import { MarkArtwork } from "../MarkArtwork";

export function AssistantMark({ className }: { className?: string | undefined }) {
  return (
    <MarkArtwork className={className}>
      <circle cx="9.4" cy="12" r="7" fill="var(--assistant)" />
      <circle cx="14.6" cy="12" r="7" fill="#E58A5C" opacity="0.9" className="mix-blend-multiply" />
    </MarkArtwork>
  );
}
