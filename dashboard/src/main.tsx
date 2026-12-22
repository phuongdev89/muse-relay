import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { RefreshIcon, StarIcon } from "./components/common/Icons";
import { loadRuntimeConfig } from "./lib/config";
import { getStoredLang, translate } from "./lib/i18n";
import { applyTheme, getStoredTheme } from "./lib/theme";
import { TIMELINE_EMBED_PATH } from "./lib/timelineEmbed";
import { installMobilePwaGuards } from "./lib/mobilePwa";
import "./styles/tokens.css";
import "./styles/app.css";

// Safari's keyboard changes the visual viewport without resizing the layout viewport.
const mobilePwa = installMobilePwaGuards();
function syncVisualViewport() {
  const viewport = window.visualViewport;
  if (!mobilePwa && viewport && viewport.scale !== 1) return;
  const scale = mobilePwa ? (viewport?.scale ?? 1) : 1;
  const height = viewport ? viewport.height * scale : window.innerHeight;
  const top = scale === 1 ? Math.max(0, viewport?.offsetTop ?? 0) : 0;
  if (mobilePwa) {
    const editing = document.activeElement?.matches(
      "input:not([type=button]):not([type=submit]):not([type=checkbox]):not([type=radio]), textarea, [contenteditable]:not([contenteditable=false])",
    );
    const keyboardOpen = Boolean(editing && window.innerHeight - height > 100);
    document.documentElement.classList.toggle("pwa-keyboard-open", keyboardOpen);
    // Let CSS track the complete installed-app viewport when the keyboard closes.
    document.documentElement.style.setProperty("--app-viewport-height", keyboardOpen ? `${Math.round(height)}px` : "100dvh");
    document.documentElement.style.setProperty("--app-viewport-top", keyboardOpen ? `${Math.round(top)}px` : "0px");
    return;
  }
  document.documentElement.style.setProperty("--app-viewport-height", `${Math.round(height)}px`);
  document.documentElement.style.setProperty("--app-viewport-top", `${Math.round(top)}px`);
}
syncVisualViewport();
window.visualViewport?.addEventListener("resize", syncVisualViewport);
window.visualViewport?.addEventListener("scroll", syncVisualViewport);
window.addEventListener("resize", syncVisualViewport);
let orientationTimers: number[] = [];
window.addEventListener("orientationchange", () => {
  requestAnimationFrame(syncVisualViewport);
  // iOS publishes intermediate viewport sizes while rotating and moving its keyboard.
  orientationTimers.forEach(window.clearTimeout);
  orientationTimers = [300, 700].map((delay) => window.setTimeout(() => {
    if (mobilePwa) window.scrollTo(0, 0);
    syncVisualViewport();
  }, delay));
});
window.addEventListener("pageshow", syncVisualViewport);
document.addEventListener("focusin", () => requestAnimationFrame(syncVisualViewport));
document.addEventListener("focusout", () => requestAnimationFrame(syncVisualViewport));

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch((error) => console.error("PWA registration failed", error));
  });
}

function BootErrorCard({ message }: { message: string }) {
  const lang = getStoredLang();
  const t = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) =>
    translate(lang, key, vars);

  return (
    <section id="login-view" className="fade" role="alert">
      <div className="login-card">
        <div className="login-brand">
          <div className="login-emblem">
            <StarIcon size={20} />
          </div>
          <div className="login-brand-copy">
            <div className="wordmark">
              <span>Muse Relay</span>
              <span className="brand-pill">Command</span>
            </div>
            <span className="login-tag">{t("login.tagline")}</span>
          </div>
        </div>

        <h2 style={{ fontSize: "var(--text-md)", margin: "0 0 var(--space-2xs)" }}>
          {t("boot.configErrTitle")}
        </h2>
        <p className="sub">{t("boot.configErrLead")}</p>
        <div className="msg err">{t("common.errorPrefix", { err: message })}</div>

        <button
          type="button"
          className="btn"
          onClick={() => window.location.reload()}
        >
          <RefreshIcon size={14} />
          <span>{t("common.retry")}</span>
        </button>
      </div>
    </section>
  );
}

async function boot() {
  applyTheme(getStoredTheme());
  document.documentElement.lang = getStoredLang();

  const root = createRoot(document.getElementById("root")!);

  if (window.location.pathname === TIMELINE_EMBED_PATH) {
    const { default: TimelineEmbed } = await import("./components/studio/TimelineEmbed");
    document.title = "Preview Timeline";
    root.render(<StrictMode><TimelineEmbed /></StrictMode>);
    return;
  }

  // Dev-only QA harness: ?mock=1 serves fixture data via a fetch intercept —
  // no login, no backend. import.meta.env.DEV folds to `false` in
  // the production build, so this branch (and the dynamic import of the whole
  // dev/MockApp module) is dead-code eliminated and tree-shaken away.
  if (import.meta.env.DEV && new URLSearchParams(window.location.search).has("mock")) {
    const { installMockHarness, MockApp } = await import("./dev/MockApp");
    installMockHarness();
    await loadRuntimeConfig();
    root.render(
      <StrictMode>
        <MockApp />
      </StrictMode>,
    );
    return;
  }

  try {
    await loadRuntimeConfig();
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    root.render(
      <StrictMode>
        <BootErrorCard message={message} />
      </StrictMode>,
    );
  }
}

void boot();
