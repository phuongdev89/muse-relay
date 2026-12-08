import { useEffect, useRef, useState } from "react";
import { renameConversation } from "../../lib/api";
import { useLang } from "../../lib/i18n";
import type { Conversation } from "../../types";
import { CheckIcon, XIcon } from "../common/Icons";
import { toast } from "../common/ui";

/**
 * Manages inline conversation rename state, 1..80 char trimmed validation,
 * and API persistence for both ConversationRoom and InspectorPanel.
 */
export function useConversationRename(
  conversationId: string,
  currentTitle: string,
  onRenamed?: (updated: Conversation) => void,
) {
  const { t } = useLang();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setEditing(false);
    setError("");
  }, [conversationId]);

  const start = () => {
    setDraft(currentTitle);
    setError("");
    setEditing(true);
  };

  const cancel = () => {
    if (saving) return;
    setEditing(false);
    setError("");
  };

  const updateDraft = (next: string) => {
    setDraft(next);
    if (error) setError("");
  };

  const save = async () => {
    if (saving) return;
    const trimmed = draft.trim();
    if (trimmed.length < 1 || trimmed.length > 80) {
      setError(t("convRoom.renameInvalid"));
      return;
    }
    if (trimmed === currentTitle) {
      setEditing(false);
      setError("");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const updated = await renameConversation(conversationId, trimmed);
      setEditing(false);
      onRenamed?.(updated);
      toast(t("convRoom.renameSaved"));
    } catch (err) {
      setError(
        t("convRoom.renameErr", {
          err: err instanceof Error ? err.message : t("api.failed"),
        }),
      );
    } finally {
      setSaving(false);
    }
  };

  return { editing, draft, saving, error, start, cancel, updateDraft, save };
}

/**
 * Inline form for renaming a conversation with Enter to save, Escape to cancel,
 * and trimmed length validation feedback.
 */
export function ConversationRenameInline(props: {
  draft: string;
  saving: boolean;
  error: string;
  onDraftChange: (next: string) => void;
  onSave: () => void;
  onCancel: () => void;
  className?: string;
}) {
  const { draft, saving, error, onDraftChange, onSave, onCancel, className } = props;
  const { t } = useLang();
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  return (
    <form
      className={className ? `conv-title-edit ${className}` : "conv-title-edit"}
      onSubmit={(e) => {
        e.preventDefault();
        onSave();
      }}
    >
      <div className="conv-title-edit-row">
        <input
          ref={inputRef}
          type="text"
          className="conv-title-input"
          value={draft}
          maxLength={80}
          disabled={saving}
          aria-label={t("convRoom.renamePlaceholder")}
          placeholder={t("convRoom.renamePlaceholder")}
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              onCancel();
            } else if (e.key === "Enter" && e.nativeEvent.isComposing) {
              e.preventDefault();
            }
          }}
        />
        <button
          type="submit"
          className="btn-ghost btn-icon-only conv-title-action"
          disabled={saving}
          title={t("common.save")}
          aria-label={t("common.save")}
        >
          <CheckIcon size={14} />
        </button>
        <button
          type="button"
          className="btn-ghost btn-icon-only conv-title-action"
          disabled={saving}
          onClick={onCancel}
          title={t("common.cancel")}
          aria-label={t("common.cancel")}
        >
          <XIcon size={14} />
        </button>
      </div>
      {error && (
        <span className="conv-title-err" role="alert">
          {error}
        </span>
      )}
    </form>
  );
}
