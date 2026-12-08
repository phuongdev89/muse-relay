import { useCallback, useEffect, useState } from "react";

export const RAIL_COLLAPSED_KEY = "mr_rail_collapsed";
const CHANGE_EVENT = "relay:rail-preference";

function readPreference(): boolean {
  try { return localStorage.getItem(RAIL_COLLAPSED_KEY) === "1"; }
  catch { return false; }
}

export function useRailPreference(): [boolean, () => void] {
  const [collapsed, setCollapsed] = useState(readPreference);
  useEffect(() => {
    const sync = () => setCollapsed(readPreference());
    const onStorage = (event: StorageEvent) => {
      if (event.key === RAIL_COLLAPSED_KEY || event.key === null) sync();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(CHANGE_EVENT, sync);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(CHANGE_EVENT, sync);
    };
  }, []);
  const toggle = useCallback(() => {
    let next = !collapsed;
    let stored = false;
    try {
      next = localStorage.getItem(RAIL_COLLAPSED_KEY) !== "1";
      localStorage.setItem(RAIL_COLLAPSED_KEY, next ? "1" : "0");
      stored = true;
    }
    catch { /* The current tab still works when storage is unavailable. */ }
    setCollapsed(next);
    if (stored) window.dispatchEvent(new Event(CHANGE_EVENT));
  }, [collapsed]);
  return [collapsed, toggle];
}
