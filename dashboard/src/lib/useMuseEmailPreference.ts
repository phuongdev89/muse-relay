import { useSyncExternalStore } from "react";

const STORAGE_KEY = "mr_hide_muse_email";
const CHANGE_EVENT = "relay:muse-email-preference";
let fallback = false;

function readPreference(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return fallback;
  }
}

function subscribe(notify: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY || event.key === null) notify();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(CHANGE_EVENT, notify);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(CHANGE_EVENT, notify);
  };
}

export function useHideMuseEmail(): boolean {
  return useSyncExternalStore(subscribe, readPreference, () => false);
}

export function setHideMuseEmail(hidden: boolean): void {
  fallback = hidden;
  try {
    localStorage.setItem(STORAGE_KEY, hidden ? "1" : "0");
  } catch {
    // The preference remains available in the current tab.
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}
