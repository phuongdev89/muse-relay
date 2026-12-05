import { setHideMuseEmail, useHideMuseEmail } from "../../lib/useMuseEmailPreference";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  fetchRuntimeSettings,
  resetRuntimeSettings,
  updateRuntimeSettings,
} from "../../lib/api";
import { useLang } from "../../lib/i18n";
import type { RuntimeSettingMeta } from "../../types";
import { EyeOffIcon, SettingsIcon } from "../common/Icons";
import "./RuntimeSettingsView.css";

interface RuntimeSettingsViewProps {
  onError?: (msg: string) => void;
}

function isMsSetting(item: RuntimeSettingMeta): boolean {
  return item.key.toLowerCase().endsWith("_ms");
}

function toDisplayValue(item: RuntimeSettingMeta, rawMs: number): number {
  return isMsSetting(item) ? rawMs / 1000 : rawMs;
}

function toServerValue(item: RuntimeSettingMeta, displayVal: number): number {
  return isMsSetting(item) ? Math.round(displayVal * 1000) : displayVal;
}

export function RuntimeSettingsView({ onError }: RuntimeSettingsViewProps) {
  const { lang } = useLang();
  const hideMuseEmail = useHideMuseEmail();
  const [settings, setSettings] = useState<RuntimeSettingMeta[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const applyLoadedSettings = useCallback((items: RuntimeSettingMeta[]) => {
    setSettings(items);
    const nextDrafts: Record<string, string> = {};
    for (const item of items) {
      nextDrafts[item.key] = String(toDisplayValue(item, item.value));
    }
    setDrafts(nextDrafts);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setStatusMsg(null);
    const { settings: loaded, error } = await fetchRuntimeSettings();
    setLoading(false);
    if (error) {
      setStatusMsg({ kind: "err", text: error });
      onError?.(error);
      return;
    }
    applyLoadedSettings(loaded);
  }, [applyLoadedSettings, onError]);

  useEffect(() => {
    void load();
  }, [load]);

  const grouped = useMemo(() => {
    const map = new Map<string, RuntimeSettingMeta[]>();
    for (const item of settings) {
      const cat = item.category || "General";
      const list = map.get(cat) ?? [];
      list.push(item);
      map.set(cat, list);
    }
    return Array.from(map.entries());
  }, [settings]);

  const dirtyPatch = useMemo(() => {
    const patch: Record<string, number> = {};
    for (const item of settings) {
      const raw = drafts[item.key];
      if (raw === undefined) continue;
      const num = Number(raw);
      if (!Number.isFinite(num)) continue;
      const serverNum = toServerValue(item, num);
      if (serverNum !== item.value) {
        patch[item.key] = serverNum;
      }
    }
    return patch;
  }, [drafts, settings]);

  const hasChanges = Object.keys(dirtyPatch).length > 0;

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!hasChanges || saving || resetting) return;

    for (const item of settings) {
      const raw = drafts[item.key];
      const num = Number(raw);
      if (raw === "" || !Number.isFinite(num)) {
        setStatusMsg({
          kind: "err",
          text:
            lang === "vi"
              ? `Giá trị không hợp lệ cho "${item.labelVi}".`
              : `Invalid numeric value for "${item.labelEn}".`,
        });
        return;
      }
      const serverNum = toServerValue(item, num);
      if (serverNum < item.min || serverNum > item.max) {
        const unit = isMsSetting(item) ? "s" : "";
        const minDisp = toDisplayValue(item, item.min);
        const maxDisp = toDisplayValue(item, item.max);
        setStatusMsg({
          kind: "err",
          text:
            lang === "vi"
              ? `"${item.labelVi}" phải nằm trong khoảng ${minDisp}${unit} – ${maxDisp}${unit}.`
              : `"${item.labelEn}" must be between ${minDisp}${unit} and ${maxDisp}${unit}.`,
        });
        return;
      }
    }

    setSaving(true);
    setStatusMsg(null);
    const { settings: updated, error } = await updateRuntimeSettings(dirtyPatch);
    setSaving(false);
    if (error) {
      setStatusMsg({ kind: "err", text: error });
      onError?.(error);
      return;
    }
    applyLoadedSettings(updated);
    setStatusMsg({
      kind: "ok",
      text: lang === "vi" ? "Đã lưu cài đặt runtime." : "Runtime settings saved.",
    });
  }

  async function handleReset() {
    if (saving || resetting) return;
    setResetting(true);
    setStatusMsg(null);
    const { settings: updated, error } = await resetRuntimeSettings();
    setResetting(false);
    if (error) {
      setStatusMsg({ kind: "err", text: error });
      onError?.(error);
      return;
    }
    applyLoadedSettings(updated);
    setStatusMsg({
      kind: "ok",
      text: lang === "vi" ? "Đã khôi phục về mặc định." : "Reset to default values.",
    });
  }

  return (
    <div
      className="view-shell"
      style={{
        flex: 1,
        minHeight: 0,
        width: "100%",
        height: "100%",
        overflowY: "auto",
        padding: "24px 28px",
      }}
    >
      <div style={{ maxWidth: 920, margin: "0 auto" }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 16,
            marginBottom: 20,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <SettingsIcon size={20} />
            <div>
              <h1 style={{ margin: 0, fontSize: 20, fontWeight: 700 }}>
                {lang === "vi" ? "Cài đặt Runtime" : "Runtime Settings"}
              </h1>
              <p style={{ margin: "4px 0 0", fontSize: 13, opacity: 0.72 }}>
                {lang === "vi"
                  ? "Điều chỉnh các tham số vận hành của server theo thời gian thực."
                  : "Adjust server runtime parameters live without restarting."}
              </p>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <button
              type="button"
              className="btn-quiet"
              onClick={() => void handleReset()}
              disabled={loading || saving || resetting}
            >
              {resetting
                ? lang === "vi"
                  ? "Đang đặt lại..."
                  : "Resetting..."
                : lang === "vi"
                  ? "Khôi phục mặc định"
                  : "Reset to Defaults"}
            </button>
            <button
              type="submit"
              form="runtime-settings-form"
              className="btn-primary"
              disabled={loading || saving || resetting || !hasChanges}
            >
              {saving
                ? lang === "vi"
                  ? "Đang lưu..."
                  : "Saving..."
                : lang === "vi"
                  ? "Lưu thay đổi"
                  : "Save Changes"}
            </button>
          </div>
        </div>

        <button
          type="button"
          className="runtime-privacy"
          role="switch"
          aria-checked={hideMuseEmail}
          aria-labelledby="runtime-muse-email-label"
          aria-describedby="runtime-muse-email-hint"
          onClick={() => setHideMuseEmail(!hideMuseEmail)}
        >
          <span className="runtime-privacy-icon" aria-hidden="true"><EyeOffIcon size={18} /></span>
          <span className="runtime-privacy-copy">
            <span id="runtime-muse-email-label">
              {lang === "vi" ? "Ẩn email của Muse" : "Hide Muse email addresses"}
            </span>
            <span id="runtime-muse-email-hint">
              {lang === "vi" ? "Chỉ hiển thị tên miền, ví dụ " : "Show only the domain, e.g. "}
              <code>****@domain.com</code>
            </span>
          </span>
          <span className="runtime-privacy-track" aria-hidden="true" />
        </button>

        {statusMsg && (
          <div
            role="status"
            style={{
              marginBottom: 16,
              padding: "10px 14px",
              borderRadius: 8,
              fontSize: 13,
              border: "1px solid",
              borderColor:
                statusMsg.kind === "ok"
                  ? "rgba(34, 197, 94, 0.35)"
                  : "rgba(239, 68, 68, 0.35)",
              background:
                statusMsg.kind === "ok"
                  ? "rgba(34, 197, 94, 0.1)"
                  : "rgba(239, 68, 68, 0.1)",
            }}
          >
            {statusMsg.text}
          </div>
        )}

        {loading ? (
          <div style={{ padding: 24, opacity: 0.7, fontSize: 14 }}>
            {lang === "vi" ? "Đang tải cài đặt..." : "Loading settings..."}
          </div>
        ) : (
          <form id="runtime-settings-form" onSubmit={(e) => void handleSave(e)}>
            <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
              {grouped.map(([category, items]) => (
                <section
                  key={category}
                  style={{
                    border: "1px solid var(--border, rgba(255,255,255,0.1))",
                    borderRadius: 12,
                    padding: 18,
                    background: "var(--surface-2, rgba(255,255,255,0.02))",
                  }}
                >
                  <h2
                    style={{
                      margin: "0 0 14px",
                      fontSize: 14,
                      fontWeight: 700,
                      textTransform: "uppercase",
                      letterSpacing: "0.04em",
                      opacity: 0.85,
                    }}
                  >
                    {category}
                  </h2>

                  <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                    {items.map((item) => {
                      const rawLabel = lang === "vi" ? item.labelVi : item.labelEn;
                      const label = isMsSetting(item)
                        ? rawLabel.replace(/\(ms\)/gi, "(s)")
                        : rawLabel;
                      const desc = lang === "vi" ? item.descriptionVi : item.descriptionEn;
                      const inputId = `runtime-setting-${item.key}`;
                      return (
                        <div
                          key={item.key}
                          style={{
                            display: "grid",
                            gridTemplateColumns: "1fr 180px",
                            gap: 16,
                            alignItems: "center",
                            paddingTop: 12,
                            borderTop: "1px solid var(--border, rgba(255,255,255,0.06))",
                          }}
                        >
                          <div>
                            <label
                              htmlFor={inputId}
                              style={{
                                display: "block",
                                fontSize: 14,
                                fontWeight: 600,
                                marginBottom: 4,
                              }}
                            >
                              {label}
                            </label>
                            <div style={{ fontSize: 12.5, opacity: 0.75, lineHeight: 1.45 }}>
                              {desc}
                            </div>
                            <div style={{ fontSize: 11.5, opacity: 0.55, marginTop: 4 }}>
                              <code>{item.key}</code> ·{" "}
                              {lang === "vi" ? "Mặc định" : "Default"}:{" "}
                              {toDisplayValue(item, item.defaultValue)}
                              {isMsSetting(item) ? "s" : ""} ·{" "}
                              {lang === "vi" ? "Khoảng" : "Range"}:{" "}
                              {toDisplayValue(item, item.min)}
                              {isMsSetting(item) ? "s" : ""} –{" "}
                              {toDisplayValue(item, item.max)}
                              {isMsSetting(item) ? "s" : ""}
                            </div>
                          </div>

                          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                            <input
                              id={inputId}
                              type="number"
                              min={toDisplayValue(item, item.min)}
                              max={toDisplayValue(item, item.max)}
                              step={isMsSetting(item) ? "any" : 1}
                              value={drafts[item.key] ?? ""}
                              onChange={(e) => {
                                const val = e.target.value;
                                setDrafts((prev) => ({ ...prev, [item.key]: val }));
                              }}
                                style={{
                                width: "100%",
                                padding: "8px 10px",
                                borderRadius: 8,
                                border: "1px solid var(--border, rgba(255,255,255,0.16))",
                                background: "var(--surface-1, rgba(0,0,0,0.2))",
                                color: "inherit",
                                fontSize: 14,
                              }}
                            />
                            {isMsSetting(item) && (
                              <span style={{ fontSize: 13, opacity: 0.7, fontWeight: 600 }}>s</span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
