import type { Connector, ConnectorAccess } from "../connectors/schema.js";
import { HttpError, send } from "./http.js";
import type { Route } from "./server.js";

export interface ConnectorView {
  id: string;
  title: string;
  /** stdio: the command and how many arguments (never their values); http: the origin, never the path. */
  transport: { type: "stdio"; command: string; arg_count: number } | { type: "http"; origin: string } | { type: "plugin"; plugin: string };
  hosts: string[];
  tools: { name: string; access: ConnectorAccess }[];
  /** The name of a stored credential, never its value. */
  credential?: string;
}

function transportView(t: Connector["transport"]): ConnectorView["transport"] {
  switch (t.type) {
    case "stdio":
      return { type: "stdio", command: t.command, arg_count: t.args.length };
    case "http":
      return { type: "http", origin: new URL(t.url).origin };
    case "plugin":
      return { type: "plugin", plugin: t.plugin };
  }
}

/** The approved connectors as the API and the CLI show them: no argument values, no URL path. */
export function connectorsView(list: readonly Connector[]): { connectors: ConnectorView[] } {
  return {
    connectors: list.map((c) => ({
      id: c.id,
      title: c.title,
      transport: transportView(c.transport),
      hosts: [...c.hosts],
      tools: c.tools.map((t) => ({ name: t.name, access: t.access })),
      ...(c.credential !== undefined ? { credential: c.credential } : {}),
    })),
  };
}

/** `GET /api/connectors`: the approved MCP connectors from config.yaml (#1738), read-only. */
export const connectorRoutes: Route = async (ctx, _req, res, seg, method) => {
  if (seg[0] !== "connectors" || seg.length !== 1) return false;
  if (method !== "GET") throw new HttpError(405, "method not allowed");
  return send(res, 200, connectorsView(ctx.config().connectors)), true;
};
