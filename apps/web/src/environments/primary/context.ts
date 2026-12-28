import {
  attachEnvironmentDescriptor,
  createKnownEnvironment,
  type KnownEnvironment,
} from "@cp/client-runtime/environment";
import type { ExecutionEnvironmentDescriptor } from "@cp/contracts";
import * as Effect from "effect/Effect";

import { type AskOptions, askAgainWhenSilent } from "./askAgain";
import {
  isRefusedRequest,
  lateStartupRefusalReporter,
  PrimaryEnvironmentRequestError,
  retryTransientBootstrap,
} from "./auth";
import { pastBrowserCache, PrimaryEnvironmentHttpClient } from "./httpClient";

import { runPrimaryHttp } from "../../lib/runtime";
import { readPrimaryEnvironmentTarget } from "./target";

let primaryEnvironmentDescriptor: ExecutionEnvironmentDescriptor | null = null;
let primaryEnvironmentDescriptorPromise: Promise<ExecutionEnvironmentDescriptor> | null = null;

function createPrimaryKnownEnvironment(input: {
  readonly source: KnownEnvironment["source"];
  readonly target: KnownEnvironment["target"];
}): KnownEnvironment | null {
  const descriptor = readPrimaryEnvironmentDescriptor();
  if (!descriptor) {
    return null;
  }

  return attachEnvironmentDescriptor(
    createKnownEnvironment({
      id: descriptor.environmentId,
      label: descriptor.label,
      source: input.source,
      target: input.target,
    }),
    descriptor,
  );
}

async function requestPrimaryEnvironmentDescriptor({
  limitMs,
  signal,
}: AskOptions): Promise<ExecutionEnvironmentDescriptor> {
  try {
    const request = PrimaryEnvironmentHttpClient.pipe(
      Effect.flatMap((client) => client.metadata.descriptor()),
      pastBrowserCache,
    );
    return await (limitMs === undefined
      ? runPrimaryHttp(request, { signal })
      : runPrimaryHttp(request.pipe(Effect.timeout(limitMs)), { signal }));
  } catch (error) {
    throw PrimaryEnvironmentRequestError.fromCause({
      operation: "fetch-environment-descriptor",
      cause: error,
    });
  }
}

async function fetchPrimaryEnvironmentDescriptor(): Promise<ExecutionEnvironmentDescriptor> {
  const descriptor = await retryTransientBootstrap(() =>
    askAgainWhenSilent({
      ask: requestPrimaryEnvironmentDescriptor,
      isRefusal: (outcome) => outcome.status === "rejected" && isRefusedRequest(outcome.reason),
      onLateRefusal: lateStartupRefusalReporter(),
    }),
  );
  writePrimaryEnvironmentDescriptor(descriptor);
  return descriptor;
}

function readPrimaryEnvironmentDescriptor(): ExecutionEnvironmentDescriptor | null {
  return primaryEnvironmentDescriptor;
}

export function writePrimaryEnvironmentDescriptor(
  descriptor: ExecutionEnvironmentDescriptor | null,
): void {
  primaryEnvironmentDescriptor = descriptor;
}

export function getPrimaryKnownEnvironment(): KnownEnvironment | null {
  const primaryTarget = readPrimaryEnvironmentTarget();
  if (!primaryTarget) {
    return null;
  }

  return createPrimaryKnownEnvironment({
    source: primaryTarget.source,
    target: primaryTarget.target,
  });
}

export function resolveInitialPrimaryEnvironmentDescriptor(): Promise<ExecutionEnvironmentDescriptor> {
  const descriptor = readPrimaryEnvironmentDescriptor();
  if (descriptor) {
    return Promise.resolve(descriptor);
  }

  if (primaryEnvironmentDescriptorPromise) {
    return primaryEnvironmentDescriptorPromise;
  }

  const nextPromise = fetchPrimaryEnvironmentDescriptor();
  primaryEnvironmentDescriptorPromise = nextPromise;
  return nextPromise.finally(() => {
    if (primaryEnvironmentDescriptorPromise === nextPromise) {
      primaryEnvironmentDescriptorPromise = null;
    }
  });
}

export function resetPrimaryEnvironmentDescriptorForTests(): void {
  primaryEnvironmentDescriptorPromise = null;
  primaryEnvironmentDescriptor = null;
}
