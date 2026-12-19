import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { describeToolMediaObjective, getToolMediaObjective } from "../../lib/api";
import { useLang } from "../../lib/i18n";
import { RefreshIcon } from "../common/Icons";
import { sanitizeObjectiveHtml } from "./sanitizeObjectiveHtml";

export function MediaObjective({ projectId, mediaKey, prompt, kind, hasCharacterReference, manualGen = false }: {
  projectId: string;
  mediaKey: string;
  prompt: string;
  kind: "image" | "video";
  hasCharacterReference: boolean;
  manualGen?: boolean;
}) {
  const { t, lang } = useLang();
  const [description, setDescription] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [asking, setAsking] = useState(false);
  const request = useRef<AbortController | null>(null);
  const autoRequestedKey = useRef<string | null>(null);

  const runDescribe = useCallback(async (force: boolean, signal?: AbortSignal) => {
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt) return;
    let controller: AbortController | null = null;
    let activeSignal = signal;
    if (!activeSignal) {
      request.current?.abort();
      controller = new AbortController();
      request.current = controller;
      activeSignal = controller.signal;
    }
    setAsking(true);
    setError(null);
    const result = await describeToolMediaObjective(projectId, {
      media_key: mediaKey,
      prompt: trimmedPrompt,
      kind,
      language: lang,
      has_character_reference: hasCharacterReference,
      ...(force ? { force: true } : {}),
    }, activeSignal);
    if (activeSignal.aborted) return;
    if (result.description) {
      setDescription(result.description);
    }
    setError(result.error);
    setAsking(false);
  }, [hasCharacterReference, kind, lang, mediaKey, projectId, prompt]);

  useEffect(() => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const compositeKey = `${projectId}:${mediaKey}`;
    setDescription(null);
    setError(null);
    setLoading(true);
    setAsking(false);

    void getToolMediaObjective(projectId, mediaKey, controller.signal).then(async (result) => {
      if (controller.signal.aborted) return;
      setDescription(result.description);
      setError(result.error);
      setLoading(false);

      if (
        !manualGen &&
        result.description === null &&
        !result.error &&
        prompt.trim() &&
        autoRequestedKey.current !== compositeKey
      ) {
        autoRequestedKey.current = compositeKey;
        await runDescribe(false, controller.signal);
      }
    });

    return () => {
      controller.abort();
      if (request.current === controller) {
        request.current = null;
      }
    };
  }, [manualGen, mediaKey, projectId, prompt, runDescribe]);

  const sanitizedHtml = useMemo(
    () => (description ? sanitizeObjectiveHtml(description) : ""),
    [description],
  );

  const regenDisabled = !prompt.trim() || loading || asking;

  return (
    <section
      className={`cf-media-objective${manualGen ? " is-compact-gen" : ""}`}
      aria-label={t(kind === "image" ? "cf.imageObjective" : "cf.videoObjective")}
    >
      <div className="cf-media-objective-header">
        <strong>{t(kind === "image" ? "cf.imageObjective" : "cf.videoObjective")}</strong>
        <button
          className={manualGen && !sanitizedHtml ? "btn-ghost btn-xs cf-obj-gen-btn" : "btn-ghost btn-xs"}
          type="button"
          disabled={regenDisabled}
          onClick={() => void runDescribe(true)}
          title={t("cf.regenObjective")}
          aria-label={manualGen && !sanitizedHtml ? `Gen ${t(kind === "image" ? "cf.imageObjective" : "cf.videoObjective")}` : t("cf.regenObjective")}
        >
          {manualGen && !sanitizedHtml ? (
            <span>{asking ? "..." : "Gen"}</span>
          ) : (
            <RefreshIcon size={13} className={asking ? "cf-spin" : undefined} />
          )}
        </button>
      </div>
      {sanitizedHtml && (
        <div
          className="cf-media-objective-body"
          aria-live="polite"
          dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
        />
      )}
      {loading && <p role="status">{t("cf.loadingObjective")}</p>}
      {!loading && asking && !sanitizedHtml && <p role="status">{t("cf.askingObjective")}</p>}
      {!loading && !asking && !sanitizedHtml && manualGen && (
        <div className="cf-media-objective-empty">
          <span>{prompt.trim() ? (lang === "vi" ? "Chưa có mục tiêu" : "No objective yet") : t("cf.noObjectivePrompt")}</span>
        </div>
      )}
      {!loading && !asking && !sanitizedHtml && !manualGen && !prompt.trim() && <p>{t("cf.noObjectivePrompt")}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
