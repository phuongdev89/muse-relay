import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import {
  createKoc,
  deleteKoc,
  deleteKocImage,
  listKocs,
  updateKoc,
  uploadKocImage,
} from "../../lib/api";
import { useLang } from "../../lib/i18n";
import type { Koc } from "../../types";
import {
  EditIcon,
  StarIcon,
  TrashIcon,
  UploadIcon,
  UsersIcon,
} from "../common/Icons";
import { Chip, ErrorMsg, Modal, toast } from "../common/ui";
import "./KocAdminView.css";

function resolveKocAvatar(koc: Koc) {
  if (koc.avatar_image_id) {
    const match = koc.images.find((img) => img.id === koc.avatar_image_id);
    if (match) return match;
  }
  return koc.images[0] ?? null;
}

export function KocAdminView({
  createOpen,
  onCloseCreate,
  refreshTick,
}: {
  createOpen: boolean;
  onCloseCreate: () => void;
  refreshTick: number;
}) {
  const { t } = useLang();
  const [kocs, setKocs] = useState<Koc[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [editTarget, setEditTarget] = useState<Koc | null>(null);
  const [galleryKocId, setGalleryKocId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Koc | null>(null);
  const [deleteError, setDeleteError] = useState("");
  const [busy, setBusy] = useState(false);
  const [uploadingKocId, setUploadingKocId] = useState<string | null>(null);
  const [busyImageId, setBusyImageId] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadInProgressRef = useRef(false);
  const uploadTargetKocIdRef = useRef<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const result = await listKocs();
    setLoading(false);
    if (result.error) {
      setError(result.error);
      return;
    }
    setError("");
    setKocs(result.kocs);
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const handleTriggerUpload = (kocId: string) => {
    uploadTargetKocIdRef.current = kocId;
    fileInputRef.current?.click();
  };

  const handleFilesSelected = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.currentTarget.files ?? []);
    e.currentTarget.value = "";
    const kocId = uploadTargetKocIdRef.current;
    uploadTargetKocIdRef.current = null;
    if (kocId) await handleUpload(kocId, files);
  };

  const handleUpload = async (kocId: string, files: File[]) => {
    if (uploadInProgressRef.current || busyImageId || files.length === 0) return;

    uploadInProgressRef.current = true;
    setUploadingKocId(kocId);
    let uploaded = 0;
    let firstError: string | null = null;
    try {
      for (const file of files) {
        const res = await uploadKocImage(kocId, file);
        if (res.image) {
          uploaded += 1;
          setKocs((prev) =>
            prev.map((koc) => {
              if (koc.id !== kocId) return koc;
              const nextImages = [...koc.images, res.image!];
              return {
                ...koc,
                avatar_image_id: koc.avatar_image_id ?? res.image!.id,
                images: nextImages,
              };
            }),
          );
        } else if (!firstError && res.error) {
          firstError = res.error;
        }
      }
      if (uploaded > 0) {
        toast(t("kocs.uploadedCount", { count: uploaded }));
      }
      if (firstError) {
        toast(t("common.errorPrefix", { err: firstError }));
      }
    } finally {
      uploadInProgressRef.current = false;
      setUploadingKocId(null);
    }
  };

  const handleSetAvatar = async (koc: Koc, imageId: string) => {
    if (busyImageId || uploadInProgressRef.current || koc.avatar_image_id === imageId) return;
    setBusyImageId(imageId);
    const res = await updateKoc(koc.id, { avatar_image_id: imageId });
    setBusyImageId(null);
    if (res.error || !res.koc) {
      toast(t("common.errorPrefix", { err: res.error || t("api.failed") }));
      return;
    }
    setKocs((prev) => prev.map((item) => (item.id === koc.id ? res.koc! : item)));
    toast(t("kocs.avatarUpdated"));
  };

  const handleDeleteImage = async (koc: Koc, imageId: string) => {
    if (busyImageId || uploadInProgressRef.current) return;
    setBusyImageId(imageId);
    const err = await deleteKocImage(koc.id, imageId);
    setBusyImageId(null);
    if (err) {
      toast(t("common.errorPrefix", { err }));
      return;
    }
    setKocs((prev) =>
      prev.map((item) => {
        if (item.id !== koc.id) return item;
        const remaining = item.images.filter((img) => img.id !== imageId);
        const nextAvatar =
          item.avatar_image_id === imageId ? (remaining[0]?.id ?? null) : item.avatar_image_id;
        return { ...item, images: remaining, avatar_image_id: nextAvatar };
      }),
    );
    toast(t("kocs.imageDeleted"));
  };

  const handleConfirmDeleteKoc = async () => {
    if (!deleteTarget || busy) return;
    setBusy(true);
    const err = await deleteKoc(deleteTarget.id);
    setBusy(false);
    if (err) {
      setDeleteError(t("common.errorPrefix", { err }));
      return;
    }
    setKocs((prev) => prev.filter((item) => item.id !== deleteTarget.id));
    setDeleteTarget(null);
    toast(t("kocs.deleted"));
  };

  const renderImageTile = (koc: Koc, img: Koc["images"][number]) => {
    const isAvatar = koc.avatar_image_id === img.id;
    const isImageBusy = Boolean(busyImageId || uploadingKocId);
    return (
      <div
        key={img.id}
        className={`koc-lib-tile${isAvatar ? " is-avatar" : ""}`}
      >
        <img
          src={img.thumb_url}
          alt={img.filename ?? koc.name}
          loading="lazy"
        />
        {isAvatar && (
          <span className="koc-lib-badge">{t("kocs.avatarBadge")}</span>
        )}
        <div className="koc-lib-tile-actions">
          <button
            type="button"
            className={isAvatar ? "active" : undefined}
            disabled={isAvatar || isImageBusy}
            onClick={() => void handleSetAvatar(koc, img.id)}
            title={t("kocs.setAvatar")}
            aria-label={t("kocs.setAvatar")}
          >
            <StarIcon size={12} />
          </button>
          <button
            type="button"
            className="danger"
            disabled={isImageBusy}
            onClick={() => void handleDeleteImage(koc, img.id)}
            title={t("kocs.deleteImage")}
            aria-label={t("kocs.deleteImage")}
          >
            <TrashIcon size={12} />
          </button>
        </div>
      </div>
    );
  };

  const galleryKoc = kocs.find((koc) => koc.id === galleryKocId);

  return (
    <div className="overview-scroll koc-admin">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/png,image/jpeg,image/webp"
        className="koc-hidden-input"
        onChange={(e) => void handleFilesSelected(e)}
      />

      {error && (
        <div role="alert" className="banner-error">
          {t("common.errorPrefix", { err: error })}
        </div>
      )}

      {loading ? (
        <p className="sub" role="status">
          {t("kocs.loading")}
        </p>
      ) : kocs.length === 0 ? (
        <div className="koc-empty">
          <UsersIcon size={24} />
          <h3>{t("kocs.emptyTitle")}</h3>
          <p className="sub">{t("kocs.emptyBody")}</p>
        </div>
      ) : (
        <div className="koc-grid">
          {kocs.map((koc) => {
            const avatar = resolveKocAvatar(koc);
            const isUploadingThis = uploadingKocId === koc.id;
            return (
              <article key={koc.id} className="koc-card">
                <div className="koc-card-head">
                  <div className="koc-avatar">
                    {avatar ? (
                      <img src={avatar.thumb_url} alt={koc.name} loading="lazy" />
                    ) : (
                      <UsersIcon size={22} />
                    )}
                  </div>
                  <div className="koc-head-meta">
                    <div className="koc-head-title-row">
                      <strong>{koc.name}</strong>
                      <Chip
                        state="idle"
                        label={t("kocs.imageCount", { count: koc.images.length })}
                      />
                    </div>
                    <div className="koc-card-actions">
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        onClick={() => setEditTarget(koc)}
                        title={t("common.edit")}
                        aria-label={`${t("common.edit")} ${koc.name}`}
                      >
                        <EditIcon size={13} />
                        <span>{t("common.edit")}</span>
                      </button>
                      <button
                        type="button"
                        className="btn-ghost btn-sm danger-text"
                        onClick={() => {
                          setDeleteError("");
                          setDeleteTarget(koc);
                        }}
                        title={t("common.delete")}
                        aria-label={`${t("common.delete")} ${koc.name}`}
                      >
                        <TrashIcon size={13} />
                      </button>
                    </div>
                  </div>
                </div>

                <p className={`koc-persona${koc.persona.trim() ? "" : " muted"}`}>
                  {koc.persona.trim() || t("kocs.noPersona")}
                </p>

                <div className="koc-lib-head">
                  <span>{t("kocs.libraryTitle", { count: koc.images.length })}</span>
                  <button
                    type="button"
                    className="btn-quiet"
                    disabled={Boolean(uploadingKocId || busyImageId)}
                    onClick={() => handleTriggerUpload(koc.id)}
                  >
                    <UploadIcon size={13} />
                    <span>{t(isUploadingThis ? "kocs.uploading" : "kocs.uploadImages")}</span>
                  </button>
                </div>

                {koc.images.length === 0 ? (
                  <p className="koc-lib-empty">{t("kocs.libraryEmpty")}</p>
                ) : (
                  <div className="koc-lib-grid koc-lib-preview">
                    {koc.images.slice(0, 2).map((img) => renderImageTile(koc, img))}
                    {koc.images.length > 2 && (
                      <button
                        type="button"
                        className="koc-lib-tile koc-lib-more"
                        aria-label={t("kocs.viewGallery", { name: koc.name })}
                        onClick={() => setGalleryKocId(koc.id)}
                      >
                        {t("kocs.viewMore")}
                      </button>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      {galleryKoc && (
        <Modal
          open
          wide
          dialogClassName="koc-gallery-dialog"
          onClose={() => setGalleryKocId(null)}
          labelledBy="koc-gallery-title"
        >
          <div
            className="koc-gallery"
            onDragOver={(event) => {
              if (!event.dataTransfer.types.includes("Files")) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = uploadingKocId || busyImageId ? "none" : "copy";
            }}
            onDrop={(event) => {
              event.preventDefault();
              void handleUpload(galleryKoc.id, Array.from(event.dataTransfer.files));
            }}
          >
            <h2 id="koc-gallery-title">
              {galleryKoc.name} · {t("kocs.libraryTitle", { count: galleryKoc.images.length })}
            </h2>
            <p className="lead">{t("kocs.dropImages")}</p>
            {galleryKoc.images.length > 0 ? (
              <div className="koc-lib-grid">
                {galleryKoc.images.map((img) => renderImageTile(galleryKoc, img))}
              </div>
            ) : (
              <p className="koc-lib-empty">{t("kocs.libraryEmpty")}</p>
            )}
            <div className="actions">
              <button
                type="button"
                className="btn"
                disabled={Boolean(uploadingKocId || busyImageId)}
                onClick={() => handleTriggerUpload(galleryKoc.id)}
              >
                <UploadIcon size={13} />
                {t(uploadingKocId === galleryKoc.id ? "kocs.uploading" : "kocs.uploadImages")}
              </button>
              <button type="button" className="btn-ghost" onClick={() => setGalleryKocId(null)}>
                {t("common.close")}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {(createOpen || editTarget) && (
        <KocEditorModal
          koc={editTarget}
          onClose={() => {
            if (editTarget) setEditTarget(null);
            else onCloseCreate();
          }}
          onSaved={(saved, isNew) => {
            if (isNew) {
              setKocs((prev) => [saved, ...prev]);
              onCloseCreate();
            } else {
              setKocs((prev) => prev.map((item) => (item.id === saved.id ? saved : item)));
              setEditTarget(null);
            }
          }}
        />
      )}

      {deleteTarget && (
        <Modal
          open
          dismissable={!busy}
          onClose={() => {
            if (!busy) setDeleteTarget(null);
          }}
          labelledBy="koc-delete-title"
        >
          <h2 id="koc-delete-title">{t("kocs.deleteTitle", { name: deleteTarget.name })}</h2>
          <p className="lead">{t("kocs.deleteLead")}</p>
          <ErrorMsg text={deleteError} />
          <div className="actions">
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              onClick={() => void handleConfirmDeleteKoc()}
            >
              {t(busy ? "common.deleting" : "common.delete")}
            </button>
            <button
              type="button"
              className="btn-ghost"
              disabled={busy}
              onClick={() => setDeleteTarget(null)}
            >
              {t("common.cancel")}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function KocEditorModal({
  koc,
  onClose,
  onSaved,
}: {
  koc: Koc | null;
  onClose: () => void;
  onSaved: (koc: Koc, isNew: boolean) => void;
}) {
  const { t } = useLang();
  const [name, setName] = useState(koc?.name ?? "");
  const [persona, setPersona] = useState(koc?.persona ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError(t("kocs.errName"));
      return;
    }
    setSaving(true);
    setError("");
    const res = koc
      ? await updateKoc(koc.id, { name: trimmedName, persona: persona.trim() })
      : await createKoc({ name: trimmedName, persona: persona.trim() });
    setSaving(false);
    if (res.error || !res.koc) {
      setError(t("common.errorPrefix", { err: res.error || t("api.failed") }));
      return;
    }
    toast(t(koc ? "kocs.saved" : "kocs.created"));
    onSaved(res.koc, !koc);
  };

  return (
    <Modal
      open
      dismissable={!saving}
      onClose={() => {
        if (!saving) onClose();
      }}
      labelledBy="koc-editor-title"
    >
      <form onSubmit={(e) => void handleSubmit(e)}>
        <h2 id="koc-editor-title">{t(koc ? "kocs.editTitle" : "kocs.createTitle")}</h2>
        <label htmlFor="koc-name-input">{t("kocs.nameLabel")}</label>
        <input
          id="koc-name-input"
          value={name}
          required
          maxLength={80}
          placeholder={t("kocs.namePlaceholder")}
          onChange={(e) => setName(e.target.value)}
        />
        <label htmlFor="koc-persona-input">{t("kocs.personaLabel")}</label>
        <textarea
          id="koc-persona-input"
          rows={4}
          maxLength={6000}
          value={persona}
          placeholder={t("kocs.personaPlaceholder")}
          onChange={(e) => setPersona(e.target.value)}
        />
        <ErrorMsg text={error} />
        <div className="actions">
          <button type="submit" className="btn" disabled={saving}>
            {t(saving ? "common.saving" : "common.save")}
          </button>
          <button type="button" className="btn-ghost" disabled={saving} onClick={onClose}>
            {t("common.cancel")}
          </button>
        </div>
      </form>
    </Modal>
  );
}
