import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useAllEnvironmentShellsBootstrapped } from "~/state/entities";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { RefreshIcon } from "../ui/refresh-icon";
import { SidebarInset } from "../ui/sidebar";
import { useOpenAssistant } from "./useAssistant";

export function AssistantLanding() {
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const { open, ready, existingThread } = useOpenAssistant();
  const pending = useRef(false);
  const mounted = useRef(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if ((!existingThread && !bootstrapped) || !ready || failed || pending.current) return;
    pending.current = true;
    void open({ replace: true, shouldNavigate: () => mounted.current })
      .then((opened) => {
        if (!opened && mounted.current) setFailed(true);
      })
      .catch(() => {
        if (mounted.current) setFailed(true);
      })
      .finally(() => {
        pending.current = false;
      });
  }, [bootstrapped, existingThread, failed, open, ready]);

  if (!failed) {
    if (ready && (existingThread || bootstrapped)) return null;
    return (
      <SidebarInset className="items-center justify-center gap-3">
        <p role="status" className="text-sm text-muted-foreground">
          Waiting for an Assistant connection
        </p>
        <Button size="sm" variant="outline" render={<Link to="/settings/connections" />}>
          Open Connections
        </Button>
      </SidebarInset>
    );
  }
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground">
      <Empty className="flex-1">
        <EmptyHeader className="max-w-md">
          <EmptyTitle className="text-foreground text-xl">Couldn’t open the Assistant</EmptyTitle>
          <EmptyDescription className="mt-2 text-sm text-muted-foreground/78">
            Try opening the Assistant again.
          </EmptyDescription>
          <div className="mt-5 flex justify-center">
            <Button size="sm" onClick={() => setFailed(false)}>
              <RefreshIcon className="size-4" />
              Try again
            </Button>
          </div>
        </EmptyHeader>
      </Empty>
    </SidebarInset>
  );
}
