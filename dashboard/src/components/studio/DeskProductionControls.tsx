import { useRef, useState } from "react";
import { controlDeskProduction } from "../../lib/api";
import { deskProductionStatusLabels } from "../../lib/deskProduction";
import { useLang } from "../../lib/i18n";
import { formatDeskOperator } from "../../lib/studioTools";
import type { DeskProductionAction, DeskProductionStatus, ToolProject } from "../../types";
import { NavigationLink } from "../common/NavigationLink";

export interface DeskCanvasProductionControls {
  status: DeskProductionStatus;
  onRefresh: () => Promise<void>;
}

export function DeskProductionControls({
  project,
  status,
  onRefresh,
  beforeResume,
}: DeskCanvasProductionControls & {
  project: ToolProject;
  beforeResume?: () => Promise<string | null>;
}) {
  const { t } = useLang();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const production = project.desk_production;
  const canPause = status === "active";
  const canResume = status === "paused" || status === "disconnected";
  const canStop = canPause || canResume || status === "resume_pending";

  async function run(action: DeskProductionAction) {
    if (busyRef.current || !production?.session_id) return;
    if (action === "stop") {
      if (!window.confirm(t("cf.deskStopFirstConfirm"))) return;
      if (!window.confirm(t("cf.deskStopFinalConfirm"))) return;
    }
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      if (action === "resume" && beforeResume) {
        const saveError = await beforeResume();
        if (saveError) {
          setError(saveError);
          return;
        }
      }
      const result = await controlDeskProduction(project.id, action, production);
      if (result.error) setError(result.error);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("api.failed"));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="cf-field cf-desk-production">
      <div className="cf-field-row">
        <strong>{formatDeskOperator(project)}</strong>
        <span className={`cf-node-badge ${canPause ? "ok" : status === "disconnected" ? "warn" : "cyan"}`} role="status">
          {t(deskProductionStatusLabels[status])}
        </span>
      </div>
      {production?.session_id && canStop && (
        <div className="cf-desk-tier-row">
          {(canPause || canResume) && (
            <button className="btn btn-sm" type="button" disabled={busy} onClick={() => void run(canPause ? "pause" : "resume")}>
              {canPause ? t("cf.deskPause") : t("cf.deskResume")}
            </button>
          )}
          <button className="btn btn-sm btn-danger" type="button" disabled={busy} onClick={() => void run("stop")}>
            {t("cf.deskStop")}
          </button>
        </div>
      )}
      {production?.chat_project_id && production.conversation_id && (
        <NavigationLink
          room={{ kind: "conversation", projectId: production.chat_project_id, conversationId: production.conversation_id }}
          className="btn-ghost btn-sm"
        >
          {t("cf.deskGroupChat")}
        </NavigationLink>
      )}
      {error && <div className="cf-error-banner" role="alert">{error}</div>}
    </div>
  );
}
