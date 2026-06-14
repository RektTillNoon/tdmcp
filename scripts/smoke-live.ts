/**
 * Live smoke test against a running TouchDesigner with the tdmcp bridge.
 *
 *   TDMCP_TD_HOST=127.0.0.1 TDMCP_TD_PORT=9980 npm run smoke:live
 *
 * Verifies the endpoint-only bridge paths used by the MCP before a real agent
 * session: /api/layout/grid, /api/layout, /api/connect, /api/disconnect,
 * /api/transport, /api/system, /api/perform, and preview capture. Leaves a
 * Noise TOP -> Null TOP chain in /project1. Re-running the smoke first removes
 * only those two smoke nodes so the result stays deterministic.
 *
 * Set TDMCP_SMOKE_EXERCISE_PERFORM_GUARD=1 to briefly enable perform mode,
 * verify preview suppression through the typed /api/system guard, then restore
 * the previous advisory state. The default path verifies /api/perform
 * idempotently without changing show state.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { capturePreview } from "../src/feedback/previewCapture.js";
import { TouchDesignerClient } from "../src/td-client/touchDesignerClient.js";
import { TdApiError } from "../src/td-client/types.js";
import { loadConfig, tdBaseUrl } from "../src/utils/config.js";
import { createLogger } from "../src/utils/logger.js";

const SMOKE_PARENT = "/project1";
const SMOKE_NOISE = `${SMOKE_PARENT}/tdmcp_smoke_noise`;
const SMOKE_NULL = `${SMOKE_PARENT}/tdmcp_smoke_null`;

type LiveSmokeClient = Pick<
  TouchDesignerClient,
  | "endpoint"
  | "getInfo"
  | "deleteNode"
  | "createNode"
  | "placeNodeInGrid"
  | "setNodePositions"
  | "connectNodes"
  | "disconnectNodes"
  | "controlTimelineTransport"
  | "getSystemInfo"
  | "setPerformMode"
  | "getPreview"
>;

export interface LiveSmokeOptions {
  exercisePerformGuard?: boolean;
  log?: (message: string) => void;
}

function emit(options: LiveSmokeOptions, message: string): void {
  (options.log ?? console.log)(message);
}

async function deleteIfExists(
  client: LiveSmokeClient,
  path: string,
  options: LiveSmokeOptions,
): Promise<void> {
  try {
    await client.deleteNode(path);
    emit(options, `[smoke] removed stale ${path}`);
  } catch (err) {
    if (err instanceof TdApiError && /not found/i.test(err.message)) return;
    throw err;
  }
}

async function assertPreviewSuppressed(
  client: LiveSmokeClient,
  path: string,
  options: LiveSmokeOptions,
): Promise<void> {
  try {
    await capturePreview(client as TouchDesignerClient, path, 320, 180);
  } catch (err) {
    if (err instanceof TdApiError && /Perform mode is active/i.test(err.message)) {
      emit(options, "[smoke] preview guard: capture suppressed while perform mode is active");
      return;
    }
    throw err;
  }
  throw new Error("preview guard did not suppress capture while perform mode was active");
}

async function verifyPerformEndpoint(
  client: LiveSmokeClient,
  path: string,
  system: Awaited<ReturnType<LiveSmokeClient["getSystemInfo"]>>,
  initialAdvisory: boolean,
  initialActive: boolean,
  options: LiveSmokeOptions,
): Promise<void> {
  if (typeof system.performMode === "boolean" && system.performMode !== initialAdvisory) {
    emit(
      options,
      "[smoke] perform endpoint: skipped state-preserving round-trip because native performMode and tdmcpPerformMode differ",
    );
    if (options.exercisePerformGuard && initialActive) {
      await assertPreviewSuppressed(client, path, options);
    }
    return;
  }

  const idempotent = await client.setPerformMode(initialAdvisory);
  emit(options, `[smoke] perform endpoint: ${JSON.stringify(idempotent)}`);

  const afterIdempotent = await client.getSystemInfo(["performMode"]);
  if (afterIdempotent.tdmcpPerformMode !== initialAdvisory) {
    throw new Error(
      `/api/perform did not round-trip through /api/system: expected tdmcpPerformMode=${initialAdvisory}, got ${String(
        afterIdempotent.tdmcpPerformMode,
      )}`,
    );
  }

  if (!options.exercisePerformGuard) return;

  if (initialActive) {
    await assertPreviewSuppressed(client, path, options);
    return;
  }

  try {
    const enabled = await client.setPerformMode(true);
    emit(options, `[smoke] perform guard enabled: ${JSON.stringify(enabled)}`);
    await assertPreviewSuppressed(client, path, options);
  } finally {
    const restored = await client.setPerformMode(initialAdvisory);
    emit(options, `[smoke] perform guard restored: ${JSON.stringify(restored)}`);
  }
}

export async function runLiveSmoke(
  client: LiveSmokeClient,
  options: LiveSmokeOptions = {},
): Promise<void> {
  emit(options, `[smoke] Target: ${client.endpoint}`);

  const info = await client.getInfo();
  emit(options, `[smoke] get_td_info: ${JSON.stringify(info)}`);

  await deleteIfExists(client, SMOKE_NULL, options);
  await deleteIfExists(client, SMOKE_NOISE, options);

  const noise = await client.createNode({
    parent_path: SMOKE_PARENT,
    type: "noiseTOP",
    name: "tdmcp_smoke_noise",
  });
  emit(options, `[smoke] created ${noise.path}`);

  const grid = await client.placeNodeInGrid(SMOKE_PARENT, noise.path);
  emit(options, `[smoke] grid placement: ${noise.path} -> (${grid.nodeX}, ${grid.nodeY})`);

  const nullTop = await client.createNode({
    parent_path: SMOKE_PARENT,
    type: "nullTOP",
    name: "tdmcp_smoke_null",
  });
  emit(options, `[smoke] created ${nullTop.path}`);

  const layout = await client.setNodePositions({
    [noise.path]: [-220, 0],
    [nullTop.path]: [0, 0],
  });
  emit(options, `[smoke] layout: positioned ${layout.count} node(s)`);

  const firstConnect = await client.connectNodes(noise.path, nullTop.path, 0, 0);
  emit(options, `[smoke] connect: ${JSON.stringify(firstConnect)}`);

  const disconnect = await client.disconnectNodes(nullTop.path, noise.path, 0);
  emit(options, `[smoke] disconnect: ${JSON.stringify(disconnect)}`);

  const secondConnect = await client.connectNodes(noise.path, nullTop.path, 0, 0);
  emit(options, `[smoke] reconnect: ${JSON.stringify(secondConnect)}`);

  const timeline = await client.controlTimelineTransport({ action: "status" });
  emit(options, `[smoke] transport status: ${JSON.stringify(timeline)}`);

  const system = await client.getSystemInfo(["gpu", "monitors", "performMode"]);
  emit(options, `[smoke] system: ${JSON.stringify(system)}`);

  const preview = await client.getPreview(nullTop.path, 320, 180);
  emit(
    options,
    `[smoke] preview: ${preview.width}x${preview.height} ${preview.format}, ${preview.base64.length} base64 chars`,
  );

  await verifyPerformEndpoint(
    client,
    nullTop.path,
    system,
    system.tdmcpPerformMode === true,
    system.tdmcpPerformMode === true || system.performMode === true,
    options,
  );

  emit(options, `[smoke] OK — in TD you should now see ${SMOKE_NOISE} wired into ${SMOKE_NULL}.`);
}

async function main(): Promise<void> {
  const config = loadConfig();
  const client = new TouchDesignerClient({
    baseUrl: tdBaseUrl(config),
    timeoutMs: config.requestTimeoutMs,
    logger: createLogger("warn"),
    token: config.bridgeToken,
  });

  await runLiveSmoke(client, {
    exercisePerformGuard: process.env.TDMCP_SMOKE_EXERCISE_PERFORM_GUARD === "1",
  });
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isDirectRun()) {
  main().catch((err) => {
    console.error("[smoke] FAILED:", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
