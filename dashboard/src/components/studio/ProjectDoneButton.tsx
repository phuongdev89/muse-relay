import { useState } from "react";
import { updateToolProject } from "../../lib/api";
import { tNow, useLang } from "../../lib/i18n";
import type { ToolProject, ToolProjectStatus } from "../../types";
import { CheckIcon } from "../common/Icons";
import { toast } from "../common/ui";
import "./ProjectDoneButton.css";

export interface ProjectDoneButtonProps {
  project: ToolProject;
  onUpdated: (updated: ToolProject) => void;
  onError?: (err: string) => void;
  className?: string;
  size?: "sm" | "md";
  confirmChange?: boolean;
}

/** Shared toggle button to mark a CinemaFlow project Done (hiding it from 3D Office) or reopen it. */
export function ProjectDoneButton({
  project,
  onUpdated,
  onError,
  className,
  size = "sm",
  confirmChange = false,
}: ProjectDoneButtonProps) {
  const { t } = useLang();
  const [saving, setSaving] = useState(false);
  const [inlineError, setInlineError] = useState("");

  const isDone = project.status === "done";

  async function handleToggle() {
    if (saving) return;
    if (confirmChange && !window.confirm(t(isDone ? "studio.confirmReopenProject" : "studio.confirmMarkDone", {
      name: project.name,
    }))) return;
    setSaving(true);
    setInlineError("");
    const nextStatus: ToolProjectStatus = isDone ? "active" : "done";
    const res = await updateToolProject(project.id, { status: nextStatus });
    setSaving(false);

    if (res.error || !res.project) {
      const msg = res.error || tNow("api.failed");
      setInlineError(msg);
      if (onError) {
        onError(msg);
      } else {
        toast(t("studio.errUpdateStatus", { err: msg }));
      }
      return;
    }

    onUpdated(res.project);
    toast(
      nextStatus === "done"
        ? t("studio.markedDoneToast", { name: res.project.name })
        : t("studio.reopenedToast", { name: res.project.name }),
    );
  }

  const sizeClass = size === "sm" ? " btn-sm" : "";
  const classes = [
    `btn-ghost${sizeClass}`,
    "project-done-btn",
    isDone ? "is-done" : "",
    saving ? "is-saving" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const defaultTitle = isDone ? t("studio.reopenProject") : t("studio.markDoneHint");

  return (
    <button
      type="button"
      className={classes}
      disabled={saving}
      aria-pressed={isDone}
      aria-label={isDone ? t("studio.reopenProject") : t("studio.markDone")}
      title={inlineError || defaultTitle}
      onClick={() => void handleToggle()}
    >
      <CheckIcon size={size === "sm" ? 13 : 15} />
      <span>{isDone ? t("studio.doneActive") : t("studio.markDone")}</span>
    </button>
  );
}
