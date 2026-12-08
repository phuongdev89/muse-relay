import { useEffect, useState } from "react";
import { DownloadIcon, XIcon } from "../common/Icons";
import { useLang } from "../../lib/i18n";

interface InstallEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

const DISMISS_KEY = "mr_pwa_dismissed_until";
const INSTALL_EVENT = "relay:pwa-installable";
let installEvent: InstallEvent | null = null;
const isIos = () => /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isStandalone = () => window.matchMedia("(display-mode: standalone)").matches ||
  Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
const isTouchDevice = () => isIos() || /Android|Mobile|Tablet/i.test(navigator.userAgent) ||
  (navigator.maxTouchPoints > 0 && window.matchMedia("(pointer: coarse)").matches);

window.addEventListener("beforeinstallprompt", (event) => {
  if (!isTouchDevice() || isStandalone()) return;
  event.preventDefault();
  installEvent = event as InstallEvent;
  window.dispatchEvent(new Event(INSTALL_EVENT));
});

export function PwaInstallPrompt() {
  const { lang } = useLang();
  const [visible, setVisible] = useState(false);
  const [instructions, setInstructions] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [nativeInstall, setNativeInstall] = useState(Boolean(installEvent));
  useEffect(() => {
    const update = () => {
      let dismissed = false;
      try { dismissed = Number(localStorage.getItem(DISMISS_KEY) || 0) > Date.now(); }
      catch { /* Storage may be disabled in private browsing. */ }
      setVisible(isTouchDevice() && !isStandalone() && !dismissed);
      setNativeInstall(Boolean(installEvent));
    };
    const installed = () => { installEvent = null; setVisible(false); };
    update();
    window.addEventListener(INSTALL_EVENT, update);
    window.addEventListener("appinstalled", installed);
    const displayMode = window.matchMedia("(display-mode: standalone)");
    displayMode.addEventListener("change", update);
    return () => {
      window.removeEventListener(INSTALL_EVENT, update);
      window.removeEventListener("appinstalled", installed);
      displayMode.removeEventListener("change", update);
    };
  }, []);
  function dismiss() {
    try { localStorage.setItem(DISMISS_KEY, String(Date.now() + 7 * 24 * 3600_000)); }
    catch { /* Dismissal still works in this tab. */ }
    setVisible(false);
  }
  async function install() {
    if (!installEvent) { setInstructions((value) => !value); return; }
    const pending = installEvent;
    installEvent = null;
    setInstalling(true);
    try {
      await pending.prompt();
      const result = await pending.userChoice;
      if (result.outcome === "accepted") setVisible(false);
      else dismiss();
    } catch {
      setInstructions(true);
      setNativeInstall(false);
    } finally { setInstalling(false); }
  }
  if (!visible) return null;
  const vi = lang === "vi";
  return <aside className="pwa-install-prompt" aria-label={vi ? "Cài Muse Relay" : "Install Muse Relay"}>
    <div className="pwa-install-copy">
      <strong>{vi ? "Cài Muse Relay" : "Install Muse Relay"}</strong>
      <span>{vi ? "Mở từ màn hình chính, dùng trọn màn hình." : "Open from your home screen in a full window."}</span>
      {instructions && <p>{isIos()
        ? (vi ? "Chạm Chia sẻ → Thêm vào Màn hình chính → Thêm." : "Tap Share → Add to Home Screen → Add.")
        : (vi ? "Mở menu trình duyệt → Cài ứng dụng hoặc Thêm vào Màn hình chính." : "Open the browser menu → Install app or Add to Home screen.")}</p>}
    </div>
    <button type="button" className="btn btn-sm" disabled={installing} onClick={() => void install()}>
      <DownloadIcon size={16} /><span>{nativeInstall ? (vi ? "Cài đặt" : "Install") : (vi ? "Cách cài" : "How to install")}</span>
    </button>
    <button type="button" className="btn-quiet" onClick={dismiss}
      title={vi ? "Để sau" : "Later"} aria-label={vi ? "Để sau" : "Later"}><XIcon size={16} /></button>
  </aside>;
}
