import { useEffect, useRef, useState } from "react";
import {
  clearMuseThread,
  deleteMuse,
  randomHex,
  rotateMuseToken,
  sha256Hex,
  updateMuse,
} from "../../lib/api";
import { useLang } from "../../lib/i18n";
import type { Muse } from "../../types";
import { CapsPicker, type MuseCaps } from "../common/CapsPicker";
import { ChevronDownIcon, EditIcon, KeyIcon, TrashIcon } from "../common/Icons";
import { TokenPanel } from "../common/TokenPanel";
import { ErrorMsg, Modal, setButtonBusy, toast } from "../common/ui";

// ---- the ▾ menu in a muse room header --------------------------------------

export function MuseManageMenu(props: {
  onEdit: () => void;
  onRotate: () => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const { t } = useLang();

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div className="menu-anchor" ref={ref}>
      <button
        type="button"
        className="btn-ghost"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span>{t("mm.manage")}</span>
        <ChevronDownIcon size={14} />
      </button>
      {open && (
        <div className="menu" role="menu">
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              props.onEdit();
            }}
          >
            <EditIcon size={14} />
            <span>{t("mm.edit")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              props.onRotate();
            }}
          >
            <KeyIcon size={14} />
            <span>{t("mm.rotate")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="danger"
            onClick={() => {
              setOpen(false);
              props.onDelete();
            }}
          >
            <TrashIcon size={14} />
            <span>{t("mm.deleteMuse")}</span>
          </button>
        </div>
      )}
    </div>
  );
}

// ---- dialogs ----------------------------------------------------------------

// Updates display name, owner email, and routing capabilities for a Muse via updateMuse().
export function EditDialog(props: {
  muse: Muse;
  onClose: () => void;
  onUpdated: (
    recipient: string,
    patch: {
      name?: string;
      email_owner?: string | null;
      cap_chat?: boolean;
      cap_image?: boolean;
      cap_video?: boolean;
    },
  ) => void;
}) {
  const [name, setName] = useState(props.muse.name);
  const [email, setEmail] = useState(props.muse.email_owner ?? "");
  const emailInputRef = useRef<HTMLInputElement>(null);
  const [caps, setCaps] = useState<MuseCaps>({
    cap_chat: props.muse.cap_chat,
    cap_image: props.muse.cap_image,
    cap_video: props.muse.cap_video,
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const { t } = useLang();

  async function save() {
    if (saving) return;
    const trimmedName = name.trim();
    if (trimmedName.length < 1 || trimmedName.length > 64) {
      setError(t("mm.nameErr"));
      return;
    }
    const trimmedEmail = email.trim();
    if (
      (emailInputRef.current && !emailInputRef.current.checkValidity()) ||
      trimmedEmail.length > 256
    ) {
      setError(t("mm.emailErr"));
      return;
    }
    if (!caps.cap_chat && !caps.cap_image && !caps.cap_video) {
      setError(t("mm.capsErr"));
      return;
    }
    const patch: {
      name?: string;
      email_owner?: string | null;
      cap_chat?: boolean;
      cap_image?: boolean;
      cap_video?: boolean;
    } = {};
    if (trimmedName !== props.muse.name) patch.name = trimmedName;
    const nextEmail = trimmedEmail || null;
    const prevEmail = props.muse.email_owner?.trim() || null;
    if (nextEmail !== prevEmail) patch.email_owner = nextEmail;
    for (const key of ["cap_chat", "cap_image", "cap_video"] as const) {
      if (caps[key] !== props.muse[key]) patch[key] = caps[key];
    }
    if (Object.keys(patch).length === 0) {
      props.onClose();
      return;
    }
    setError("");
    setSaving(true);
    const err = await updateMuse(props.muse.recipient, patch);
    setSaving(false);
    if (err) {
      setError(t("mm.saveErr", { err }));
      return;
    }
    props.onUpdated(props.muse.recipient, patch);
    props.onClose();
  }

  return (
    <Modal open onClose={props.onClose} labelledBy="ed-title">
      <h2 id="ed-title">{t("mm.editTitle", { name: props.muse.name })}</h2>
      <p className="lead">{t("mm.editLead")}</p>
      <label htmlFor="ed-name">{t("mm.nameLabel")}</label>
      <input
        id="ed-name"
        value={name}
        maxLength={64}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") void save();
        }}
      />
      <label htmlFor="ed-email" style={{ marginTop: "var(--space-sm)" }}>
        {t("mm.emailLabel")}
      </label>
      <input
        ref={emailInputRef}
        id="ed-email"
        type="email"
        autoComplete="email"
        value={email}
        maxLength={256}
        placeholder={t("mm.emailPlaceholder")}
        onChange={(e) => setEmail(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") void save();
        }}
      />
      <label style={{ marginTop: "var(--space-sm)" }}>{t("mm.capsLabel")}</label>
      <CapsPicker caps={caps} onChange={setCaps} />
      <p className="hint" style={{ marginTop: "var(--space-3xs)" }}>
        {t("mm.capsHint")}
      </p>
      <ErrorMsg text={error} />
      <div className="actions">
        <button type="button" className="btn" disabled={saving} onClick={() => void save()}>
          {t("common.save")}
        </button>
        <button type="button" className="btn-ghost" disabled={saving} onClick={props.onClose}>
          {t("common.cancel")}
        </button>
      </div>
    </Modal>
  );
}

export function RotateDialog(props: {
  muse: Muse;
  onClose: () => void;
  onRotated: () => void;
}) {
  const [phase, setPhase] = useState<"confirm" | "done">("confirm");
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const { t } = useLang();

  async function rotate() {
    const btn = document.getElementById("rotate-btn") as HTMLButtonElement | null;
    const undo = setButtonBusy(btn, t("mm.rotateBusy"));
    const newToken = randomHex(32);
    const hash = await sha256Hex(newToken);
    const err = await rotateMuseToken(props.muse.recipient, hash);
    undo();
    if (err) {
      setError(t("mm.rotateErr", { err }));
      return;
    }
    setToken(newToken);
    setPhase("done");
    props.onRotated();
    toast(t("mm.rotateOk"));
  }

  return (
    <Modal
      open
      onClose={props.onClose}
      dismissable={phase === "confirm"}
      labelledBy="ro-title"
    >
      {phase === "confirm" ? (
        <>
          <h2 id="ro-title">{t("mm.rotateTitle", { name: props.muse.name })}</h2>
          <p className="lead">{t("mm.rotateLead")}</p>
          <ErrorMsg text={error} />
          <div className="actions">
            <button id="rotate-btn" className="btn" onClick={rotate}>{t("mm.rotateBtn")}</button>
            <button className="btn-ghost" onClick={props.onClose}>{t("mm.exit")}</button>
          </div>
        </>
      ) : (
        <>
          <h2 id="ro-title">{t("mm.rotateDoneTitle")}</h2>
          <p className="lead">{t("mm.rotateDoneLead", { name: props.muse.name })}</p>
          <TokenPanel token={token} />
          <div className="actions">
            <button className="btn" onClick={props.onClose}>{t("mm.rotateDoneBtn")}</button>
          </div>
        </>
      )}
    </Modal>
  );
}

export function DeleteDialog(props: {
  muse: Muse;
  onClose: () => void;
  onDeleted: (recipient: string) => void;
}) {
  const [error, setError] = useState("");
  const { t } = useLang();

  async function remove() {
    const btn = document.getElementById("delete-btn") as HTMLButtonElement | null;
    const undo = setButtonBusy(btn, t("common.deleting"));
    const err = await deleteMuse(props.muse.recipient);
    undo();
    if (err) {
      setError(t("mm.deleteErr", { err }));
      return;
    }
    props.onDeleted(props.muse.recipient);
  }
  return (
    <Modal open onClose={props.onClose} labelledBy="dl-title">
      <h2 id="dl-title">{t("mm.deleteTitle", { name: props.muse.name })}</h2>
      <p className="lead">{t("mm.deleteLead")}</p>
      <ul className="lead-list">
        <li>{t("mm.deleteItem1")}</li>
        <li>{t("mm.deleteItem2")}</li>
        <li>{t("mm.deleteItem3")}</li>
        <li>{t("mm.deleteItem4")}</li>
      </ul>
      <p className="lead">{t("mm.deleteHint")}</p>
      <ErrorMsg text={error} />
      <div className="actions">
        <button id="delete-btn" className="btn btn-danger" onClick={remove}>
          {t("mm.deleteConfirm")}
        </button>
        <button className="btn-ghost" onClick={props.onClose}>{t("common.keep")}</button>
      </div>
    </Modal>
  );
}

export function ClearMuseHistoryDialog(props: {
  muse: Muse;
  onClose: () => void;
  onCleared: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { t } = useLang();

  async function clear() {
    if (busy) return;
    setBusy(true);
    setError("");
    const err = await clearMuseThread(props.muse.recipient);
    setBusy(false);
    if (err) {
      setError(t("mm.clearErr", { err }));
      return;
    }
    toast(t("mm.clearOk"));
    props.onCleared();
    props.onClose();
  }
  return (
    <Modal open onClose={props.onClose} labelledBy="cl-title">
      <h2 id="cl-title">{t("mm.clearTitle", { name: props.muse.name })}</h2>
      <p className="lead">{t("mm.clearLead", { name: props.muse.name })}</p>
      <ErrorMsg text={error} />
      <div className="actions">
        <button type="button" className="btn btn-danger" disabled={busy} onClick={clear}>
          {busy ? t("common.deleting") : t("mm.clearConfirm")}
        </button>
        <button type="button" className="btn-ghost" disabled={busy} onClick={props.onClose}>
          {t("common.cancel")}
        </button>
      </div>
    </Modal>
  );
}
