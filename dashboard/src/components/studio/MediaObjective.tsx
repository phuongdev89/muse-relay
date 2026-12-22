import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { describeToolMediaObjective, getToolMediaObjective } from "../../lib/api";
import { useLang } from "../../lib/i18n";
import { EyeIcon, RefreshIcon, XIcon } from "../common/Icons";
import { Modal } from "../common/ui";
import {
  computeTrimmedPromptSha1,
  executeObjectiveDescribeWithSave,
  getCachedObjective,
  invalidateCachedObjective,
  setCachedObjective,
  subscribeObjective,
} from "./mediaObjectiveStore";
import { sanitizeObjectiveHtml } from "./sanitizeObjectiveHtml";

/** Returns true when regenerating an objective that already has content requires user confirmation. */
export function shouldConfirmObjectiveRegen(hasContent: boolean): boolean {
  return hasContent;
}

export function MediaObjective({ projectId, mediaKey, prompt, kind, hasCharacterReference, manualGen = false, unavailableReason, beforeDescribe }: {
  projectId: string;
  mediaKey: string;
  prompt: string;
  kind: "image" | "video";
  hasCharacterReference: boolean;
  manualGen?: boolean;
  unavailableReason?: string | null;
  beforeDescribe?: () => Promise<string | null>;
}) {
  const { t, lang } = useLang();
  const promptSha1 = useMemo(() => computeTrimmedPromptSha1(prompt), [prompt]);
  const [description, setDescription] = useState<string | null>(
    () => getCachedObjective(projectId, mediaKey, promptSha1) ?? null,
  );
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(() => getCachedObjective(projectId, mediaKey, promptSha1) === undefined);
  const [asking, setAsking] = useState(false);
  const [viewOpen, setViewOpen] = useState(false);
  const [confirmRegenOpen, setConfirmRegenOpen] = useState(false);
  const viewTitleId = useId();
  const confirmTitleId = useId();
  const request = useRef<AbortController | null>(null);
  const autoRequestedKey = useRef<string | null>(null);
  const latestPromptSha1Ref = useRef<string>(promptSha1);
  latestPromptSha1Ref.current = promptSha1;
  const prevPromptSha1Ref = useRef<string>(promptSha1);

  const runDescribe = useCallback(async (force: boolean, signal?: AbortSignal) => {
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt || unavailableReason) return;
    const targetProjectId = projectId;
    const targetMediaKey = mediaKey;
    const requestSha1 = computeTrimmedPromptSha1(trimmedPrompt);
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
    const outcome = await executeObjectiveDescribeWithSave({
      beforeSave: beforeDescribe,
      isStale: () => activeSignal.aborted || latestPromptSha1Ref.current !== requestSha1,
      runPost: () =>
        describeToolMediaObjective(targetProjectId, {
          media_key: targetMediaKey,
          prompt: trimmedPrompt,
          prompt_sha1: requestSha1,
          kind,
          language: lang,
          has_character_reference: hasCharacterReference,
          ...(force ? { force: true } : {}),
        }, activeSignal),
    });
    if (!outcome.ok) {
      if (outcome.stale) return;
      setError(outcome.saveError ?? null);
      setAsking(false);
      return;
    }
    const result = outcome.result;
    if (activeSignal.aborted || latestPromptSha1Ref.current !== requestSha1) return;
    if (result.description) {
      setCachedObjective(targetProjectId, targetMediaKey, result.description, requestSha1);
      setDescription(result.description);
    }
    setError(result.error);
    setAsking(false);
  }, [beforeDescribe, hasCharacterReference, kind, lang, mediaKey, projectId, prompt, unavailableReason]);

  useEffect(() => {
    return subscribeObjective(projectId, mediaKey, (nextDesc) => {
      setDescription(nextDesc);
      setError(null);
      setLoading(false);
    });
  }, [mediaKey, projectId]);

  useEffect(() => {
    if (prevPromptSha1Ref.current !== promptSha1) {
      prevPromptSha1Ref.current = promptSha1;
      invalidateCachedObjective(projectId, mediaKey);
    }
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const compositeKey = `${projectId}:${mediaKey}:${promptSha1}`;
    const expectedSha1 = promptSha1;
    const cached = getCachedObjective(projectId, mediaKey, expectedSha1);
    setDescription(cached ?? null);
    setError(null);
    setLoading(cached === undefined);
    setAsking(false);

    void getToolMediaObjective(projectId, mediaKey, controller.signal, expectedSha1).then(async (result) => {
      if (controller.signal.aborted || latestPromptSha1Ref.current !== expectedSha1) return;
      if (result.description) {
        setCachedObjective(projectId, mediaKey, result.description, expectedSha1);
      }
      setDescription(result.description ?? getCachedObjective(projectId, mediaKey, expectedSha1) ?? null);
      setError(result.error);
      setLoading(false);

      if (result.pending) {
        setAsking(true);
        let latest = result;
        while (latest.pending && !controller.signal.aborted && latestPromptSha1Ref.current === expectedSha1) {
          await new Promise<void>((resolve) => {
            const timer = window.setTimeout(resolve, 1500);
            controller.signal.addEventListener(
              "abort",
              () => {
                window.clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });
          if (controller.signal.aborted || latestPromptSha1Ref.current !== expectedSha1) return;
          latest = await getToolMediaObjective(projectId, mediaKey, controller.signal, expectedSha1);
          if (controller.signal.aborted || latestPromptSha1Ref.current !== expectedSha1) return;
          if (latest.description) {
            setCachedObjective(projectId, mediaKey, latest.description, expectedSha1);
            setDescription(latest.description);
          }
          setError(latest.error);
        }
        setAsking(false);
        return;
      }

      if (
        !manualGen &&
        !unavailableReason &&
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
  }, [manualGen, mediaKey, projectId, promptSha1, runDescribe, unavailableReason]);

  const sanitizedHtml = useMemo(
    () => (description ? sanitizeObjectiveHtml(description) : ""),
    [description],
  );

  const regenDisabled = Boolean(unavailableReason) || !prompt.trim() || loading || asking;
  const objectiveTitle = t(
    manualGen
      ? (kind === "image" ? "cf.branchImageObjective" : "cf.branchVideoObjective")
      : (kind === "image" ? "cf.imageObjective" : "cf.videoObjective"),
  );

  const handleGenClick = () => {
    if (regenDisabled) return;
    if (manualGen && shouldConfirmObjectiveRegen(Boolean(sanitizedHtml))) {
      setConfirmRegenOpen(true);
      return;
    }
    void runDescribe(true);
  };

  return (
    <>
      <section
        className={`cf-media-objective${manualGen ? " is-compact-gen" : ""}`}
        aria-label={objectiveTitle}
      >
        <div className="cf-media-objective-header">
          <strong>{objectiveTitle}</strong>
          <div className="cf-media-objective-actions">
            {manualGen && sanitizedHtml && (
              <button
                className="btn-ghost btn-xs cf-obj-view-btn"
                type="button"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => setViewOpen(true)}
                title={lang === "vi" ? `Xem toàn văn ${objectiveTitle}` : `View full ${objectiveTitle}`}
                aria-label={lang === "vi" ? `Xem ${objectiveTitle}` : `View ${objectiveTitle}`}
              >
                <EyeIcon size={12} />
                <span>View</span>
              </button>
            )}
            <button
              className={manualGen ? "btn-ghost btn-xs cf-obj-gen-btn" : "btn-ghost btn-xs"}
              type="button"
              disabled={regenDisabled}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={handleGenClick}
              title={unavailableReason ?? t("cf.regenObjective")}
              aria-label={manualGen && !sanitizedHtml ? `Gen ${objectiveTitle}` : t("cf.regenObjective")}
            >
              {manualGen && !sanitizedHtml ? (
                <span>{asking ? "..." : "Gen"}</span>
              ) : (
                <RefreshIcon size={13} className={asking ? "cf-spin" : undefined} />
              )}
            </button>
          </div>
        </div>
        {sanitizedHtml && (
          <div
            className={`cf-media-objective-body${manualGen ? " nowheel" : ""}`}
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

      {manualGen && (
        <>
          <Modal
            open={viewOpen}
            onClose={() => setViewOpen(false)}
            labelledBy={viewTitleId}
            dialogClassName="cf-objective-view-dialog"
          >
            <div className="cf-preview-head">
              <h2 id={viewTitleId}>{objectiveTitle}</h2>
              <button
                type="button"
                className="btn-ghost cf-preview-close"
                onClick={() => setViewOpen(false)}
                aria-label={t("common.close")}
                title={t("common.close")}
              >
                <XIcon size={15} />
              </button>
            </div>
            <div
              className="cf-objective-view-body"
              dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
            />
            <div className="actions">
              <button type="button" className="btn-ghost" onClick={() => setViewOpen(false)}>
                {t("common.close")}
              </button>
            </div>
          </Modal>

          <Modal
            open={confirmRegenOpen}
            onClose={() => setConfirmRegenOpen(false)}
            labelledBy={confirmTitleId}
          >
            <h2 id={confirmTitleId}>
              {lang === "vi" ? `Tạo lại ${objectiveTitle}?` : `Regenerate ${objectiveTitle}?`}
            </h2>
            <p className="lead">
              {lang === "vi"
                ? "Mục tiêu hiện tại đã có nội dung. Anh có chắc muốn gửi yêu cầu tạo lại và ghi đè nội dung này không?"
                : "This objective already has content. Send a request to regenerate and replace it?"}
            </p>
            <div className="actions">
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setConfirmRegenOpen(false)}
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setConfirmRegenOpen(false);
                  void runDescribe(true);
                }}
              >
                {lang === "vi" ? "Xác nhận Gen lại" : "Confirm regenerate"}
              </button>
            </div>
          </Modal>
        </>
      )}
    </>
  );
}
