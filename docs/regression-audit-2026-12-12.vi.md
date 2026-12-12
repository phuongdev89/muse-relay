# Báo cáo khôi phục tính năng từ `c5c0981` và đối chiếu hồi quy (2026-12-12)

Nhánh khôi phục: `feat/restore-studio-features` (tạo từ `main` `2ce539d`, giữ nguyên toàn bộ bản sửa failover/cooldown/retry/diagnostics `7edfcde`, `3e2fc01`, `2ce539d`).

## Bảng đối chiếu chi tiết

| Hạng mục / Tính năng | Commit nguồn | Trạng thái trên `main` (`2ce539d`) | Trạng thái trên `feat/restore-studio-features` | Bằng chứng & Test |
|---|---|---|---|---|
| **Thanh hạn mức (`UsageBar`) biểu thị phần còn lại & bỏ chữ "tuần này"** | `c5c0981` | Chưa có | **Đã khôi phục** (`fe678f8`) | `dashboard/src/components/chat/UsageBar.tsx` dùng `Track percent={remaining}`, `additionalRemaining`, bỏ `usage.weeklyLabel`; `dashboard` `tsc --noEmit && vite build` pass. |
| **Chuyển trực tiếp 2 chiều Manual ↔ Desk ↔ OpenAI (6 hướng), giữ dữ liệu & quyền điều phối** | `c5c0981` | Chưa có | **Đã khôi phục** (`f4eedc1`) | `server/src/{db/schema,cinemaManager,deskStudio,tools}.ts`, `dashboard/src/{components/modals/ToolProjectModal,ProjectWizard,views/CinemaFlowCanvas,lib/api,lib/i18n}.ts`; `server/tests/mode-handoff.test.mts` kiểm đủ 6 hướng + giữ storyboard/asset + guard 409. |
| **API Gateway cho Desk CLI (`top_up`, `video` `review_candidates`, `worker_count`, `>2/3` early selection, `PATCH /projects/:id`)** | `c5c0981` | Chưa có (lệch chéo với `muse-relay-agent` `bfd4244`) | **Đã khôi phục** (`f4eedc1`) | `server/src/tools.ts`, `server/tests/desk-early-selection.test.mts` pass; vẫn giữ nguyên failover/cooldown/`POST /retry` của `main`. |
| **Ưu tiên `idle` (`selectBusyProductionRecipientsStmt`) sau tiêu chí 1–2** | `c5c0981` | Đã gỡ ở `2ce539d` | **Đã khôi phục** (`f4eedc1`) | `server/src/productionQuota.ts`, `server/src/tools.ts`, `server/tests/dispatch-policy.test.mts` (6/6 pass). |
| **Ghi nhận usage & tên credential Desk (`deskUsageMiddleware`, `handleUsageLogs`)** | `c5c0981` | Chưa có | **Đã khôi phục** | `server/src/{apikeys,deskAuth,index}.ts`; `server` `tsc --noEmit && tsc` pass. |
| **Dashboard UX phụ trợ (`StudioChat` trong `InspectorPanel`, `NewConversationModal` grid, SSR `useDashboardClock`)** | `c5c0981` | Chưa có | **Đã khôi phục** | `dashboard/src/{App,components/layout/InspectorPanel,components/modals/NewConversationModal,components/modals/ToolProjectModal.css,lib/useDashboardClock}`; `dashboard` build pass. |
| **Ubuntu tray (`install-tray.sh`, `muse-relay-tray.py`, `muse-relay-icon.png`)** | `c5c0981` | Chưa có | **Đã khôi phục** | `scripts/ubuntu/*` có mặt trên nhánh. |
| **Hồi quy `orchestrator.ts` bỏ sót `invalid_input`** | `muse-relay` `7edfcde` + `muse-relay-agent` `bfd4244` | Hồi quy trên `muse-relay-agent` `main` (`df682e9`) | **Đã sửa trên `muse-relay-agent` `fix/audit-regressions` (`bbb0547`)** | `src/workflow/orchestrator.ts:443` + `tests/desk-video-failover.test.ts` (51/51 pass). |
