import { useEffect, useMemo, useState } from "react";
import { listKocs, materializeKocRefs } from "../../lib/api";
import { useLang } from "../../lib/i18n";
import type { CinemaFlowMediaRef, Koc } from "../../types";
import { CheckIcon, UsersIcon } from "../common/Icons";
import { Chip, ErrorMsg, Modal, toast } from "../common/ui";
import "./KocPickerModal.css";

function getKocThumbUrl(koc: Koc): string | null {
  if (koc.avatar_image_id) {
    const match = koc.images.find((img) => img.id === koc.avatar_image_id);
    if (match) return match.thumb_url;
  }
  return koc.images[0]?.thumb_url ?? null;
}

export function KocPickerModal({
  open,
  maxSelect,
  onClose,
  onConfirm,
}: {
  open: boolean;
  maxSelect: number;
  onClose: () => void;
  onConfirm: (refs: CinemaFlowMediaRef[]) => void;
}) {
  const { t } = useLang();
  const [kocs, setKocs] = useState<Koc[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [selectedKocId, setSelectedKocId] = useState<string | null>(null);
  const [selectedImageIds, setSelectedImageIds] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError("");
    setSelectedImageIds([]);
    void listKocs().then((res) => {
      if (cancelled) return;
      setLoading(false);
      if (res.error) {
        setError(res.error);
        setKocs([]);
        return;
      }
      setKocs(res.kocs);
      setSelectedKocId((prev) =>
        prev && res.kocs.some((k) => k.id === prev) ? prev : (res.kocs[0]?.id ?? null),
      );
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const selectedKoc = useMemo(
    () => kocs.find((k) => k.id === selectedKocId) ?? null,
    [kocs, selectedKocId],
  );

  const handleSelectKoc = (kocId: string) => {
    if (confirming) return;
    setSelectedKocId(kocId);
    setSelectedImageIds([]);
    setError("");
  };

  const toggleImage = (imageId: string) => {
    if (confirming) return;
    setSelectedImageIds((prev) => {
      if (prev.includes(imageId)) {
        return prev.filter((id) => id !== imageId);
      }
      if (prev.length >= maxSelect) {
        toast(t("cf.kocPickerMaxWarn", { max: maxSelect }));
        return prev;
      }
      return [...prev, imageId];
    });
  };

  const handleConfirm = async () => {
    if (!selectedKoc || selectedImageIds.length === 0 || maxSelect <= 0 || confirming) return;
    setConfirming(true);
    setError("");
    const res = await materializeKocRefs(selectedKoc.id, selectedImageIds);
    setConfirming(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    if (res.refs.length === 0) {
      setError(t("api.invalidJson"));
      return;
    }
    toast(t("cf.kocPickerAttached", { count: res.refs.length }));
    onConfirm(res.refs.slice(0, maxSelect));
  };

  return (
    <Modal
      open={open}
      wide
      dismissable={!confirming}
      onClose={() => {
        if (!confirming) onClose();
      }}
      labelledBy="koc-picker-title"
      dialogClassName="koc-picker-dialog"
    >
      <h2 id="koc-picker-title">{t("cf.kocPickerTitle")}</h2>
      <p className="lead">{t("cf.kocPickerLead", { max: maxSelect })}</p>
      <ErrorMsg text={error} />

      {loading ? (
        <div className="koc-picker-empty" role="status">
          {t("kocs.loading")}
        </div>
      ) : kocs.length === 0 ? (
        <div className="koc-picker-empty">{t("cf.kocPickerEmpty")}</div>
      ) : (
        <div className="koc-picker-layout">
          <div className="koc-picker-list" role="listbox" aria-label={t("mc.tabKocs")}>
            {kocs.map((koc) => {
              const thumb = getKocThumbUrl(koc);
              const isSelected = koc.id === selectedKoc?.id;
              return (
                <button
                  key={koc.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`koc-picker-card${isSelected ? " active" : ""}`}
                  onClick={() => handleSelectKoc(koc.id)}
                >
                  <div className="koc-picker-thumb">
                    {thumb ? (
                      <img src={thumb} alt={koc.name} loading="lazy" />
                    ) : (
                      <UsersIcon size={18} />
                    )}
                  </div>
                  <div className="koc-picker-meta">
                    <strong>{koc.name}</strong>
                    <span className="koc-picker-persona-preview">
                      {koc.persona.trim() || t("kocs.noPersona")}
                    </span>
                    <span className="koc-picker-count">
                      {t("kocs.imageCount", { count: koc.images.length })}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>

          <div className="koc-picker-detail">
            {selectedKoc && (
              <>
                <div className="koc-picker-detail-head">
                  <strong>{selectedKoc.name}</strong>
                  <Chip
                    state={selectedImageIds.length > 0 ? "processing" : "idle"}
                    label={t("cf.kocPickerSelected", {
                      count: selectedImageIds.length,
                      max: maxSelect,
                    })}
                  />
                </div>
                <p className="koc-picker-persona">
                  {selectedKoc.persona.trim() || t("kocs.noPersona")}
                </p>
                {selectedKoc.images.length === 0 ? (
                  <div className="koc-picker-empty">{t("cf.kocPickerNoImages")}</div>
                ) : (
                  <div className="koc-picker-images">
                    {selectedKoc.images.map((img) => {
                      const isChecked = selectedImageIds.includes(img.id);
                      const disabled = confirming || (!isChecked && selectedImageIds.length >= maxSelect);
                      return (
                        <button
                          key={img.id}
                          type="button"
                          className={`koc-picker-img-btn${isChecked ? " selected" : ""}`}
                          aria-pressed={isChecked}
                          disabled={disabled}
                          onClick={() => toggleImage(img.id)}
                        >
                          <img
                            src={img.thumb_url}
                            alt={img.filename ?? selectedKoc.name}
                            loading="lazy"
                          />
                          {isChecked && (
                            <span className="koc-picker-check" aria-hidden="true">
                              <CheckIcon size={13} />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      <div className="actions">
        <button
          type="button"
          className="btn"
          disabled={confirming || selectedImageIds.length === 0 || maxSelect <= 0}
          onClick={() => void handleConfirm()}
        >
          <CheckIcon size={14} />
          <span>
            {confirming
              ? t("cf.kocPickerConfirming")
              : t("cf.kocPickerConfirm", { count: selectedImageIds.length })}
          </span>
        </button>
        <button type="button" className="btn-ghost" disabled={confirming} onClick={onClose}>
          {t("common.cancel")}
        </button>
      </div>
    </Modal>
  );
}
