import { useCallback, useEffect, useRef, useState } from "react";
import { getTimelineEmbedNote, saveTimelineEmbedNote } from "../../lib/api";

type SavePhase = "idle" | "loading" | "dirty" | "saving" | "saved" | "error";

const AUTOSAVE_DEBOUNCE_MS = 500;

export function TimelineEmbedNote({ noteToken }: { noteToken: string | null }) {
  const [note, setNote] = useState("");
  const [phase, setPhase] = useState<SavePhase>(noteToken ? "loading" : "idle");
  const [errorText, setErrorText] = useState("");
  const lastSavedRef = useRef("");
  const latestNoteRef = useRef("");
  const timerRef = useRef<number | null>(null);
  const saveSeqRef = useRef(0);

  useEffect(() => {
    latestNoteRef.current = note;
  }, [note]);

  useEffect(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (!noteToken) {
      setNote("");
      lastSavedRef.current = "";
      latestNoteRef.current = "";
      setPhase("idle");
      setErrorText("");
      return;
    }

    let cancelled = false;
    setPhase("loading");
    setErrorText("");
    void getTimelineEmbedNote(noteToken).then((res) => {
      if (cancelled) return;
      if (res.error) {
        setPhase("error");
        setErrorText("Không tải được chú thích.");
        return;
      }
      const loaded = res.note ?? "";
      lastSavedRef.current = loaded;
      latestNoteRef.current = loaded;
      setNote(loaded);
      setPhase("idle");
    });

    return () => {
      cancelled = true;
    };
  }, [noteToken]);

  const flushSave = useCallback(async (textToSave: string) => {
    if (!noteToken) return;
    if (textToSave === lastSavedRef.current) {
      setPhase((prev) => (prev === "dirty" ? "saved" : prev));
      return;
    }
    const seq = ++saveSeqRef.current;
    setPhase("saving");
    setErrorText("");
    const res = await saveTimelineEmbedNote(noteToken, textToSave);
    if (seq !== saveSeqRef.current) return;
    if (res.error) {
      setPhase("error");
      setErrorText("Không lưu được chú thích.");
      return;
    }
    lastSavedRef.current = res.note ?? textToSave;
    setPhase(latestNoteRef.current === lastSavedRef.current ? "saved" : "dirty");
  }, [noteToken]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleChange = (nextValue: string) => {
    setNote(nextValue);
    latestNoteRef.current = nextValue;
    if (!noteToken) return;
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    if (nextValue === lastSavedRef.current) {
      setPhase("saved");
      return;
    }
    setPhase("dirty");
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void flushSave(latestNoteRef.current);
    }, AUTOSAVE_DEBOUNCE_MS);
  };

  const handleBlur = () => {
    if (!noteToken) return;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (latestNoteRef.current !== lastSavedRef.current) {
      void flushSave(latestNoteRef.current);
    }
  };

  const statusLabel =
    phase === "loading" ? "Đang tải…"
    : phase === "dirty" ? "Chưa lưu…"
    : phase === "saving" ? "Đang lưu…"
    : phase === "saved" ? "Đã lưu"
    : phase === "error" ? (errorText || "Lỗi lưu")
    : "";

  return (
    <section className="embed-note-box" aria-label="Chú thích timeline">
      <div className="embed-note-header">
        <label htmlFor="embed-timeline-note" className="embed-note-label">
          Chú thích
        </label>
        {statusLabel && (
          <span className={`embed-note-status${phase === "error" ? " error" : phase === "saved" ? " saved" : ""}`} role="status">
            {statusLabel}
          </span>
        )}
      </div>
      <textarea
        id="embed-timeline-note"
        className="embed-note-input"
        rows={3}
        maxLength={10000}
        disabled={!noteToken || phase === "loading"}
        value={note}
        onChange={(e) => handleChange(e.target.value)}
        onBlur={handleBlur}
        placeholder={
          noteToken
            ? "Gõ nội dung chú thích cho timeline này (tự động lưu)…"
            : "Link chia sẻ cũ chưa hỗ trợ lưu chú thích. Hãy tạo lại link chia sẻ mới từ Timeline."
        }
      />
    </section>
  );
}
