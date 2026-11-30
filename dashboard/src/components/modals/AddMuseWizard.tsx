import { useState } from "react";
import { createMuse, randomHex, sha256Hex } from "../../lib/api";
import { getConfig } from "../../lib/config";
import { emailToRoot } from "../../lib/dropbox";
import { useLang } from "../../lib/i18n";
import { buildInstructions } from "../../lib/instructions";
import { db } from "../../lib/supabase";
import { newUuid } from "../../lib/uuid";
import type { Muse } from "../../types";
import { CapsPicker, type MuseCaps } from "../common/CapsPicker";
import { CopyIcon, DownloadIcon, FolderIcon, LockIcon, UsersIcon } from "../common/Icons";
import { TokenPanel } from "../common/TokenPanel";
import { copyText, ErrorMsg, Modal, toast } from "../common/ui";

type WizardStep = 1 | 2 | 3;

function slugifyMuseName(name: string): string {
  const ascii = name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D");
  const slug = ascii
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "muse";
}

function downloadInstructionsFile(name: string, content: string): void {
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `muse-relay-instruct-${slugifyMuseName(name)}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/**
 * 3-step Add Muse onboarding wizard:
 *   1. Muse identity & capabilities (no DB write yet so user can go back)
 *   2. Dropbox shared-folder connection guide with one-click copy helpers
 *   3. Canonical onboarding instructions (Copy + Download .md) & one-time RELAY_TOKEN
 */
export function AddMuseWizard(props: {
  ownerEmail: string;
  onClose: () => void;
  onCreated: (muse: Muse) => void;
}) {
  const { t } = useLang();
  const [step, setStep] = useState<WizardStep>(1);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [caps, setCaps] = useState<MuseCaps>({
    cap_chat: true,
    cap_image: true,
    cap_video: true,
  });
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{
    name: string;
    recipient: string;
    token: string;
    instructions: string;
  } | null>(null);

  const trimmedEmail = email.trim().toLowerCase();
  const root = emailToRoot(email);
  const rootPreview = root ?? (email.trim() ? t("wiz.rootInvalid") : t("wiz.rootPending"));
  const ownerAccount = props.ownerEmail.trim() || getConfig().ownerDisplayName;

  function validateStep1(): { trimmedName: string; derivedRoot: string } | null {
    const trimmedName = name.trim();
    if (trimmedName.length < 1 || trimmedName.length > 64) {
      setError(t("wiz.nameErr"));
      return null;
    }
    const derivedRoot = emailToRoot(email);
    if (!derivedRoot || derivedRoot.length > 256) {
      setError(t("wiz.emailErr"));
      return null;
    }
    if (!caps.cap_chat && !caps.cap_image && !caps.cap_video) {
      setError(t("wiz.capsErr"));
      return null;
    }
    return { trimmedName, derivedRoot };
  }

  function handleNextStep1() {
    setError("");
    if (!validateStep1()) return;
    setStep(2);
  }

  async function handleCreateMuse() {
    if (creating) return;
    setError("");
    const valid = validateStep1();
    if (!valid) {
      setStep(1);
      return;
    }
    const { trimmedName, derivedRoot } = valid;

    setCreating(true);
    try {
      const recipient = newUuid();
      const token = randomHex(32);
      const tokenHash = await sha256Hex(token);
      const {
        data: { user },
      } = await db.auth.getUser();
      if (!user) {
        setError(t("wiz.sessionExpired"));
        return;
      }

      const err = await createMuse({
        owner_id: user.id,
        recipient,
        name: trimmedName,
        token_hash: tokenHash,
        dropbox_root: derivedRoot,
        email_owner: trimmedEmail,
        ...caps,
      });
      if (err) {
        setError(t("wiz.createErr", { err }));
        return;
      }

      const { patchPublicKey } = getConfig();
      const instructions = buildInstructions({
        name: trimmedName,
        recipient,
        root: derivedRoot,
        patchPublicKey,
      });

      setResult({
        name: trimmedName,
        recipient,
        token,
        instructions,
      });
      setStep(3);
      props.onCreated({
        recipient,
        name: trimmedName,
        dropbox_root: derivedRoot,
        email_owner: trimmedEmail,
        ...caps,
        setup_done: false,
        first_connected_at: null,
        last_claim_at: null,
        last_result_at: null,
        token_rotated_at: null,
        created_at: new Date().toISOString(),
      });
    } catch (err) {
      setError(t("wiz.createErr", { err: err instanceof Error ? err.message : String(err) }));
    } finally {
      setCreating(false);
    }
  }

  return (
    <Modal
      open
      onClose={props.onClose}
      // Step 3 holds a one-time token: Escape / backdrop click must not lose it
      dismissable={step !== 3}
      labelledBy="wiz-title"
      wide
    >
      <div className="wiz-head">
        <h2 id="wiz-title">{t("wiz.title")}</h2>
        <span className="wiz-step-badge">{t("wiz.stepCounter", { step, total: 3 })}</span>
      </div>
      <div className="steps" aria-hidden="true">
        <span className={step === 1 ? "on" : undefined} />
        <span className={step === 2 ? "on" : undefined} />
        <span className={step === 3 ? "on" : undefined} />
      </div>

      {step === 1 && (
        <>
          <p className="lead">{t("wiz.lead1")}</p>
          <label htmlFor="w-name">{t("wiz.nameLabel")}</label>
          <input
            id="w-name"
            value={name}
            maxLength={64}
            placeholder={t("wiz.namePlaceholder")}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleNextStep1();
            }}
          />
          <label htmlFor="w-email">{t("wiz.emailLabel")}</label>
          <input
            id="w-email"
            type="email"
            value={email}
            placeholder={t("wiz.emailPlaceholder")}
            onChange={(e) => setEmail(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleNextStep1();
            }}
          />
          <p className="hint" style={{ marginTop: "var(--space-3xs)" }}>
            {t("wiz.rootHintPrefix")} <code className="path">{rootPreview}</code>{" "}
            {t("wiz.rootHintSuffix")}
          </p>
          <label style={{ marginTop: "var(--space-sm)" }}>{t("wiz.capsLabel")}</label>
          <CapsPicker caps={caps} onChange={setCaps} />
          <p className="hint" style={{ marginTop: "var(--space-3xs)" }}>
            {t("wiz.capsHint")}
          </p>
          <ErrorMsg text={error} />
          <div className="actions">
            <button type="button" className="btn" onClick={handleNextStep1}>
              {t("wiz.nextBtn")}
            </button>
            <button type="button" className="btn-ghost" onClick={props.onClose}>
              {t("common.cancel")}
            </button>
          </div>
        </>
      )}

      {step === 2 && (
        <>
          <p className="lead">{t("wiz.leadStep2", { name: name.trim() })}</p>
          <div className="wiz-guide-grid">
            <section className="wiz-guide-card">
              <div className="wiz-guide-head">
                <FolderIcon size={15} />
                <h3>{t("wiz.dbxCard1Title")}</h3>
              </div>
              <p className="wiz-guide-desc">{t("wiz.dbxCard1Desc")}</p>
              <div className="wiz-copy-field">
                <span className="wiz-copy-label">{t("wiz.dbxFolderLabel")}</span>
                <div className="wiz-copy-row">
                  <code className="wiz-copy-code">{trimmedEmail}</code>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    onClick={() => void copyText(trimmedEmail, t("wiz.copiedFolder"))}
                  >
                    <CopyIcon size={13} />
                    <span>{t("common.copy")}</span>
                  </button>
                </div>
              </div>
              <div className="wiz-copy-field">
                <span className="wiz-copy-label">{t("wiz.dbxRootLabel")}</span>
                <div className="wiz-copy-row">
                  <code className="wiz-copy-code">{root ?? `/${trimmedEmail}/`}</code>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    onClick={() =>
                      void copyText(root ?? `/${trimmedEmail}/`, t("wiz.copiedRoot"))
                    }
                  >
                    <CopyIcon size={13} />
                    <span>{t("common.copy")}</span>
                  </button>
                </div>
              </div>
            </section>

            <section className="wiz-guide-card">
              <div className="wiz-guide-head">
                <UsersIcon size={15} />
                <h3>{t("wiz.dbxCard2Title")}</h3>
              </div>
              <p className="wiz-guide-desc">{t("wiz.dbxCard2Desc")}</p>
              <div className="wiz-copy-field">
                <span className="wiz-copy-label">{t("wiz.dbxOwnerLabel")}</span>
                <div className="wiz-copy-row">
                  <code className="wiz-copy-code">{ownerAccount}</code>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    onClick={() => void copyText(ownerAccount, t("wiz.copiedOwner"))}
                  >
                    <CopyIcon size={13} />
                    <span>{t("common.copy")}</span>
                  </button>
                </div>
              </div>
              <p className="wiz-guide-note">{t("wiz.dbxSameAccountNote", { root: root ?? `/${trimmedEmail}/` })}</p>
            </section>

            <section className="wiz-guide-card">
              <div className="wiz-guide-head">
                <LockIcon size={15} />
                <h3>{t("wiz.dbxCard3Title")}</h3>
              </div>
              <ul className="wiz-perm-list">
                <li>
                  <strong>{t("wiz.dbxPermShareLabel")}</strong>{" "}
                  <code className="wiz-inline-code">{t("wiz.dbxPermCanEdit")}</code> —{" "}
                  <span>{t("wiz.dbxPermShareDesc")}</span>
                </li>
                <li>
                  <strong>{t("wiz.dbxPermScopesLabel")}</strong>{" "}
                  <code className="wiz-inline-code">files.metadata.read</code>,{" "}
                  <code className="wiz-inline-code">files.content.read</code>,{" "}
                  <code className="wiz-inline-code">files.content.write</code>
                </li>
              </ul>
            </section>
          </div>

          <ErrorMsg text={error} />
          <div className="actions">
            <button
              type="button"
              className="btn-ghost"
              disabled={creating}
              onClick={() => {
                setError("");
                setStep(1);
              }}
            >
              {t("wiz.backBtn")}
            </button>
            <button
              id="wiz-create"
              type="button"
              className={`btn${creating ? " is-loading" : ""}`}
              disabled={creating}
              onClick={() => void handleCreateMuse()}
            >
              {creating ? t("wiz.creating") : t("wiz.createBtn")}
            </button>
            <button
              type="button"
              className="btn-ghost"
              disabled={creating}
              onClick={props.onClose}
            >
              {t("common.cancel")}
            </button>
          </div>
        </>
      )}

      {step === 3 && (
        <>
          <p className="lead">{t("wiz.lead3")}</p>
          <div className="wiz-contract-head">
            <label htmlFor="w-contract">{t("wiz.contractLabel")}</label>
            <div className="wiz-contract-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  void copyText(result?.instructions ?? "", t("wiz.copiedContract"))
                }
              >
                <CopyIcon size={13} />
                <span>{t("wiz.copyContract")}</span>
              </button>
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => {
                  downloadInstructionsFile(
                    result?.name ?? name,
                    result?.instructions ?? "",
                  );
                  toast(t("wiz.downloadedContract"));
                }}
              >
                <DownloadIcon size={13} />
                <span>{t("wiz.downloadContract")}</span>
              </button>
            </div>
          </div>
          <textarea
            id="w-contract"
            className="contract"
            readOnly
            rows={18}
            value={result?.instructions ?? ""}
          />
          <div style={{ marginTop: "var(--space-md)" }}>
            <TokenPanel token={result?.token ?? ""} />
          </div>
          <div className="actions">
            <button type="button" className="btn" onClick={props.onClose}>
              {t("wiz.doneClose")}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
