import { useState, type ReactNode } from "react";
import { useLang } from "../../lib/i18n";
import { ChevronLeftIcon, ChevronRightIcon } from "../common/Icons";

const PAGE_SIZE = 4;

export function CanvasCandidateGrid<T>({items, renderItem, progress}: {
  items: T[];
  renderItem: (item: T, index: number) => ReactNode;
  progress?: ReactNode;
}) {
  const {lang} = useLang();
  const [requestedPage, setPage] = useState(0);
  const pageCount = Math.ceil(items.length / PAGE_SIZE);
  const page = Math.min(requestedPage, Math.max(0, pageCount - 1));
  const start = page * PAGE_SIZE;
  const visible = items.slice(start, start + PAGE_SIZE);

  return (
    <div className="cf-cand-pages">
      <div className={`cf-cand-grid count-${visible.length}`}>
        {visible.map((item, index) => renderItem(item, start + index))}
      </div>
      {(pageCount > 1 || progress) && (
        <div className="cf-cand-footer">
          {progress && <div className="cf-cand-progress" aria-live="polite">{progress}</div>}
          {pageCount > 1 && (
            <div className="cf-cand-pagination" role="group" aria-label={lang === "vi" ? "Trang phương án" : "Candidate pages"}>
              <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)}
                aria-label={lang === "vi" ? "Trang trước" : "Previous page"}><ChevronLeftIcon size={14} /></button>
              <span aria-live="polite">{page + 1} / {pageCount}</span>
              <button type="button" disabled={page === pageCount - 1} onClick={() => setPage(page + 1)}
                aria-label={lang === "vi" ? "Trang tiếp" : "Next page"}><ChevronRightIcon size={14} /></button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}


export function IngredientsMediaGallery({ approved, candidates }: {
  approved?: ReactNode;
  candidates?: ReactNode;
}) {
  const { t } = useLang();
  const [showApproved, setShowApproved] = useState(false);
  const hasBoth = Boolean(approved && candidates);
  return (
    <div className="cf-ingredients-gallery">
      {hasBoth && (
        <div className="cf-ingredients-gallery-toolbar">
          <button
            type="button"
            className="cf-seg-btn"
            aria-pressed={!showApproved}
            onClick={() => setShowApproved(false)}
          >
            {t("cf.ingredientsCandidatesTab")}
          </button>
          <button
            type="button"
            className="cf-seg-btn"
            aria-pressed={showApproved}
            onClick={() => setShowApproved(true)}
          >
            {t("cf.ingredientsApprovedTab")}
          </button>
        </div>
      )}
      {candidates && !(hasBoth && showApproved) ? (
        <div className="cf-ingredients-gallery-candidates">{candidates}</div>
      ) : (
        <div className="cf-ingredients-stage">{approved}</div>
      )}
    </div>
  );
}
