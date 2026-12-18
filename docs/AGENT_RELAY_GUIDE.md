# Hướng dẫn chi tiết kết nối & vận hành Agent Relay

Tài liệu này lưu hướng dẫn chi tiết cho agent khi cài đặt, kết nối và vận hành Muse Relay. Bản tóm tắt gửi qua chat chỉ giữ thông tin kết nối, khóa cấu hình, public key, liên kết repo và đường dẫn tới tài liệu này.

## 1. Liên kết repo & quy ước version/seq từ Release Tag

- **Relay Helper**: `https://github.com/phuongdev89/muse-relay-helper` (branch `main`)
- **Relay Watcher**: `https://github.com/phuongdev89/muse-webapp-relay-watcher` (branch `main`)

### Xác định `RELAY_VERSION` và `PATCH_SEQ`
- Lấy từ **release tag** mới nhất của repo tương ứng (ví dụ `git describe --tags --abbrev=0` hoặc mục Releases trên GitHub).
- Quy ước tag: `v<semver>` (ví dụ `v2.0.3`), kèm `patch_seq` (số nguyên) trong tag annotation / release notes (hoặc dạng `v<semver>-seq.<N>`).
- Lưu bền `RELAY_VERSION`, `PATCH_SEQ`, `LAST_SEEN_PATCH_SEQ`, `VERSION_SEQ` trong state file của relay. Fix local không tự tăng version/seq.

## 2. Bảo mật & Secure Vault

- **Điều kiện tiên quyết trước khi cài đặt**: Mở form bảo mật để owner nhập `RELAY_TOKEN` vào **Secure Vault** trước khi tiếp tục thực hiện các bước cài đặt và kết nối.
- **Không** gửi `RELAY_TOKEN`, `RELAY_SIGNING_SECRET` hoặc server secret qua chat.
- `RELAY_TOKEN` chỉ nhận qua **Secure Vault** (custom connector `api_key`, header `X-Relay-Token`, `api_hosts` chỉ gồm đúng gateway host).
- `PATCH_PUBLIC_KEY` (Ed25519 raw 32-byte base64) dùng để xác minh manifest bản vá; ghim vào state file bền của relay.

## 3. Giao thức kết nối lai (WS chuông thuần + HTTP claim/submit)

- Mọi request tới gateway host gửi kèm `User-Agent: AgentRelayGateway/<RELAY_VERSION>` và tắt HTTP redirect cho request mang credential.
- Header định danh ổn định trên mọi HTTP request (`claim_message`, `submit_result`, `report_progress`, `upload`, `files/:id`, `claim_patch`, `submit_patch_result`) và WebSocket handshake: `X-Muse-Id` (UUID v4 ổn định do client quản lý trong `.env` `RELAY_MUSE_ID`, fallback `state.json`), đi cùng `X-Worker-Chat-Id`, `X-Runner-Id`. `X-Muse-Id` không phải secret; `X-Relay-Token` vẫn là credential xác thực chính.
- **WebSocket** (`GET wss://<host>/functions/v1/ws`):
  - Headers: `x-relay-token`, `X-Relay-Version`, `X-Patch-Seq`, `X-Muse-Id`, `X-Worker-Chat-Id`, `X-Runner-Id`, `User-Agent`.
  - Frame `message_available` / `patch_available` chỉ là chuông báo; claim nguyên tử chỉ thực hiện qua HTTP `POST /functions/v1/claim_message` hoặc `/functions/v1/claim_patch`.
  - Frame `submit_result` qua WS hỗ trợ trường optional `muse_id` (UUID), `worker_chat_id`, `runner_id`.
  - Gửi `ping` JSON mỗi 75s kèm `relay_version`, `patch_seq`, `status` (`Live` | `Sleep`); trả native pong cho native ping (30s).
- **HTTP Claim / Submit / Progress / Notify**:
  - `POST /functions/v1/claim_message` (`{}` hoặc `{"wait_seconds": 20}`).
  - `POST /functions/v1/report_progress` (bắt buộc khi chạy task `stage="processing"`, gửi kèm `media_types: ["image"|"video"]` ngay khi agent thực sự khởi chạy công cụ tạo ảnh/video; không gửi khi chỉ phân tích file đính kèm hay dựng ảnh preview `.webp`).
  - `POST /functions/v1/submit_result`:
    - **Final (`done` / `failed`)**: đóng claim, giải phóng lease. Submit thêm sau final trả `409 result_already_exists`.
    - **Multi-submit `progress`**: `{message_id, claim_id, status:"progress", seq:1.., need_extend_lease?:boolean, output:{file_paths:[], notes:null, text:"..."}}`. Bắt buộc khớp `X-Muse-Id` đã claim (`403 muse_id_mismatch`). `need_extend_lease=true` reset `claim_expires_at = server_received_at + 1800s` (cố định, không cộng dồn); `false`/vắng giữ hạn cũ. Retry cùng `(message_id, claim_id, seq)` trả `200 duplicate:true` không tạo bản trùng và không gia hạn thêm.
    - **Proactive `notify`**: `{message_id:<UUID client sinh>, claim_id:null, status:"notify", recipient, thread_id:null|id, kind:"notify"|"error_report"|"question", text, dedup_key}`. Dedupe `dedup_key` 7 ngày (`200 duplicate:true`). Client tự giới hạn tối đa 5 tin/ngày/recipient.
  - **Command `/progress <message_id>` & `/watcher`**:
    - `/progress <message_id>`: trả `done` với JSON `{message_id, state, progress_seq, last_progress_text, last_progress_at, claim_expires_at}` (`state` thuộc `processing|stuck|done|failed|not_found`), không đóng hay gia hạn tin gốc.
    - `/watcher`: trả `done` với JSON đúng 3 thuộc tính `messages`, `runners`, `workers` (mỗi thuộc tính có `total` và các trạng thái trực tiếp, không `by_state`, không thêm trường).
  - Upload tài nguyên `gw://` qua `POST /functions/v1/upload` (bắt buộc `X-Message-Id`, `X-Claim-Id`, khuyến nghị `X-Content-Sha256`).

## 4. Kênh vá bảo trì Ed25519

- `POST /functions/v1/claim_patch` và `POST /functions/v1/submit_patch_result`.
- Quy trình fail-closed:
  1. Kiểm tra manifest đủ 12 trường (`patch_id`, `recipient_id`, `version_seq`, `semver`, `direction`, `target_patch_seq`, `target_semver`, `issued_at`, `expires_at`, `nonce`, `operations`, `artifact_sha256`), `version_seq > LAST_SEEN_PATCH_SEQ`, `nonce` chưa dùng, `expires_at` trong tương lai `<= 7` ngày.
  2. Xác minh chữ ký Ed25519 trên canonical JSON bằng `PATCH_PUBLIC_KEY` đã ghim.
  3. Tải artifact (nếu có) và đối chiếu `artifact_sha256`.
  4. Chờ owner cho phép -> snapshot trạng thái hiện tại -> thực thi từng operation -> chạy test -> cập nhật `RELAY_VERSION`, `PATCH_SEQ`, `LAST_SEEN_PATCH_SEQ`, `nonce` -> `submit_patch_result` (`applied` hoặc rollback + `failed`).
  5. Submit kết quả trước `claim_expires_at` (mặc định 30 phút hoặc theo cấu hình của bản vá).

## 5. Runner, Watcher, Hooks & Supervisor

- Cài đặt và kiểm tra theo `docs/RELAY_GATEWAY.md`, `docs/GUIDE.md`, `relay.py`, `tests/` trong `muse-relay-helper` và `README.md`, `space.json`, `server/src/privileged.ts` trong `muse-webapp-relay-watcher`.
- Đảm bảo 5 thư mục inbox (`0_exception`..`4_failed`), 5 hook (`claim`, `stuck-chat`, `watchdog`, `claim-patch`, `watcher`), và 2 scheduled task 5 phút (`gateway-relay-poll`, `giam-sat-relay-refresh`).
