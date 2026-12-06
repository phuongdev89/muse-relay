import { useRef, useState } from "react";
import { createMuse, randomHex, rotateMuseToken, sha256Hex } from "../../lib/api";
import { getConfig } from "../../lib/config";
import { useLang } from "../../lib/i18n";
import { buildInstructions, buildVerificationPrompt } from "../../lib/instructions";
import { newUuid } from "../../lib/uuid";
import type { Muse } from "../../types";
import { CapsPicker, type MuseCaps } from "../common/CapsPicker";
import { CopyIcon, DownloadIcon, KeyIcon } from "../common/Icons";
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

function downloadMarkdownFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/**
 * 3-step Add Muse onboarding wizard (also supports reopening directly at Step 2
 * for an existing unclaimed Muse, with Step 3 as the post-setup verification prompt):
 *   1. Muse identity & capabilities -> Create
 *   2. Canonical v2.0.0 onboarding instructions (Copy + Download .md) & RELAY_TOKEN
 *   3. Post-setup verification prompt checklist (Copy + Download .md)
 */
export function AddMuseWizard(props: {
  ownerEmail: string;
  initialMuse?: Muse | null;
  onClose: () => void;
  onCreated: (muse: Muse) => void;
  onTokenRotated?: () => void;
}) {
  const { t } = useLang();
  const existingMuse = props.initialMuse ?? null;
  const isReopen = Boolean(existingMuse);
  const cfg = getConfig();
  const [step, setStep] = useState<WizardStep>(() => (existingMuse ? 2 : 1));
  const [name, setName] = useState(existingMuse?.name ?? "");
  const [email, setEmail] = useState(existingMuse?.email_owner ?? "");
  const emailInputRef = useRef<HTMLInputElement>(null);
  const [caps, setCaps] = useState<MuseCaps>({
    cap_chat: existingMuse?.cap_chat ?? true,
    cap_image: existingMuse?.cap_image ?? true,
    cap_video: existingMuse?.cap_video ?? true,
  });
  const [creating, setCreating] = useState(false);
  const [rotatingToken, setRotatingToken] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{
    name: string;
    recipient: string;
    token: string | null;
    instructions: string;
    verificationPrompt: string;
  } | null>(() =>
    existingMuse
      ? {
          name: existingMuse.name,
          recipient: existingMuse.recipient,
          token: null,
          instructions: buildInstructions({
            name: existingMuse.name,
            recipient: existingMuse.recipient,
            patchPublicKey: cfg.patchPublicKey,
          }),
          verificationPrompt: buildVerificationPrompt({
            name: existingMuse.name,
            recipient: existingMuse.recipient,
            patchPublicKey: cfg.patchPublicKey,
          }),
        }
      : null,
  );

  function validateStep1(): string | null {
    const trimmedName = name.trim();
    if (trimmedName.length < 1 || trimmedName.length > 64) {
      setError(t("wiz.nameErr"));
      return null;
    }
    if (emailInputRef.current && !emailInputRef.current.checkValidity()) {
      setError(t("wiz.emailErr"));
      return null;
    }
    if (!caps.cap_chat && !caps.cap_image && !caps.cap_video) {
      setError(t("wiz.capsErr"));
      return null;
    }
    return trimmedName;
  }

  async function handleRotateExistingToken() {
    if (!existingMuse || rotatingToken) return;
    setError("");
    setRotatingToken(true);
    try {
      const newToken = randomHex(32);
      const hash = await sha256Hex(newToken);
      const err = await rotateMuseToken(existingMuse.recipient, hash);
      if (err) {
        setError(t("mm.rotateErr", { err }));
        return;
      }
      const patchPublicKey = getConfig().patchPublicKey;
      setResult((prev) =>
        prev
          ? { ...prev, token: newToken }
          : {
              name: existingMuse.name,
              recipient: existingMuse.recipient,
              token: newToken,
              instructions: buildInstructions({
                name: existingMuse.name,
                recipient: existingMuse.recipient,
                patchPublicKey,
              }),
              verificationPrompt: buildVerificationPrompt({
                name: existingMuse.name,
                recipient: existingMuse.recipient,
                patchPublicKey,
              }),
            },
      );
      props.onTokenRotated?.();
      toast(t("mm.rotateOk"));
    } finally {
      setRotatingToken(false);
    }
  }

  async function handleCreateMuse() {
    if (creating) return;
    setError("");
    const trimmedName = validateStep1();
    if (!trimmedName) {
      setStep(1);
      return;
    }

    setCreating(true);
    try {
      const recipient = newUuid();
      const token = randomHex(32);
      const tokenHash = await sha256Hex(token);
      const emailOwner = email.trim();

      const err = await createMuse({
        recipient,
        name: trimmedName,
        token_hash: tokenHash,
        email_owner: emailOwner || undefined,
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
        patchPublicKey,
      });
      const verificationPrompt = buildVerificationPrompt({
        name: trimmedName,
        recipient,
        patchPublicKey,
      });

      setResult({
        name: trimmedName,
        recipient,
        token,
        instructions,
        verificationPrompt,
      });
      setStep(2);
      props.onCreated({
        recipient,
        name: trimmedName,
        ...caps,
        email_owner: emailOwner || null,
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

  const totalSteps = isReopen ? 2 : 3;
  const displayStep = isReopen ? step - 1 : step;

  return (
    <Modal
      open
      onClose={props.onClose}
      // Steps 2 & 3 preserve the one-time token in state: Escape / backdrop click must not lose it
      dismissable={step === 1}
      labelledBy="wiz-title"
      wide
    >
      <div className="wiz-head">
        <h2 id="wiz-title">{t("wiz.title")}</h2>
        <span className="wiz-step-badge">{t("wiz.stepCounter", { step: displayStep, total: totalSteps })}</span>
      </div>
      <div className="steps" aria-hidden="true">
        {Array.from({ length: totalSteps }, (_, idx) => (
          <span key={idx} className={displayStep === idx + 1 ? "on" : undefined} />
        ))}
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
              if (e.key === "Enter") {
                void handleCreateMuse();
              }
            }}
          />
          <label htmlFor="w-email" style={{ marginTop: "var(--space-sm)" }}>
            {t("wiz.emailLabel")}
          </label>
          <input
            ref={emailInputRef}
            id="w-email"
            type="email"
            autoComplete="email"
            value={email}
            maxLength={256}
            placeholder={t("wiz.emailPlaceholder")}
            onChange={(e) => setEmail(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleCreateMuse();
            }}
          />
          <label style={{ marginTop: "var(--space-sm)" }}>{t("wiz.capsLabel")}</label>
          <CapsPicker caps={caps} onChange={setCaps} />
          <p className="hint" style={{ marginTop: "var(--space-3xs)" }}>
            {t("wiz.capsHint")}
          </p>
          <ErrorMsg text={error} />
          <div className="actions">
            <button
              id="wiz-create"
              type="button"
              className={`btn${creating ? " is-loading" : ""}`}
              disabled={creating}
              onClick={() => void handleCreateMuse()}
            >
              {creating ? t("wiz.creating") : t("wiz.createBtn")}
            </button>
            <button type="button" className="btn-ghost" disabled={creating} onClick={props.onClose}>
              {t("common.cancel")}
            </button>
          </div>
        </>
      )}

      {step === 2 && (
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
                  downloadMarkdownFile(
                    `muse-relay-instruct-${slugifyMuseName(result?.name ?? name)}.md`,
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
            {result?.token ? (
              <TokenPanel token={result.token} />
            ) : (
              <div className="wiz-reopen-token-box">
                <p className="wiz-guide-note">{t("wiz.reopenTokenNote")}</p>
                <ErrorMsg text={error} />
                <button
                  type="button"
                  className={`btn-ghost btn-sm${rotatingToken ? " is-loading" : ""}`}
                  disabled={rotatingToken}
                  onClick={() => void handleRotateExistingToken()}
                >
                  <KeyIcon size={13} />
                  <span>{rotatingToken ? t("mm.rotateBusy") : t("wiz.reopenRotateToken")}</span>
                </button>
              </div>
            )}
          </div>
          <div className="actions">
            <button type="button" className="btn" onClick={() => setStep(3)}>
              {t("wiz.nextVerify")}
            </button>
            <button type="button" className="btn-ghost" onClick={props.onClose}>
              {t("wiz.doneClose")}
            </button>
          </div>
        </>
      )}

      {step === 3 && (
        <>
          <p className="lead">{t("wiz.leadVerify")}</p>
          <div className="wiz-contract-head">
            <label htmlFor="w-verify">{t("wiz.verifyLabel")}</label>
            <div className="wiz-contract-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  void copyText(result?.verificationPrompt ?? "", t("wiz.copiedVerify"))
                }
              >
                <CopyIcon size={13} />
                <span>{t("wiz.copyVerify")}</span>
              </button>
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => {
                  downloadMarkdownFile(
                    `muse-relay-verify-${slugifyMuseName(result?.name ?? name)}.md`,
                    result?.verificationPrompt ?? "",
                  );
                  toast(t("wiz.downloadedVerify"));
                }}
              >
                <DownloadIcon size={13} />
                <span>{t("wiz.downloadVerify")}</span>
              </button>
            </div>
          </div>
          <textarea
            id="w-verify"
            className="contract"
            readOnly
            rows={18}
            value={result?.verificationPrompt ?? ""}
          />
          <div className="actions">
            <button type="button" className="btn-ghost" onClick={() => setStep(2)}>
              {t("wiz.backStep")}
            </button>
            <button type="button" className="btn" onClick={props.onClose}>
              {t("wiz.doneClose")}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
