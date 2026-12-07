import { useEffect, useRef, useState } from "react";
import { describeToolMediaObjective, getToolMediaObjective } from "../../lib/api";
import { useLang } from "../../lib/i18n";

export function MediaObjective({ projectId, mediaKey, prompt, kind, hasCharacterReference }: {
  projectId: string;
  mediaKey: string;
  prompt: string;
  kind: "image" | "video";
  hasCharacterReference: boolean;
}) {
  const { t, lang } = useLang();
  const [description, setDescription] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [asking, setAsking] = useState(false);
  const request = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    void getToolMediaObjective(projectId, mediaKey, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setDescription(result.description);
      setError(result.error);
      setLoading(false);
    });
    return () => request.current?.abort();
  }, [projectId, mediaKey]);

  const ask = async () => {
    if (!prompt || asking) return;
    const controller = new AbortController();
    request.current = controller;
    setAsking(true);
    setError(null);
    const result = await describeToolMediaObjective(projectId, {
      media_key: mediaKey,
      prompt,
      kind,
      language: lang,
      has_character_reference: hasCharacterReference,
    }, controller.signal);
    if (controller.signal.aborted) return;
    setDescription(result.description);
    setError(result.error);
    setAsking(false);
  };

  return (
    <section className="cf-media-objective" aria-label={t(kind === "image" ? "cf.imageObjective" : "cf.videoObjective")}>
      <div className="cf-media-objective-header">
        <strong>{t(kind === "image" ? "cf.imageObjective" : "cf.videoObjective")}</strong>
        {!description && !loading && (
          <button className="btn-ghost btn-sm" type="button" disabled={!prompt || asking} onClick={() => void ask()}>
            {t(asking ? "cf.askingObjective" : "cf.askObjective")}
          </button>
        )}
      </div>
      {description && <p aria-live="polite">{description}</p>}
      {loading && <p role="status">{t("cf.loadingObjective")}</p>}
      {!loading && !description && !prompt && <p>{t("cf.noObjectivePrompt")}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
