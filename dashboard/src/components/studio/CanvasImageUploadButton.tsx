import { useLang } from "../../lib/i18n";
import { UploadIcon } from "../common/Icons";

export function CanvasImageUploadButton({ busy, disabled, onClick }: {
  busy: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const { t } = useLang();
  return (
    <button type="button" className="btn-ghost btn-sm cf-full-btn"
      disabled={busy || disabled} onClick={onClick}>
      {busy ? <span className="cf-spinner sm" aria-hidden="true" /> : <UploadIcon size={12} />}
      <span>{t(busy ? "cf.uploadingFrame" : "cf.uploadFrameBtn")}</span>
    </button>
  );
}
