import type { ReactNode } from "react";

import { APP_DISPLAY_NAME } from "../../branding";
import { StandalonePage } from "../ui/standalone-page";

/**
 * Branded masthead for the CLI-connect authorize and callback pages.
 */
export function AuthSurfaceShell({ children }: { readonly children: ReactNode }) {
  return (
    <StandalonePage
      tone="brand"
      masthead={
        <header className="bg-muted p-5 text-muted-foreground sm:p-6">
          <p className="text-[10px] font-semibold tracking-[0.2em] uppercase">{APP_DISPLAY_NAME}</p>
        </header>
      }
    >
      {children}
    </StandalonePage>
  );
}
