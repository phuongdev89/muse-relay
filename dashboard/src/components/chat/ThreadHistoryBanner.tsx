import { useLang } from "../../lib/i18n";

/** Top status/action banner for loading older pages in reverse-scroll threads. */
export function ThreadHistoryBanner(props: {
  visible: boolean;
  loadingOlder: boolean;
  olderError: string;
  hasMore: boolean;
  onLoadOlder: () => void;
}) {
  const { t } = useLang();
  if (!props.visible) return null;

  return (
    <div className="thread-history-banner">
      {props.loadingOlder ? (
        <span className="thread-history-status">{t("thread.loadingOlder")}</span>
      ) : props.olderError ? (
        <button
          type="button"
          className="thread-load-older-btn is-error"
          onClick={props.onLoadOlder}
        >
          {t("thread.loadOlderErr", { err: props.olderError })}
        </button>
      ) : props.hasMore ? (
        <button
          type="button"
          className="thread-load-older-btn"
          onClick={props.onLoadOlder}
        >
          {t("thread.loadOlder")}
        </button>
      ) : (
        <span className="thread-history-status">{t("thread.reachedStart")}</span>
      )}
    </div>
  );
}
