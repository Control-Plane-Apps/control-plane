/**
 * The service launcher and the desktop give the server a larger libuv pool
 * through UV_THREADPOOL_SIZE. The variable must not reach agent CLIs and
 * terminals, which inherit the server's environment.
 *
 * @module threadPoolEnv
 */
// @effect-diagnostics nodeBuiltinImport:off - starts libuv's pool before the env changes.
import * as NodeFS from "node:fs";

/** Set beside UV_THREADPOOL_SIZE when a launcher, not the user, chose the size. */
export const LAUNCHER_THREAD_POOL_ENV = "CPLANE_LAUNCHER_UV_THREADPOOL_SIZE";

/**
 * libuv reads the size once, when its pool starts. Start it with the
 * launcher's value, then remove that value from this process's environment.
 */
export function releaseLauncherThreadPoolSize(env: NodeJS.ProcessEnv = process.env): void {
  if (env[LAUNCHER_THREAD_POOL_ENV] !== "1") return;
  NodeFS.stat(".", () => {});
  delete env.UV_THREADPOOL_SIZE;
  delete env[LAUNCHER_THREAD_POOL_ENV];
}
