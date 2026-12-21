import { useState } from "react";
import { loginOwner, type MuseApiMode, type OwnerUser } from "../../lib/api";
import { useLang } from "../../lib/i18n";
import { useTheme } from "../../lib/theme";
import { MoonIcon, StarIcon, SunIcon } from "../common/Icons";
import { ErrorMsg, LangToggle, setButtonBusy } from "../common/ui";

export function LoginView({ onSignedIn }: { onSignedIn: (user: OwnerUser) => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [apiMode, setApiMode] = useState<MuseApiMode | "">("");
  const [error, setError] = useState("");
  const { theme, toggleTheme } = useTheme();
  const { t, lang } = useLang();
  const vi = lang === "vi";

  async function submit() {
    if (!apiMode) return;
    setError("");
    const btn = document.getElementById("login-btn") as HTMLButtonElement | null;
    const undo = setButtonBusy(btn, t("login.signingIn"));
    const { user, error } = await loginOwner(email.trim(), password, apiMode);
    undo();
    if (error || !user) {
      const message = error === "muse2api_unconfigured"
        ? (vi ? "Muse2API chưa được cấu hình trong .env." : "Muse2API is not configured in .env.")
        : error === "muse2api_owner_required"
          ? (vi ? "Chế độ Muse2API dành cho chủ workspace." : "Muse2API is available to the workspace owner.")
          : error ?? t("api.failed");
      setError(t("common.errorPrefix", { err: message }));
      return;
    }
    onSignedIn(user);
  }

  return (
    <section id="login-view" className="fade">
      <div className="login-corner-controls">
        <LangToggle compact />
        <button
          type="button"
          className="login-theme-btn"
          onClick={toggleTheme}
          aria-label={theme === "dark" ? t("login.toLightAria") : t("login.toDarkAria")}
          title={theme === "dark" ? t("login.lightTitle") : t("login.darkTitle")}
        >
          {theme === "dark" ? <SunIcon size={15} /> : <MoonIcon size={15} />}
          <span>{theme === "dark" ? t("login.light") : t("login.dark")}</span>
        </button>
      </div>

      <form className="login-card" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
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

        <p className="sub">{t("login.sub")}</p>

        <label htmlFor="email">{t("login.emailLabel")}</label>
        <input
          id="email"
          type="email"
          required
          autoComplete="username"
          placeholder="owner@domain.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />

        <label htmlFor="password">{t("login.passwordLabel")}</label>
        <input
          id="password"
          type="password"
          required
          autoComplete="current-password"
          placeholder="••••••••"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />

        <label htmlFor="muse-api-mode">{vi ? "Chế độ API" : "API mode"}</label>
        <select id="muse-api-mode" value={apiMode} required onChange={(event) => {
          setApiMode(event.target.value === "muse2api" ? "muse2api" : "muse4ai");
        }}>
          <option value="" disabled>{vi ? "Chọn API để đăng nhập" : "Choose an API to sign in"}</option>
          <option value="muse4ai">Muse4AI (M4A)</option>
          <option value="muse2api">Muse2API (M2A)</option>
        </select>

        <button id="login-btn" className="btn" type="submit">
          {t("login.submit")}
        </button>
        <ErrorMsg text={error} />
      </form>
    </section>
  );
}
