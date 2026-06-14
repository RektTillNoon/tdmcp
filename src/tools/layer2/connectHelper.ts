import type { TouchDesignerClient } from "../../td-client/touchDesignerClient.js";

export interface ConnectResult {
  method: "endpoint";
  /**
   * The input slot TD actually used. A multi-input TOP can pack a requested slot
   * down to a different live index; the `/api/connect` endpoint reports it.
   */
  actualInput?: number;
}

/**
 * Connects two nodes through the first-class `/api/connect` endpoint.
 *
 * Wiring must continue to work when TDMCP_BRIDGE_ALLOW_EXEC=0, so this helper no
 * longer falls back to `/api/batch` or raw Python. A missing route means the
 * bridge is too old for canonical wiring and should surface as a version error.
 */
export async function connectNodesViaBridge(
  client: TouchDesignerClient,
  sourcePath: string,
  targetPath: string,
  sourceOutput = 0,
  targetInput = 0,
): Promise<ConnectResult> {
  const r = await client.connectNodes(sourcePath, targetPath, sourceOutput, targetInput);
  return { method: "endpoint", actualInput: r.actual_input };
}
