import type { SVGProps } from "react";

/**
 * One-color Control Plane mark (source: assets/prod/control-plane-mark-mono.svg).
 * Paints with currentColor. The viewBox is a tight square centered on the mark.
 */
export function ControlPlaneMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="2.2 2 20 20" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M3.1 2.42A9.6 9.6 0 0 1 3.1 21.58A.9 .9 0 0 1 2.2 20.68V3.32A.9 .9 0 0 1 3.1 2.42Z"
        fill="currentColor"
      />
      <path
        d="M7.75 2.41A9.6 9.6 0 0 1 7.75 21.59V21.27A10.8 10.8 0 0 0 7.75 2.73Z"
        fill="currentColor"
      />
      <path
        d="M12.95 2.41A9.6 9.6 0 0 1 12.95 21.59V21.27A10.8 10.8 0 0 0 12.95 2.73Z"
        fill="currentColor"
      />
    </svg>
  );
}
