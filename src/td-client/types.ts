/** Base error for all TouchDesigner bridge failures. */
export class TdError extends Error {
  readonly code: string;

  constructor(message: string, code: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TdError";
    this.code = code;
  }
}

/** The bridge could not be reached (TD not running, wrong host/port, etc.). */
export class TdConnectionError extends TdError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, "TD_CONNECTION", options);
    this.name = "TdConnectionError";
  }
}

/** The request exceeded the configured timeout. */
export class TdTimeoutError extends TdError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, "TD_TIMEOUT", options);
    this.name = "TdTimeoutError";
  }
}

/** The bridge responded but reported an error (HTTP non-2xx or `ok: false`). */
export class TdApiError extends TdError {
  readonly status: number | undefined;
  readonly apiCode: string | undefined;

  constructor(message: string, options?: { status?: number; apiCode?: string; cause?: unknown }) {
    super(message, "TD_API", options);
    this.name = "TdApiError";
    this.status = options?.status;
    this.apiCode = options?.apiCode;
  }
}

/** Produces a human-friendly, single-line description of any error. */
export function friendlyTdError(err: unknown): string {
  if (err instanceof TdError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * True when a {@link TdApiError} means the REST route is ABSENT on the bridge —
 * an older bridge that predates this endpoint — as opposed to a *validation*
 * rejection from a current bridge. Both an unmatched route and a validation
 * failure come back as HTTP 400 (the bridge's router raises
 * `ValueError("Unsupported <METHOD> <path>")` for an unknown route, and 400 for
 * a bad request); some setups/proxies answer 404. Only the missing-route case
 * may use a caller-owned fallback. A real validation 400 (e.g. "cannot wire
 * across containers", "No such parameter", "is not a DAT") must surface so
 * callers see the reason and do not silently run a second implementation after
 * the endpoint already rejected.
 */
export function isMissingEndpoint(err: unknown): boolean {
  if (!(err instanceof TdApiError)) return false;
  if (err.status === 404) return true;
  return /^Unsupported (GET|POST|PUT|PATCH|DELETE) /.test(err.message);
}

/** Preserve bridge error metadata when rewording an absent-route failure. */
export function missingEndpointError(message: string, cause: unknown): TdApiError {
  return new TdApiError(message, {
    status: cause instanceof TdApiError ? cause.status : undefined,
    apiCode: cause instanceof TdApiError ? cause.apiCode : undefined,
    cause,
  });
}

/** Standard stale-bridge message for tools that require a first-class REST route. */
export function missingTypedRouteError(
  toolName: string,
  route: string,
  cause: unknown,
): TdApiError {
  const suffix = cause instanceof Error ? `: ${cause.message}` : "";
  return missingEndpointError(
    `${toolName} requires the typed ${route} route; upgrade or reload the installed TouchDesigner bridge${suffix}`,
    cause,
  );
}

/**
 * Canonical "prefer the newest first-class REST endpoint, then fall back only
 * when that route is absent" wrapper.
 *
 * Tries `endpoint()` first; if it throws and the error is a missing-endpoint
 * signal (older bridge, route not yet shipped), the result of `fallback()` is
 * returned instead. **Any other error** — a current bridge's validation 400, a
 * connection failure, a timeout — is rethrown unchanged so callers see the real
 * reason instead of silently re-running a second implementation.
 *
 * This replaces the explicit
 * ```
 * try { return await endpoint(); }
 * catch (err) { if (!isMissingEndpoint(err)) throw err; }
 * return fallback();
 * ```
 * pattern that recurs when a newer typed route can degrade to an older typed
 * route without changing semantics.
 */
export async function tryEndpoint<T>(
  endpoint: () => Promise<T>,
  fallback: () => Promise<T>,
): Promise<T> {
  try {
    return await endpoint();
  } catch (err) {
    if (!isMissingEndpoint(err)) throw err;
    return fallback();
  }
}

export type {
  ApiEnvelope,
  CreateNodeInput,
  TdBatchOperation,
  TdBatchResult,
  TdComponentInspect,
  TdComponentStorage,
  TdComponentStorageAction,
  TdConnection,
  TdDatTextBinding,
  TdDeleteResult,
  TdExecResult,
  TdInfo,
  TdMethodResult,
  TdMorphPackReadReport,
  TdMorphPackWriteReport,
  TdNetworkRebuildReport,
  TdNetworkRepairReport,
  TdNodeChannels,
  TdNodeDetail,
  TdNodeDuplicateResult,
  TdNodeError,
  TdNodeErrors,
  TdNodeList,
  TdNodeRef,
  TdNodeRuntime,
  TdNodeSwapResult,
  TdPerformance,
  TdPresetMorphReport,
  TdPreview,
  TdReadmeReport,
  TdSaveToxReport,
  TdSerializedNetwork,
  TdTopology,
} from "./validators.js";
