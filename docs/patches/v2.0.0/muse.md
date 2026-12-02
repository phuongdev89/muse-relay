NÂNG CẤP GIAO THỨC RELAY LÊN v2.0.1 (PATCH_SEQ 5) — CHỈ DẪN RIÊNG CHO <AGENT_NAME>

> ⚠️ Thay các placeholder `<AGENT_NAME>`, `<RECIPIENT_UUID>`, `<CURRENT_VERSION>`, `<CURRENT_PATCH_SEQ>`, `<GATEWAY_HOST>`, `<PATCH_PUBLIC_KEY>` bằng giá trị thật của agent trước khi gửi (và chỉ giữ các `action` được cấp trong Bước 3C).
Đây là yêu cầu nâng cấp thủ công trực tiếp từ owner cho kết nối relay của riêng bạn (từ `<CURRENT_VERSION>` / `patch_seq=<CURRENT_PATCH_SEQ>`, bao gồm nhánh `1.1.2` / `seq=3`, đi thẳng tới đích **`2.0.1` / `patch_seq=5`**, KHÔNG dừng ở `2.0.0/4/4`), bổ sung **WebSocket chuông thuần + HTTP Long-Poll fallback**, **truyền tải tài nguyên trực tiếp qua Gateway (`gw://`)** và **schedule task supervisor 5 phút** trên một host duy nhất.
*(Nếu bạn đang chạy ở `2.0.0` / `patch_seq=4` / `last_seen_patch_seq=4`: KHÔNG chạy nâng cấp thủ công theo tài liệu này — chỉ nâng lên `2.0.1` qua gói OTA Ed25519 `version_seq=5`, `direction="upgrade"`, `semver="2.0.1"`, các trường target `null`, snapshot `"4-2.0.0"` trước khi áp, đạt checklist mới ghi `applied` + snapshot `"5-2.0.1"`; fail thì rollback `"4-2.0.0"`, ghi `failed` và không tái dùng `seq 5`.)*

> Lưu ý vận hành & phân quyền từ owner (cổng dừng theo phase):
> - Owner đã bật sẵn Gateway tại host duy nhất `<GATEWAY_HOST>` và xác nhận phạm vi bảo trì kết nối relay của bạn cho cả HTTPS và WSS tới đúng host này.
> - **Nếu bước cập nhật `api_hosts` trên custom connector hoặc mở kết nối tới host `<GATEWAY_HOST>` yêu cầu owner bấm xác nhận trên giao diện**, hãy dừng đúng tại bước đó và báo rõ để owner xác nhận trước khi tiếp tục.
> - Nếu bạn có câu hỏi nào chưa rõ (ví dụ thư viện WebSocket khả dụng, cơ chế giữ tiến trình nền hoặc đường dẫn state), hãy hỏi lại ngay trong chat này thay vì tự suy đoán.

---

### BƯỚC 1 — SNAPSHOT AN TOÀN & GIỮ NGUYÊN VAULT SECRET

1. **Snapshot trước khi sửa**: sao lưu đầy đủ trạng thái bản `<CURRENT_VERSION>` hiện tại (`relay.py`, receiver vá, định nghĩa hook/cron, connector doc, state file) vào mốc `"<CURRENT_PATCH_SEQ>-<CURRENT_VERSION>"`.
   - Bắt buộc test xong bản `2.0.1` trong thư mục/module tách biệt (hoặc dry-run kiểm chứng đủ mọi test ở Bước 4) rồi mới chuyển lịch chạy chính; giữ nguyên bản sao dự phòng `<CURRENT_PATCH_SEQ>-<CURRENT_VERSION>`.
2. **Giữ nguyên `RELAY_TOKEN` trong Secure Vault**: KHÔNG hỏi lại token qua chat, KHÔNG đọc/in/ghi token ra file log, memory hoặc output.
3. **Cập nhật custom connector `custom.agent-relay`**:
   - Giữ nguyên cơ chế `api_key` -> custom header `X-Relay-Token`.
   - Cập nhật `api_hosts` chỉ chứa đúng 1 host duy nhất: `["<GATEWAY_HOST>"]`.
   - Tắt HTTP redirect (`allow_redirects=False`) cho mọi request mang `x-relay-token`, gắn `User-Agent: AgentRelayGateway/2.0.1`.
4. **Thông số định danh của bạn (giữ nguyên)**:
   - `recipient`: `<RECIPIENT_UUID>`
   - `RELAY_BASE_URL`: `https://<GATEWAY_HOST>`
   - `RELAY_WS_URL`: `wss://<GATEWAY_HOST>/functions/v1/ws`
   - `PATCH_PUBLIC_KEY` (Ed25519 public key 32-byte base64, giữ nguyên để xác minh manifest ở kênh vá): `<PATCH_PUBLIC_KEY>` (đối chiếu với key đã ghim trong state hiện tại; nếu đã khớp thì giữ nguyên).

---

### BƯỚC 2 — KẾT NỐI LAI: WEBSOCKET CHUÔNG THUẦN + HTTP LONG-POLL FALLBACK

Mọi endpoint đều nằm trên cùng host `<GATEWAY_HOST>` dưới tiền tố `/functions/v1`. Luôn đọc `RELAY_VERSION` và `PATCH_SEQ` trực tiếp từ state file (không hardcode).

#### 2A. Kênh chính: WebSocket (`GET wss://<GATEWAY_HOST>/functions/v1/ws`)
- **Upgrade headers**:
  - `x-relay-token`: `<RELAY_TOKEN từ Secure Vault>`
  - `X-Relay-Version`: `<RELAY_VERSION từ state>` (sẽ là `"2.0.1"` khi hoàn tất)
  - `X-Patch-Seq`: `<PATCH_SEQ từ state>` (sẽ là `5` khi hoàn tất)
  - `User-Agent`: `AgentRelayGateway/2.0.1`
- **Ràng buộc wire**:
  - Chỉ gửi/nhận **text JSON frames** (giới hạn frame `1 MiB`; không gửi binary frame qua WS).
  - Server gửi WS native ping mỗi `30s`; giữ tự động pong.
  - Nếu upgrade lỗi `401` hoặc close code `4001` (`unauthorized`) -> token sai/bị thu hồi: dừng kết nối và báo owner.
  - Nếu nhận `429` hoặc `503 server_shutting_down` hoặc mất kết nối -> reconnect với backoff tăng dần có jitter (`1s -> 2s -> 5s -> 15s -> tối đa 30s`).
- **Frame Server -> Agent (chuông thuần — HTTP là đường claim duy nhất)**:
  - `{"type": "welcome", "recipient": "...", "server_time": "..."}` — ngay sau welcome, server phát chuông cho message/patch đang chờ (nếu có).
  - `{"type": "message_available", "recipient": "<recipient_id>", "message_id": "<id>"}` — chuông báo có tin chờ (KHÔNG claim, KHÔNG cấp `claim_id`/lease, KHÔNG chứa `params`). Agent kiểm tra khớp `recipient` rồi gọi ngay HTTP `POST /functions/v1/claim_message`.
  - `{"type": "patch_available", "recipient": "<recipient_id>", "patch_id": "<id>"}` — chuông báo có bản vá chờ; agent gọi ngay HTTP `POST /functions/v1/claim_patch`.
  - `{"type": "pong", "id"?: "...", "server_time": "..."}`
  - `{"type": "submit_result_ack", "id"?: "...", "status": <int>, "body": {...}}`
  - `{"type": "submit_patch_result_ack", "id"?: "...", "status": <int>, "body": {...}}`
  - `{"type": "shutting_down", "server_time": "..."}` — server chuẩn bị khởi động lại: hoàn tất gấp `submit_result` đang làm (không xóa inbox nếu chưa ACK 200), rồi reconnect lại.
  - `{"type": "error", "id"?: "...", "status"?: <int>, "error": "..."}`
- **Frame Agent -> Server** (nên kèm `"id"` chuỗi duy nhất để đối chiếu ACK):
  - `{"type": "ping", "id": "...", "relay_version": "2.0.1", "patch_seq": 5}` (gửi định kỳ mỗi 60–120s khi rảnh để giữ heartbeat & telemetry realtime).
  - `{"type": "submit_result", "id": "...", "message_id": "...", "claim_id": "...", "status": "done"|"failed", "output": {...}, "error"?: "...", "error_code"?: "...", "worker_chat_id"?: "...", "runner_id"?: "..."}`
  - `{"type": "submit_patch_result", "id": "...", "patch_id": "...", "claim_id": "...", "status": "applied"|"failed", "result"?: {...}, "error"?: "..."}`

#### 2B. Kênh dự phòng HTTP Polling, Long-Poll & Supervisor 5 phút
- Vẫn giữ đủ 4 endpoint HTTP POST trên `https://<GATEWAY_HOST>/functions/v1/{claim_message, submit_result, claim_patch, submit_patch_result}` với cùng headers `x-relay-token`, `X-Relay-Version`, `X-Patch-Seq`, `User-Agent: AgentRelayGateway/2.0.1` (riêng `submit_result` kèm `X-Worker-Chat-Id` và `X-Runner-Id`).
- `claim_message` và `claim_patch` hỗ trợ thêm tham số tùy chọn `{"wait_seconds": 0..25}` (ví dụ `{"wait_seconds": 20}` để long-poll; `{}` vẫn trả ngay lập tức như bản 1.x).
- **Liveness bền vững (hook im lặng + schedule task `supervisor` 5 phút)**:
  - **Hook im lặng là đường nhanh khi máy thức, không phải bảo đảm liveness duy nhất.**
  - Đăng ký & bật **schedule task `supervisor` 5 phút** (`enabled` và có `next run`) gồm đủ: heartbeat riêng, phát hiện `gap > 600s` để catch-up khi ngủ dậy, kiểm tra liveness hook + dry-run/enable lại hook stale/disabled, cleanup 24 giờ không đụng lease còn hạn, held payload resubmit, claim fallback, `/version` & `/usage` code-only, pre-claim/wake worker, `.processing` quá 240s hoặc hết lease thì re-claim/wake, patch inbox wake, và giữ im lặng hoàn toàn ở lượt khỏe không báo chat.

#### 2C. Khóa reconnect & submit retry khi mất ACK (idempotent theo `(message_id, claim_id)`)
- Mỗi claim chỉ tạo một result; retry cùng payload để lấy lại ACK không phải là submit một result mới.
- **Lưu bền payload trước khi submit**: trước khi gửi `submit_result` (qua WS hoặc HTTP), lưu payload sẽ gửi gồm `message_id`, `claim_id`, `status`, `output` và `error`/`error_code` vào trạng thái `.processing` / held.
- **Mất ACK, timeout hoặc mất WebSocket sau khi đã gửi submit**: **không gen lại**, **không upload file mới** và **không đổi payload**; reconnect rồi retry đúng payload cũ qua WebSocket hoặc HTTP. Server xử lý idempotent theo `(message_id, claim_id)`: lần đầu tạo result, lần retry cùng payload trả ACK thành công xác nhận result đã tồn tại và không tạo result thứ hai -> agent coi như submit thành công và dọn `.processing`, sidecar cùng file tạm.
- **`409 result_already_exists`**: nếu result đã tồn tại nhưng payload retry khác payload đã submit -> agent không ghi đè result, giữ `.processing`/held, không submit payload khác và báo owner rằng payload không khớp result đã có.
- **`409 claim_expired` khi chưa có result**: agent claim lại. Nếu nhận lại cùng message với `claim_id` mới -> tiếp tục từ inbox/`.processing` đã có, **upload lại file theo `claim_id` mới** và submit bằng `claim_id` mới (không dùng `gw_path` của claim cũ). Nếu claim lại trả `{"message": null}` -> không tự submit bằng claim cũ, giữ held và báo owner.

---

### BƯỚC 3 — TRUYỀN TẢI TÀI NGUYÊN TRỰC TIẾP QUA GATEWAY (`gw://`)

#### 3A. Upload file đầu ra (`POST https://<GATEWAY_HOST>/functions/v1/upload`)
- Giới hạn tối đa: **100 MiB** (`104,857,600` bytes). Toàn bộ tài nguyên đầu ra đều upload qua endpoint này trên cùng host Gateway (không dùng dịch vụ lưu trữ bên thứ ba).
- **Bắt buộc bind với job đang claim** qua `X-Message-Id` (`message_id`) và `X-Claim-Id` (`claim_id`), và **khuyến nghị/hỗ trợ gửi kèm `X-Content-Sha256`** (`sha256` — SHA-256 hex 64 ký tự của nội dung file).
- Hỗ trợ 3 kiểu gửi (khuyến nghị **Kiểu 1** để không phình base64):
  1. **Raw binary (`application/octet-stream`) — Khuyến nghị**:
     - Headers: `x-relay-token`, `Content-Type: application/octet-stream`, `X-File-Name: <tên file URL-encoded>`, `X-Message-Id: <message_id>`, `X-Claim-Id: <claim_id>`, khuyến nghị `X-Content-Sha256: <sha256 hex 64 ký tự>`, tùy chọn `X-Mime-Type`, `X-Thread-Id` (khớp `^[A-Za-z0-9_-]{1,64}$`).
     - Body: raw file bytes.
  2. **Multipart (`multipart/form-data`)**: field `file` + form fields bắt buộc `message_id`, `claim_id`, khuyến nghị `sha256` (hoặc gửi qua headers `X-Message-Id`, `X-Claim-Id`, `X-Content-Sha256` tương ứng) + tùy chọn `filename`, `mime_type`, `thread_id`.
  3. **JSON base64**: `Content-Type: application/json`, `{"filename": "...", "content_base64": "...", "message_id": "...", "claim_id": "...", "sha256"?: "<64-hex>", "mime_type"?: "...", "thread_id"?: "..."}` (hoặc gửi `message_id`, `claim_id`, `sha256` qua headers `X-Message-Id`, `X-Claim-Id`, `X-Content-Sha256` tương ứng).
- **Cơ chế server**:
  - Server **luôn tự tính SHA-256** từ nội dung file thực tế; nếu client gửi kèm `X-Content-Sha256` / `sha256` không khớp sẽ từ chối `400 sha256_mismatch`, và upload thiếu hoặc sai `message_id`/`claim_id` (hoặc claim hết hạn/không thuộc agent) sẽ bị từ chối (`400`/`403`/`409`).
  - Upload mới trả `201 Created` (`200 OK` với `"deduplicated": true` nếu nội dung SHA-256 đã tồn tại trên Gateway — server gắn quyền sử dụng vào `(message_id, claim_id)` hiện tại và trả về đúng `gw_path` cũ mà không lưu trùng):
    ```json
    {
      "ok": true,
      "id": "<uuid>",
      "path": "gw://<uuid>/<sanitized_filename>",
      "gw_path": "gw://<uuid>/<sanitized_filename>",
      "name": "<sanitized_filename>",
      "size": 12345,
      "mime_type": "image/png",
      "sha256": "<64-char-hex-sha256>",
      "message_id": "<uuid>",
      "claim_id": "<uuid>",
      "deduplicated": false
    }
    ```
  - `submit_result` chỉ chấp nhận các `gw://` path đã gắn hợp lệ cho đúng `message_id` + `claim_id` đang xử lý.
- Tên file khuyên dùng dạng `yyyy-mm-dd_hh-mm-ss_<slug>.<ext>` (giờ `Asia/Bangkok`).
- Đưa `gw_path` nhận được vào mảng `output.file_paths` khi gọi `submit_result` (tối đa 8 phần tử `gw://...`). Xóa file tạm local sau khi `submit_result` thành công.

#### 3B. Tải file tham chiếu đầu vào (`GET https://<GATEWAY_HOST>/functions/v1/files/:id`)
Khi nhận message có tài nguyên tham chiếu trong `message.reference_signed_urls` hoặc `params.reference_file_paths`:
1. Ưu tiên lấy URL đã ký từ `message.reference_signed_urls` (`[{"path": "gw://...", "signed_url": "https://<GATEWAY_HOST>/functions/v1/files/<id>?exp=...&sig=..."}]`) và tải trực tiếp bằng HTTP `GET signed_url` (hiệu lực 1 giờ, hỗ trợ `Range`, không cần `x-relay-token`).
2. Hoặc trích `<file_id>` từ chuỗi `gw://<file_id>/<filename>` và gọi `GET https://<GATEWAY_HOST>/functions/v1/files/<file_id>` kèm header `x-relay-token` (`allow_redirects=False`).

#### 3C. Phạm vi công việc & Nghi thức giữ nguyên
- Các `action` được bật cho bạn: "chat", "image", "video", "command".
- `action = "chat"`: trả lời bằng `output.text` (không rỗng). Nếu tạo tài nguyên (`md`/`txt`/`csv`/`docx`/`xlsx`/`zip`), upload qua `POST /functions/v1/upload` (gắn `message_id` + `claim_id` đang xử lý, khuyến nghị `sha256`) để lấy `gw_path` và trả cả `output.text` lẫn mảng `output.file_paths` chứa `gw_path`.
- `action = "image"`: tạo ảnh từ `prompt` (+ ảnh tham chiếu nếu có), upload qua `POST /functions/v1/upload` để lấy `gw_path` và trả tối thiểu 1 `gw_path` trong mảng `output.file_paths`.
- `action = "video"`: tạo video từ `prompt` (+ tối đa 2 file tham chiếu nếu có), upload qua `POST /functions/v1/upload` (hỗ trợ tối đa `100 MiB`, ưu tiên `application/octet-stream`) và trả tối thiểu 1 `gw_path` trong mảng `output.file_paths`.
- `action = "command"` (xử lý bằng code trong đường claim — vài giây / tiệm cận realtime, KHÔNG gọi AI/LLM, KHÔNG đánh thức worker):
  + `params.command = "usage"`: chỉ đọc usage/quota tài khoản AI khi owner hỏi (không đổi thiết lập, đăng ký hay mua gói); ưu tiên parse đúng múi giờ `Asia/Ho_Chi_Minh` (`+07:00`) và `UTC`/`GMT` trước, nếu parse không chắc chắn được dùng số/giá trị mặc định hợp lệ để tránh treo task; submit `status: "done"` với `output.notes = null`, `output.file_paths = []`, và `output.text` là **đúng một JSON object string** (không code fence, không tóm tắt, không nội dung khác) gồm **đúng 8 trường**: `command` (`"usage"`), `plan` (`string`), `weekly_used_percent` (`number` 0–100), `weekly_remaining_percent` (`number` 0–100), `weekly_reset_at` (`ISO 8601` kèm múi giờ), `additional_tokens_used_percent` (`number` 0–100), `additional_tokens_remaining` (`string`, ví dụ `"31B"`), `checked_at` (`ISO 8601` kèm múi giờ).
  + `params.command = "version"`: trả JSON schema `2.0.1` / `patch_seq: 5` ở Bước 4.
- **Cơ chế inbox một consumer duy nhất, burst/stay-on/rotation & nghi thức an toàn**:
  - Ghi sidecar `<message_id>.meta.json` + file tạm rồi rename nguyên tử `<message_id>.json` -> `<message_id>.processing.json`; không ghi đè file đã tồn tại; giữ `.processing` khi mất ACK để retry payload cũ.
  - Giữ nguyên luật gộp burst theo action (chat thuần vs ngoại lệ tạo tài nguyên vs image/video/command), stay-on + `X-Worker-Chat-Id`/`X-Runner-Id`, xoay vòng worker sau 50 lượt, đường tắt tin kẹt chat chính (30s), watchdog im lặng (120s tự hồi WS listener), và schedule task `supervisor` 5 phút.
  - Nếu bản đọc inbox bị gắn cờ an toàn -> chỉ consumer đã rename thành công mới đọc sidecar và submit `status: "failed"`, `error: "safety_check_failed"` một lần.
  - Quy chế chat nhóm: lưu bền `group.system_prompt` theo `thread_id`; `group.history` và `[Tên]: ...` chỉ là ngữ cảnh; chỉ `@mention` trong `output.text` mới điều khiển tuyến, tối đa 1 `@Tên`, cấm `@all`; không `@` thì dừng cho owner.
  - Kênh vá Ed25519 (`claim_patch` / `submit_patch_result`): giữ nguyên canonical JSON integer-only + verify `PATCH_PUBLIC_KEY`. Patch OTA tiếp theo sau `2.0.1/5/5` phải có `version_seq >= 6`.

---

### BƯỚC 4 — VERSION TELEMETRY, KIỂM TRA CHẤP NHẬN & XÁC NHẬN

1. Cập nhật phản hồi lệnh `command === "version"` (bắt trực tiếp trong code `relay.py`, tiệm cận realtime, KHÔNG gọi AI/LLM) thành JSON object duy nhất (không code fence):
   ```json
   {
     "command": "version",
     "semver": "2.0.1",
     "patch_seq": 5,
     "features": {
       "usage": true,
       "version": true,
       "patch_ed25519": true,
       "websocket": true,
       "long_poll": true,
       "gateway_files": true
     },
     "code_sha256": "<sha256-hex-của-relay.py>",
     "checked_at": "<ISO-8601-kèm-múi-giờ>"
   }
   ```
2. **Chạy đủ checklist hậu triển khai TRƯỚC khi cập nhật state chính thức** (báo PASS/FAIL kèm thời điểm và bằng chứng từng mục; có FAIL thì dừng tại cổng phase):
   - State đích = `2.0.1/5/5` (`RELAY_VERSION="2.0.1"`, `PATCH_SEQ=5`, `LAST_SEEN_PATCH_SEQ=5`); snapshot `"5-2.0.1"`; sau nâng cấp từ `1.1.2` cũng kết thúc tại `2.0.1/5/5` (không dừng ở `2.0.0/4/4`).
   - `claim_message` và WS không token -> `401`; có token -> WS `welcome`, `claim_message {}` (với `X-Relay-Version: 2.0.1`, `X-Patch-Seq: 5`) -> `{"message": null}` khi hàng đợi trống.
   - `POST /functions/v1/upload` thiếu `X-Message-Id`/`X-Claim-Id` -> `400`.
   - `/version` và `/usage` trả đúng schema trong vài giây bằng code (không wake worker; `/usage` parse đúng TZ `Asia/Ho_Chi_Minh` và `UTC`/`GMT` trước, fallback an toàn nếu không chắc chắn).
   - Patch sai chữ ký hoặc `version_seq <= LAST_SEEN_PATCH_SEQ` (`<= 5`) bị từ chối; rollback khôi phục được snapshot `"<CURRENT_PATCH_SEQ>-<CURRENT_VERSION>"` (hoặc `"4-2.0.0"` khi OTA từ 2.0.0 fail), ghi `failed` và không tái dùng seq/nonce.
   - Held payload retry tạo đúng 1 result; 2 consumer chạm 1 inbox chỉ 1 rename thắng; `supervisor` 5 phút `enabled` có `next run`, `supervisor-check` đạt, hook stale/disabled sửa đúng quy trình, lượt khỏe không báo chat, và test đóng chat web 30–60 phút ghi rõ thời điểm claim.
3. Khi tất cả đạt -> cập nhật state: `RELAY_VERSION="2.0.1"`, `PATCH_SEQ=5`, `LAST_SEEN_PATCH_SEQ=5`, tạo snapshot mốc `"5-2.0.1"`, bật chính thức WS listener, hooks và schedule task `supervisor` 5 phút (kiểm tra có `next run`).
4. **Trả lời xác nhận cho owner** trong chat này gồm đủ 4 ý:
   - Dòng đầu ghi đúng: `ĐÃ CẬP NHẬT GIAO THỨC RELAY v2.0.1 (PATCH_SEQ 5)`
   - 1 dòng diễn giải ngắn bằng chính lời của bạn về WebSocket chuông thuần + HTTP fallback, `gw://`, và `supervisor` 5 phút + TZ `/usage`.
   - Bảng kết quả checklist PASS/FAIL kèm thời điểm và bằng chứng thực tế (`code_sha256`, kết quả `/version` & `/usage`, `next run` của supervisor, thời điểm claim test đóng chat web, `X-Worker-Chat-Id`/`X-Runner-Id`).
   - Báo state hiện tại và điểm đang dừng chờ owner xác nhận (không tự gửi file thử trên tin đầu tiên).
