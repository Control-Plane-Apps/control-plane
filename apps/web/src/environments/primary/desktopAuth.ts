/**
 * The app's own session with the server on this machine. Asked for every time:
 * the main process keeps it, and gets a new one when the server stops taking it.
 * `refused` is a token the server just turned away.
 */
export function readDesktopPrimaryBearerToken(refused?: string): Promise<string | null> {
  if (typeof window === "undefined") {
    return Promise.resolve(null);
  }
  const bridge = window.desktopBridge;
  if (!bridge) {
    return Promise.resolve(null);
  }

  return bridge.getLocalEnvironmentBearerToken(refused);
}
