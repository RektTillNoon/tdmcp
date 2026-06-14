import {
  friendlyTdError,
  isMissingEndpoint,
  missingTypedRouteError,
  type TdSerializedNetwork,
} from "../../td-client/types.js";
import type { ToolContext } from "../types.js";

interface CapturedRecipeNode {
  name: string;
  type: string;
  parameters: Record<string, unknown>;
  parent?: string;
  render?: boolean;
  comment?: string;
}

interface CapturedRecipeConnection {
  from: string;
  to: string;
  from_output: number;
  to_input: number;
}

interface CapturedRecipeReport {
  comp: string;
  nodes: CapturedRecipeNode[];
  connections: CapturedRecipeConnection[];
  python_code: Record<string, string>;
  cross_refs: string[];
  warnings: string[];
  fatal?: string;
}

interface CaptureOptions {
  rootPath: string;
  maxNodes?: number;
  includeNestedGeometry?: boolean;
  includeDefaults?: boolean;
  detectCrossRefs?: boolean;
  includeDatText?: boolean;
}

interface PendingNode extends CapturedRecipeNode {
  path: string;
}

function childPath(root: string, name: string): string {
  const base = root === "/" ? "" : root.replace(/\/+$/g, "");
  return `${base}/${name}`;
}

function isScalarRecipeValue(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function isConstantParam(param: { mode?: string }): boolean {
  return (param.mode ?? "CONSTANT").toUpperCase() === "CONSTANT";
}

function converterSourceParam(type: string): string | undefined {
  return /^(chop|dat|top|sop)to/i.exec(type)?.[1]?.toLowerCase();
}

function resolveCapturedName(value: string, names: ReadonlySet<string>): string | undefined {
  if (names.has(value)) return value;
  const basename = value.split("/").filter(Boolean).at(-1);
  return basename && names.has(basename) ? basename : undefined;
}

function dedupeConnections(connections: CapturedRecipeConnection[]): CapturedRecipeConnection[] {
  const seen = new Set<string>();
  const out: CapturedRecipeConnection[] = [];
  for (const connection of connections) {
    const key = `${connection.from}|${connection.to}|${connection.from_output}|${connection.to_input}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(connection);
  }
  return out;
}

async function readSerializedNetwork(
  ctx: Pick<ToolContext, "client">,
  path: string,
  maxNodes: number,
  includeDefaults: boolean,
): Promise<TdSerializedNetwork> {
  try {
    return await ctx.client.serializeNetwork(path, maxNodes, { includeDefaults });
  } catch (err) {
    if (isMissingEndpoint(err)) {
      throw missingTypedRouteError("recipe capture", "POST /api/serialize", err);
    }
    throw err;
  }
}

function convertSerializedNetwork(
  rootPath: string,
  network: TdSerializedNetwork,
  parent?: string,
): { nodes: PendingNode[]; connections: CapturedRecipeConnection[] } {
  const nodes: PendingNode[] = [];
  const connections: CapturedRecipeConnection[] = [];

  for (const source of network.nodes) {
    const parameters: Record<string, unknown> = {};
    for (const [name, param] of Object.entries(source.params ?? {})) {
      if (!isConstantParam(param)) continue;
      if (!isScalarRecipeValue(param.value)) continue;
      parameters[name] = param.value;
    }

    const node: PendingNode = {
      name: source.name,
      type: source.type,
      parameters,
      path: childPath(rootPath, source.name),
    };
    if (parent) node.parent = parent;
    if (parent && /SOP/i.test(source.type) && source.flags?.render === true) node.render = true;
    if (source.comment) node.comment = source.comment;
    nodes.push(node);

    for (const input of source.inputs ?? []) {
      connections.push({
        from: input.from,
        to: source.name,
        from_output: input.out_index,
        to_input: input.in_index,
      });
    }
  }

  return { nodes, connections };
}

async function captureDatText(
  ctx: Pick<ToolContext, "client">,
  nodes: PendingNode[],
  warnings: string[],
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const datNodes = nodes.filter((node) => /DAT$/i.test(node.type));
  await Promise.all(
    datNodes.map(async (node) => {
      try {
        const dat = await ctx.client.getDatText(node.path);
        if (dat.text.trim()) out[node.name] = dat.text;
      } catch (err) {
        if (isMissingEndpoint(err)) {
          throw missingTypedRouteError("recipe capture", "GET /api/nodes/{path}/text", err);
        }
        warnings.push(`DAT text read skipped for ${node.name}: ${friendlyTdError(err)}`);
      }
    }),
  );
  return out;
}

function promoteConverterParams(
  nodes: PendingNode[],
  connections: CapturedRecipeConnection[],
): CapturedRecipeConnection[] {
  const names = new Set(nodes.map((node) => node.name));
  const promoted: CapturedRecipeConnection[] = [...connections];
  for (const node of nodes) {
    const paramName = converterSourceParam(node.type);
    if (!paramName) continue;
    const value = node.parameters[paramName];
    if (typeof value !== "string") continue;
    const sourceName = resolveCapturedName(value, names);
    if (!sourceName) continue;
    promoted.push({ from: sourceName, to: node.name, from_output: 0, to_input: 0 });
    delete node.parameters[paramName];
  }
  return dedupeConnections(promoted);
}

function detectCrossRefs(nodes: PendingNode[], rootPath: string, enabled: boolean): string[] {
  if (!enabled) return [];
  const names = new Set(nodes.map((node) => node.name));
  const refs: string[] = [];
  const rootPrefix = `${rootPath.replace(/\/+$/g, "")}/`;
  for (const node of nodes) {
    const converterParam = converterSourceParam(node.type);
    for (const [paramName, value] of Object.entries(node.parameters)) {
      if (paramName === converterParam || typeof value !== "string") continue;
      const resolved = resolveCapturedName(value, names);
      if (!resolved) continue;
      if (value.startsWith(rootPrefix)) node.parameters[paramName] = resolved;
      refs.push(`${node.name}.${paramName} -> ${resolved}`);
    }
  }
  return refs;
}

export async function captureRecipeNetwork(
  ctx: Pick<ToolContext, "client">,
  options: CaptureOptions,
): Promise<CapturedRecipeReport> {
  const maxNodes = options.maxNodes ?? 500;
  const includeDefaults = options.includeDefaults ?? false;
  const root = await readSerializedNetwork(ctx, options.rootPath, maxNodes, includeDefaults);
  if (root.fatal) {
    return {
      comp: options.rootPath,
      nodes: [],
      connections: [],
      python_code: {},
      cross_refs: [],
      warnings: root.warnings ?? [],
      fatal: root.fatal,
    };
  }

  const warnings = [...(root.warnings ?? [])];
  if (root.truncated) warnings.push(`Capture truncated at ${maxNodes} node(s) under ${root.root}.`);
  const converted = convertSerializedNetwork(root.root, root);
  let nodes = converted.nodes;
  let connections = converted.connections;

  if (options.includeNestedGeometry) {
    for (const node of [...nodes]) {
      if (!/geometryCOMP/i.test(node.type)) continue;
      const nestedPath = childPath(root.root, node.name);
      const nested = await readSerializedNetwork(ctx, nestedPath, maxNodes, includeDefaults);
      if (nested.fatal) {
        warnings.push(`Nested geometry capture skipped for ${node.name}: ${nested.fatal}`);
        continue;
      }
      if (nested.truncated) {
        warnings.push(
          `Nested geometry capture truncated at ${maxNodes} node(s) under ${nested.root}.`,
        );
      }
      warnings.push(...(nested.warnings ?? []).map((warning) => `${node.name}: ${warning}`));
      const nestedConverted = convertSerializedNetwork(nested.root, nested, node.name);
      nodes = [...nodes, ...nestedConverted.nodes];
      connections = [...connections, ...nestedConverted.connections];
    }
  }

  connections = promoteConverterParams(nodes, connections);
  const crossRefs = detectCrossRefs(nodes, root.root, options.detectCrossRefs ?? true);
  const pythonCode =
    options.includeDatText === false ? {} : await captureDatText(ctx, nodes, warnings);
  const publicNodes = nodes.map(({ path: _path, ...node }) => node);

  return {
    comp: options.rootPath,
    nodes: publicNodes,
    connections,
    python_code: pythonCode,
    cross_refs: crossRefs,
    warnings,
  };
}
