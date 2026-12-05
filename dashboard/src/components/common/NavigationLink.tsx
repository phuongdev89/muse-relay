import type { AnchorHTMLAttributes, MouseEvent } from "react";
import { roomToPath } from "../../lib/routes";
import type { ActiveRoom } from "../../types";

export const roomHref = roomToPath;

function withMockSearch(path: string): string {
  if (!import.meta.env.DEV || typeof window === "undefined") return path;
  const search = window.location.search;
  return new URLSearchParams(search).has("mock") ? `${path}${search}` : path;
}

export function NavigationLink({
  room, onClick, disabled, ...props
}: Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & { room: ActiveRoom; disabled?: boolean }) {
  const targetPath = roomHref(room);
  const href = withMockSearch(targetPath);

  function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    if (disabled) { event.preventDefault(); return; }
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
      (props.target && props.target !== "_self")) return;
    event.preventDefault();
    if (onClick) {
      onClick(event);
      return;
    }
    if (window.location.pathname !== targetPath || Boolean(window.location.hash)) {
      history.pushState(null, "", href);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }
  }
  return <a {...props} style={{ textDecoration: "none", ...props.style }} href={href} aria-disabled={disabled || undefined} onClick={handleClick} />;
}
