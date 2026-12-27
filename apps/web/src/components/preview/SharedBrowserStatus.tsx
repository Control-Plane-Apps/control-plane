import { Spinner } from "~/components/ui/spinner";

/** Stands in for the page while there is none to show. Matches the "Can't open" page. */
export function SharedBrowserStatus(props: {
  readonly heading: string;
  readonly detail?: string | null | undefined;
  readonly busy?: boolean | undefined;
  readonly onRetry?: (() => void) | undefined;
}) {
  return (
    <div
      role="status"
      className="flex h-full min-h-0 w-full justify-center overflow-y-auto bg-background px-6 pt-[min(190px,22vh)]"
    >
      <div className="w-full max-w-[400px] text-center">
        {props.busy ? (
          <Spinner aria-hidden className="mx-auto mb-3 size-5 text-muted-foreground" />
        ) : null}
        <h1 className="text-xl leading-7 font-semibold text-balance text-foreground">
          {props.heading}
        </h1>
        {props.detail ? (
          <p className="mt-1.5 text-sm leading-[22px] text-muted-foreground">{props.detail}</p>
        ) : null}
        {props.onRetry ? (
          <div className="mt-5 flex justify-center">
            <button
              type="button"
              onClick={props.onRetry}
              className="h-8 whitespace-nowrap rounded-full bg-foreground px-3.5 text-[13px] leading-5 font-medium text-background hover:bg-foreground/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Try again
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
