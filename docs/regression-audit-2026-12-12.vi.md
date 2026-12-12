# Báo cáo rà soát nhánh, cherry-pick và hồi quy (2026-12-12)

Phạm vi kiểm tra: lịch sử merge/cherry-pick/revert của `muse-relay` (từ `2a99a37` qua `c5c0981` và `2ce539d`) và `muse-relay-agent` (từ `9a7698f` đến `df682e9`). Không có commit `revert` nào trong lịch sử gần đây của cả hai repo.

## 1. Bảng đối chiếu tính năng và hồi quy

| Tên tính năng | Commit gốc | Trạng thái trên `main` | Bằng chứng | Test cần chạy |
|---|---|---|---|---|
| **Manual ↔ Desk ↔ OpenAI mode handoff** | `muse-relay` `c5c0981` (`feat/production-mode-handoff`) | **Còn kẹt trên nhánh** (chưa lên `main` `2ce539d`) | `git diff 2ce539d..65e4df3` cho thấy `mode-handoff.test.mts`, `cinemaManagerHoldsProduction`, guard 409 trên `/approve`, `/reject`, `/jobs` và các sửa đổi `cinemaManager.ts` chỉ có trên `feat/production-mode-handoff`. | `npx tsx --test server/tests/mode-handoff.test.mts` (trên nhánh `feat/production-mode-handoff`) |
| **Desk `>2/3` early review, `top_up`, `video` `review_candidates`, `PATCH /projects/:id`** | `muse-relay` `c5c0981` + `muse-relay-agent` `bfd4244` | **Lệch chéo repo**: đã lên `muse-relay-agent` `main` (`bfd4244`), **còn kẹt trên nhánh** ở `muse-relay` (`c5c0981`) | `muse-relay-agent` (`src/commands/projectConfig.ts`, `selectFrame.ts`, `payloads.ts`) gửi `top_up`, `review_candidates` cho video và gọi `PATCH /projects/:id`, nhưng `muse-relay` `main` (`server/src/tools.ts`, `deskStudio.ts`) chưa có `topUp` và `desk-early-selection.test.mts`. | `npx tsx --test server/tests/desk-early-selection.test.mts` (`muse-relay`); `npm test` (`muse-relay-agent`) |
| **Ưu tiên `idle` (`selectBusyProductionRecipientsStmt`) trong `reserveMuseRoundRobinTx`** | `muse-relay` `c5c0981` | **Còn kẹt trên nhánh** (đã gỡ khỏi `main` tại `2ce539d`) | `2ce539d` gỡ `selectBusyProductionRecipientsStmt` và `idle` khỏi `server/src/tools.ts` khi cherry-pick `686b575` vì statement này thuộc `c5c0981`. `main` giữ lại `preferred` và `unusedInRound`. | `npx tsx --test server/tests/dispatch-policy.test.mts` |
| **Dashboard UX & Ubuntu tray (`install-tray.sh`, `muse-relay-tray.py`)** | `muse-relay` `c5c0981` | **Còn kẹt trên nhánh** | `dashboard/src/**`, `scripts/ubuntu/**`, `server/src/{apikeys,deskAuth,index}.ts`, `server/src/db/schema.ts` chưa có trên `main`. | `npm --prefix dashboard run build` & `npm --prefix server run typecheck` |
| **`POST /api/desk/v1/projects/:id/retry` cho `cinema_manager`** | `muse-relay` `65e4df3` → `3e2fc01` | **Đã sửa trên `main`** | `c5c0981` từng thêm nhầm guard `orchestrator !== "desk"` → 409; `3e2fc01` đã sửa thành `orchestrator !== "cinema_manager"` (`409 cinema_manager_not_active`), truyền `preferred_agent` / `exclude_agent_ids` và trả `assigned_agent {id,name}`. | `npx tsx --test server/tests/desk-video-failover.test.mts` |
| **Tự sửa `invalid_params` bị đứt khi Gateway trả `error_code: "invalid_input"`** | `muse-relay` `7edfcde` + `muse-relay-agent` `bfd4244` | **Hồi quy trên `muse-relay-agent` `main`** (đã sửa trên nhánh `fix/audit-regressions`) | Gateway `7edfcde` đổi `invalid_params:...` thành `error_code: "invalid_input"`, nhưng `muse-relay-agent/src/workflow/orchestrator.ts:443` chỉ kiểm tra `updatedJob.error_code === "invalid_params"`, làm `classifyAndFixInvalidParams` không chạy với `"invalid_input"`. | `npm --prefix /mnt/d/AI/muse-relay-agent test` (`tests/desk-video-failover.test.ts`, `tests/desk-qa-20s.test.ts`) |
| **Failover/cooldown worker, `assigned_agent {id,name}`, `preferred_agent`/`exclude_agent_ids`, đồng bộ prompt `revise`/`status --sync`** | `muse-relay` `7edfcde`, `3e2fc01`; `muse-relay-agent` `bfd4244`, `df682e9` | **Đã lên `main` cả hai repo** | Có mặt đầy đủ trên `muse-relay` `origin/main` (`2ce539d`) và `muse-relay-agent` `origin/main` (`df682e9`). | `desk-video-failover.test.mts`, `dispatch-policy.test.mts`, `npm test` (`muse-relay-agent`) |

## 2. Bản sửa chuẩn bị trên nhánh `fix/audit-regressions`

1. **`muse-relay-agent` (`fix/audit-regressions`)**:
   - Sửa `src/workflow/orchestrator.ts:443` để `classifyAndFixInvalidParams` chạy cho cả `invalid_params` và `invalid_input` (vẫn dừng ngay nếu `classifyAndFixInvalidParams` trả `null`).
   - Bổ sung test trong `tests/desk-video-failover.test.ts` chứng minh `invalid_input` có thông điệp sửa được sẽ retry 1 lần với payload đã sửa, còn `invalid_input` không sửa được dừng ngay.
2. **`muse-relay` (`fix/audit-regressions`)**:
   - Lưu tài liệu đối chiếu này tại `docs/regression-audit-2026-12-12.vi.md`.
   - Khuyến nghị với `c5c0981`: nếu Codex duyệt đưa phần còn lại của `feat/production-mode-handoff` về `main`, cần merge/cherry-pick `c5c0981` để đồng bộ `top_up`, `video` `review_candidates`, `PATCH /projects/:id` với `muse-relay-agent` `main`.
