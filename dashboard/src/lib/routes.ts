import type { ActiveRoom } from "../types";
import { parseConsoleTab } from "../types";
import { DEFAULT_STUDIO_TOOL_ID, findStudioTool } from "./studioTools";

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Serialize an ActiveRoom into a clean History API pathname (leading slash, no hash). */
export function roomToPath(room: ActiveRoom): string {
  if (!room || room.kind === "overview") return "/overview";
  if (room.kind === "office") return "/office";
  if (room.kind === "settings") return "/settings";
  if (room.kind === "studio") {
    const tool = room.toolId || DEFAULT_STUDIO_TOOL_ID;
    return room.projectId
      ? `/studio/${tool}/${encodeURIComponent(room.projectId)}`
      : `/studio/${tool}`;
  }
  if (room.kind === "agents") {
    return room.tab === "agents" ? "/agents" : `/agents/${room.tab}`;
  }
  if (room.kind === "conversation") {
    return `/project/${encodeURIComponent(room.projectId)}/conv/${encodeURIComponent(room.conversationId)}`;
  }
  if (room.kind === "m4a") return `/m4a/${encodeURIComponent(room.accountId)}`;
  if (room.kind === "project") {
    return `/project/${encodeURIComponent(room.projectId)}`;
  }
  return `/muse/${encodeURIComponent(room.recipient)}`;
}

function segmentsToRoom(parts: string[]): ActiveRoom {
  if (parts.length === 0 || parts[0] === "overview") return { kind: "overview" };
  if (parts[0] === "office") return { kind: "office" };
  if (parts[0] === "settings") return { kind: "settings" };
  if (parts[0] === "studio") {
    if (parts[3] === "office") return { kind: "office" };
    const toolId = findStudioTool(parts[1]).id;
    const projectId = parts[2] ? safeDecode(parts[2]) : undefined;
    return projectId
      ? { kind: "studio", toolId, projectId }
      : { kind: "studio", toolId };
  }
  if (parts[0] === "agents") {
    if (parts[1] === "dashboard") return { kind: "overview" };
    return { kind: "agents", tab: parseConsoleTab(parts[1]) };
  }
  if (parts[0] === "m4a" && parts[1]) {
    return { kind: "m4a", accountId: safeDecode(parts[1]) };
  }
  if (parts[0] === "muse" && parts[1]) {
    return { kind: "muse", recipient: safeDecode(parts[1]) };
  }
  if (parts[0] === "project" && parts[1]) {
    const projectId = safeDecode(parts[1]);
    if (parts[2] === "conv" && parts[3]) {
      return {
        kind: "conversation",
        projectId,
        conversationId: safeDecode(parts[3]),
      };
    }
    return { kind: "project", projectId };
  }
  return { kind: "overview" };
}

/** Parse a pathname (with seamless fallback for legacy `#/...` hash fragments at `/`). */
export function pathToRoom(pathname: string, hash?: string): ActiveRoom {
  const cleanPath = pathname.trim();
  if ((cleanPath === "" || cleanPath === "/") && hash?.startsWith("#/")) {
    const legacyParts = hash.replace(/^#\/?/, "").split("/").filter(Boolean);
    return segmentsToRoom(legacyParts);
  }
  const parts = cleanPath.split("/").filter(Boolean);
  return segmentsToRoom(parts);
}

/** Parse the current browser Location into an ActiveRoom. */
export function locationToRoom(loc: Location): ActiveRoom {
  return pathToRoom(loc.pathname, loc.hash);
}

/** Dashboard permissions are applied to URL restore, history and in-app navigation. */
export function canAccessRoom(room: ActiveRoom, role: "admin" | "user" | undefined): boolean {
  return role === "admin" || (room?.kind !== "agents" && room?.kind !== "settings");
}

export function accessibleRoom(room: ActiveRoom, role: "admin" | "user" | undefined): ActiveRoom {
  return canAccessRoom(room, role) ? room : { kind: "overview" };
}
