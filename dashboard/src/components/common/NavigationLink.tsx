import type { AnchorHTMLAttributes, MouseEvent } from "react";
import type { ActiveRoom } from "../../types";
import { DEFAULT_STUDIO_TOOL_ID } from "../../lib/studioTools";

export function roomHref(room: ActiveRoom): string {
  if (!room || room.kind === "overview") return "#/overview";
  if (room.kind === "settings") return "#/settings";
  if (room.kind === "studio") {
    const base = `#/studio/${room.toolId || DEFAULT_STUDIO_TOOL_ID}`;
    return room.projectId
      ? `${base}/${encodeURIComponent(room.projectId)}${room.viewMode === "office" ? "/office" : ""}`
      : base;
  }
  if (room.kind === "agents") return room.tab === "agents" ? "#/agents" : `#/agents/${room.tab}`;
  if (room.kind === "project") return `#/project/${room.projectId}`;
  if (room.kind === "conversation") return `#/project/${room.projectId}/conv/${room.conversationId}`;
  return `#/muse/${room.recipient}`;
}

export function NavigationLink({
  room, onClick, disabled, ...props
}: Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & { room: ActiveRoom; disabled?: boolean }) {
  function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    if (disabled) { event.preventDefault(); return; }
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
      (props.target && props.target !== "_self")) return;
    if (onClick) { event.preventDefault(); onClick(event); }
  }
  return <a {...props} style={{ textDecoration: "none", ...props.style }} href={roomHref(room)} aria-disabled={disabled || undefined} onClick={handleClick} />;
}
