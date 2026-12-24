# Tài liệu REST API tương thích OpenAI (Muse Relay + Muse4AI)

Tài liệu này mô tả giao diện REST tương thích OpenAI của **Muse Relay** khi kết nối với **Muse4AI (M4A)**. Xem hợp đồng máy tại `GET /v1/openapi.json` (không cần API key).

## 1. Base URL và xác thực

- **Base URL:** `http://<relay-host>:3000/v1` (hỗ trợ alias `/api/v1`). Khi chạy sau reverse proxy, cấu hình `PUBLIC_BASE_URL` trong `.env` để URL tải ảnh ký HMAC dùng đúng origin công khai.
- **Xác thực:** Tạo key trong màn **API Keys** của Dashboard (`sk-relay-…`) và gửi qua header:

```http
Authorization: Bearer sk-relay-example-00000000000000000000000000000000
```

- **Cách ly theo API key:** Mỗi Relay API key chỉ nhìn thấy và thao tác được các `conversation_id`, `video_id`, và `asset_id` do chính key đó tạo ra. Key khác trong cùng workspace nhận `404` khi truy cập tài nguyên của key khác.
- **Phân biệt Relay API và Muse4AI API:** Client chỉ gọi vào Relay (`/v1/*` với `sk-relay-…`). Relay tự xác thực với Muse4AI bằng `MUSE4AI_API_KEY` ở phía server, áp dụng chính sách phân bổ production của Relay cho media, và không bao giờ lộ `MUSE4AI_API_KEY`, URL upstream hay ID nội bộ của Muse4AI.

## 2. Khám phá model (`GET /v1/models`)

```bash
curl -sS http://127.0.0.1:3000/v1/models \
  -H "Authorization: Bearer sk-relay-example-0000"
```

Trả về danh sách tài khoản Muse4AI khả dụng dưới dạng OpenAI model (`id`, `object: "model"`, `owned_by: "muse4ai"`, `display_name`).

## 3. Chat nhiều lượt (`POST /v1/chat/completions`)

### Trường hỗ trợ và giới hạn
- `model` *(bắt buộc)*: `id` lấy từ `GET /v1/models`.
- `messages` *(bắt buộc)*: mảng tin nhắn text-only (`system`, `developer`, `user`, `assistant`), kết thúc bằng một tin `user` không rỗng. Tổng độ dài prompt tối đa `32,000` ký tự.
- `stream` *(tùy chọn, mặc định `false`)*: `true` để nhận luồng SSE (`chat.completion.chunk` kết thúc bằng `data: [DONE]`).
- `conversation_id` *(mở rộng của Relay, tùy chọn)*: handle mờ (`conv_…`) do Relay trả về ở lượt trước. Khi truyền `conversation_id`:
  - Relay chỉ gửi **tin nhắn `user` cuối cùng** sang đúng hội thoại và tài khoản Muse4AI ban đầu.
  - Bắt buộc gửi đúng `model` ban đầu (`400 conversation_model_mismatch` nếu lệch).
  - Mỗi hội thoại chỉ chạy một lượt tại một thời điểm (`409 conversation_busy` nếu đang có lượt chạy).
  - Handle bền vững qua khởi động lại server.
- **Không hỗ trợ (trả `400 unsupported_parameter`):** `tools`, `functions`, `response_format`, `n != 1`.

### Ví dụ chat hai lượt (JSON)

```bash
# Lượt 1: tạo hội thoại mới
curl -sS -X POST http://127.0.0.1:3000/v1/chat/completions \
  -H "Authorization: Bearer sk-relay-example-0000" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: chat-turn-1" \
  -d '{
    "model": "acc-example-1",
    "messages": [{"role": "user", "content": "Ghi nhớ mã dự án là ALPHA-9."}]
  }'
# Response có trường: "conversation_id": "conv_..."

# Lượt 2: nối tiếp trên cùng hội thoại và model
curl -sS -X POST http://127.0.0.1:3000/v1/chat/completions \
  -H "Authorization: Bearer sk-relay-example-0000" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: chat-turn-2" \
  -d '{
    "model": "acc-example-1",
    "conversation_id": "conv_...",
    "messages": [{"role": "user", "content": "Mã dự án vừa rồi là gì?"}]
  }'
```

### Ví dụ chat SSE (`stream: true`)

```bash
curl -N -X POST http://127.0.0.1:3000/v1/chat/completions \
  -H "Authorization: Bearer sk-relay-example-0000" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "acc-example-1",
    "stream": true,
    "messages": [{"role": "user", "content": "Xin chào"}]
  }'
# Mỗi chunk SSE mang theo "conversation_id": "conv_..." để client lưu lại cho lượt sau.
```

## 4. Sinh ảnh (`POST /v1/images/generations`)

Relay áp dụng [chính sách phân bổ production](production-dispatch-policy.vi.md) (ưu tiên quota miễn phí còn nhiều hơn -> email ngoài `gmail.com` -> rải candidate khi `n > 1` -> retry failover sang tài khoản hợp lệ khác khi lỗi).

### Trường hỗ trợ và giới hạn
- `prompt` *(bắt buộc)*: tối đa `4,000` ký tự.
- `model` *(tùy chọn, mặc định `"auto"`)*: `"auto"` hoặc `id` từ `GET /v1/models` (chỉ là gợi ý ưu tiên, không vượt qua điều kiện hợp lệ hay thứ tự chính sách phân bổ).
- `n` *(tùy chọn, mặc định `1`)*: số nguyên từ `1` đến `4`.
- `size` *(tùy chọn, mặc định `"1024x1024"`)*: `"1024x1024"`, `"1024x1792"`, `"1792x1024"`, `"1024x1536"`.
- `response_format` *(tùy chọn, mặc định `"url"`)*: `"url"` hoặc `"b64_json"`.
  - Khi dùng `"url"`, Relay trả link `/v1/assets/{id}/content?exp=…&sig=…` ký HMAC-SHA256, có hiệu lực **60 phút** và tải trực tiếp không cần Bearer key.
  - Endpoint `GET /v1/assets/{id}/content` cũng hỗ trợ tải bằng Bearer key của chính key tạo ảnh.
- **Không hỗ trợ (trả `400 unsupported_parameter` / `501`):** `quality`, `style`, `user`, `background`, `moderation`, `/v1/images/edits`.

### Ví dụ sinh ảnh

```bash
curl -sS -X POST http://127.0.0.1:3000/v1/images/generations \
  -H "Authorization: Bearer sk-relay-example-0000" \
  -H "Content-Type: application/json" \
  -d '{
    "prompt": "A minimalist ceramic vase on oak wood",
    "n": 2,
    "size": "1024x1024",
    "response_format": "url"
  }'
```

## 5. Tạo, theo dõi và tải video (`/v1/videos`)

Video được tạo bất đồng bộ qua Muse4AI theo chính sách phân bổ production. Thời lượng và tỉ lệ khung hình được gửi kèm trong prompt cho Muse4AI.

### Trường hỗ trợ và giới hạn
- `POST /v1/videos`:
  - `prompt` *(bắt buộc)*: tối đa `4,000` ký tự.
  - `model` *(tùy chọn, mặc định `"auto"`)*: `"auto"` hoặc `id` từ `GET /v1/models`.
  - `seconds` *(tùy chọn, mặc định `8`)*: số nguyên hoặc chuỗi số từ `5` đến `30`.
  - `size` *(tùy chọn, mặc định `"720x1280"`)*: `"720x1280"`, `"1280x720"`, `"1024x1792"`, `"1792x1024"`.
  - **Không hỗ trợ (trả `400 unsupported_parameter`):** `input_reference`, `remix_video_id`, `n`, hoặc extend/remix.
- **Vòng đời trạng thái (`GET /v1/videos/{id}`):**
  - `queued` (`progress: 0`) -> `in_progress` (`progress: 50`) -> `completed` (`progress: 100`) hoặc `failed` (`error: { code, message }`).
  - Khi job upstream thất bại ở bước terminal (`failed`/`cancelled`), Relay tự failover sang tài khoản hợp lệ khác (tối đa 2 lần). Lỗi poll tạm thời không tạo job trùng.
- **Tải video (`GET /v1/videos/{id}/content`):**
  - Yêu cầu Bearer key của chính key đã tạo video.
  - Trả `409 video_not_ready` nếu video chưa ở trạng thái `completed`.
  - Trả MP4 (`200 OK` hoặc `206 Partial Content` khi có header `Range`).

### Ví dụ tạo, poll và tải video

```bash
# 1. Tạo job (202 Accepted)
curl -sS -X POST http://127.0.0.1:3000/v1/videos \
  -H "Authorization: Bearer sk-relay-example-0000" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"Ocean waves at golden hour","seconds":8,"size":"720x1280"}'

# 2. Poll trạng thái đến khi status = completed
curl -sS http://127.0.0.1:3000/v1/videos/vid_example \
  -H "Authorization: Bearer sk-relay-example-0000"

# 3. Tải tệp MP4
curl -L http://127.0.0.1:3000/v1/videos/vid_example/content \
  -H "Authorization: Bearer sk-relay-example-0000" \
  -o output.mp4
```

## 6. Idempotency và mã lỗi chuẩn

- **Idempotency (`Idempotency-Key`):** Chấp nhận 1–100 ký tự ASCII in được. Relay lưu fingerprint theo từng `(key_id, endpoint, idempotency_key)` và phân biệt `conversation_id` trong fingerprint. Dùng lại cùng key cho payload khác trả `409 idempotency_conflict`.
- **Định dạng lỗi:** Mọi lỗi `/v1/*` đều trả JSON dạng OpenAI:

```json
{
  "error": {
    "message": "Human-readable explanation",
    "type": "invalid_request_error | api_error | rate_limit_error",
    "code": "conversation_busy"
  }
}
```

| HTTP | Mã lỗi phổ biến | Ý nghĩa |
|---|---|---|
| `400` | `invalid_model`, `invalid_messages`, `invalid_size`, `invalid_seconds`, `conversation_model_mismatch`, `unsupported_parameter` | Tham số không hợp lệ hoặc không hỗ trợ |
| `401` | `invalid_api_key` | Thiếu hoặc sai Relay API key |
| `403` | `invalid_signature` | Link tải ảnh ký HMAC hết hạn hoặc sai chữ ký |
| `404` | `model_not_found`, `conversation_not_found`, `video_not_found`, `asset_not_found` | Không tồn tại hoặc thuộc API key khác |
| `409` | `conversation_busy`, `idempotency_conflict`, `video_not_ready`, `account_unavailable` | Xung đột trạng thái hoặc tải video trước khi hoàn tất |
| `429` | `upstream_rate_limit`, `no_production_slot` | Vượt giới hạn tốc độ hoặc tài khoản đang bận |
| `502` / `503` / `504` | `upstream_error`, `m4a_invalid_output_mime`, `m4a_not_configured`, `result_timeout` | Lỗi hoặc timeout từ Muse4AI |
