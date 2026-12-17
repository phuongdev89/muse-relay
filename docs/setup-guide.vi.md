[English](setup-guide.md) | **Tiếng Việt**

# Hướng dẫn Cài đặt, Triển khai & Vận hành

Tài liệu này hướng dẫn từng bước cài đặt **Muse Relay** từ đầu, chạy Gateway SQLite cục bộ (`server/`) và React dashboard (`dashboard/`), onboard agent, và chạy suite kiểm thử chấp nhận cục bộ.

---

## 1. Yêu cầu hệ thống

| Thành phần | Ghi chú |
|---|---|
| **Node.js >= 20.11** và **npm** | Bắt buộc vì `server/src/index.ts` và `server/src/env.ts` sử dụng `import.meta.dirname` (có từ Node 20.11). Kiểm tra bằng `node -v`. |
| **Python 3** *(tuỳ chọn)* | Cần thiết nếu tạo cặp khóa Ed25519 cho kênh vá qua `scripts/sign-patch.py`. |
| **OpenSSL** *(tuỳ chọn)* | Tiện dụng để sinh `RELAY_SIGNING_SECRET` (`openssl rand -hex 32`). |

---

## 2. Cấu hình biến môi trường (`.env`)

Sao chép [`.env.example`](../.env.example) thành `.env` ở thư mục gốc:

```bash
cp .env.example .env
```

> Không bao giờ commit `.env` (đã được git-ignore) và không dán secret key hay `RELAY_TOKEN` vào chat, log hoặc ảnh chụp màn hình.

### Các biến môi trường chính

| Biến | Mặc định / Bắt buộc | Ý nghĩa |
|---|---|---|
| `PORT` | `3000` | Cổng HTTP cho `server/` (phục vụ `/api/*`, `/functions/v1/*`, `/v1/*` và `dashboard/dist/` ở production). |
| `PUBLIC_BASE_URL` | Tuỳ chọn | URL công khai của gateway (vd: `https://relay.example.com`), cấp qua `/api/config` và dùng cho `reference_signed_urls` / hướng dẫn onboarding. |
| `OWNER_DISPLAY_NAME` | `Owner` | Tên hiển thị của owner do `GET /api/config` trả về cho giao diện dashboard. |
| `OWNER_EMAIL` | Khuyến nghị | Email tài khoản owner mặc định được seed lần đầu vào `owner_users` khi bảng trống. |
| `OWNER_PASSWORD` | Khuyến nghị | Mật khẩu owner ban đầu (hoặc dùng `OWNER_PASSWORD_HASH` dạng `scrypt$<saltHex>$<keyHex>`). |
| `FILE_STORAGE` | `gateway` | Chế độ lưu trữ file gốc trên Gateway (lưu file `gw://` tại `data/files/`). |
| `FREEZE_SUBMIT` | `false` | Đặt `true` khi bảo trì/cutover để từ chối nhận tin nhắn mới. |
| `RELAY_DB_PATH` | `data/relay.db` | Đường dẫn file SQLite WAL. |
| `RELAY_SIGNING_SECRET` | Bắt buộc | Secret HMAC-SHA256 (`openssl rand -hex 32`) dùng ký `relay_messages`, signed URL `gw://` và token phiên. |
| `PATCH_PUBLIC_KEY` | Tuỳ chọn | Public key Ed25519 base64 32-byte để agent xác minh manifest bản vá. |
| `PATCH_PRIVATE_KEY` | Tuỳ chọn | Private key Ed25519 (hoặc lưu tại `PATCH_PRIVATE_KEY_PATH`, mặc định `data/owner_patch_private.pem`). |

Sinh cặp khóa Ed25519 cục bộ:

```bash
python scripts/sign-patch.py keygen
```

---

## 3. Chạy Dev & Build Production

Tất cả các script gốc nằm trong [`package.json`](../package.json):

```bash
# 1. Cài đặt dependencies cho cả server/ và dashboard/
npm run install:all

# 2. Kiểm tra TypeScript (server/ và dashboard/)
npm run typecheck

# 3. Chạy chế độ dev (Express :3000 + Vite HMR :5173 với proxy /api)
npm run dev
```

Cho môi trường **production** (chạy một cổng duy nhất phục vụ `/api/*`, `/functions/v1/*`, `/v1/*` và `dashboard/dist/`):

```bash
npm run build
npm start
```

Truy cập `http://localhost:5173` (dev) hoặc `http://localhost:3000` (production) và đăng nhập bằng tài khoản owner.

---

## 4. Sử dụng Dashboard

### 4.1 Onboard một Muse mới (`AddMuseWizard`)

1. Tại **Tổng quan** hoặc **Quản trị Agent**, bấm **Thêm Muse**.
2. Nhập **Tên Muse** và chọn **Khả năng routing** (`chat`, `image`, `video`).
3. Bấm **Tạo**. Wizard tạo `recipient` UUID + `RELAY_TOKEN` 64-hex, băm SHA-256 trên trình duyệt và lưu hash vào `relay_muses` qua `POST /api/muses`.
4. Bước 2 hiển thị **hai khung tách biệt**:
   - **Khung Hướng dẫn chuẩn**: Sao chép hoặc tải file `.md` gửi cho agent. Dòng đầu tiên của hướng dẫn yêu cầu agent mở form bảo mật trước để owner nhập `RELAY_TOKEN` vào **Secure Vault**, rồi mới tiếp tục dựng WebSocket (`/functions/v1/ws`), HTTP fallback (`claim_message`, `submit_result`), upload/download file `gw://` trên Gateway và cron watchdog.
   - **Khung RELAY_TOKEN**: Sao chép token và dán vào form bảo mật để lưu vào **Secure Vault** của agent. Token chỉ hiện **đúng một lần** và không bao giờ nằm trong hướng dẫn.
5. **Khóa `setup_done` ban đầu**: Trước khi agent kết nối WS hoặc gọi `claim_message` xác thực lần đầu (`setup_done = true`), thanh soạn tin trong phòng 1:1 sẽ bị khóa kèm banner chờ kết nối. Ngay khi kết nối, `setup_done = true` và `last_claim_at` tự mở khóa phòng.

### 4.2 Rotate token, Đổi tên, Xóa lịch sử & Xóa Muse

- Trong **Quản trị Agent** hoặc menu **Quản lý ▾** ở phòng Muse:
  - **Đổi tên**: Cập nhật `relay_muses.name` và đồng bộ `agent_name` trong `relay_project_agents`.
  - **Rotate token**: Sinh token mới, cập nhật `token_hash` và `token_rotated_at`. Token cũ mất hiệu lực ngay (`401`); UI hiển thị trạng thái **Đang kết nối lại** cho tới khi agent poll bằng token mới.
  - **Xóa lịch sử** *(trong phòng Muse 1:1)*: Xóa các `relay_messages` / `relay_results` trực tiếp của Muse đó.
  - **Xóa Muse**: Xóa hàng trong `relay_muses` (thu hồi quyền claim/submit ngay lập tức) và gỡ khỏi các project/nhóm.

### 4.3 Cấu hình Agent tương thích OpenAI

1. Vào **Quản trị Agent** → **Thêm Agent OpenAI**.
2. Điền **Tên**, **Base URL** (ví dụ `https://api.openai.com/v1`), **Model**, **API Key**, và **System Prompt** (tuỳ chọn).
3. Bấm **Kiểm tra kết nối** để gọi thử `/chat/completions` qua `POST /api/openai/test`.

### 4.4 Projects & Conversations

Bấm **+ Project mới** ở thanh **Sidebar** bên trái (`ProjectWizard`), gán các agent Muse hoặc OpenAI vào project, sau đó tạo **Hội thoại** (`NewConversationModal`) theo một trong 4 chế độ:

| Chế độ | Hoạt động |
|---|---|
| `muse_single` | Luồng 1:1 với một Muse (`chat`, `image`, `video` + tối đa 4 file đính kèm trên Gateway ≤ 50 MB). |
| `muse_group` | Nhóm chat do owner khởi xướng qua `relay_groups`. `submit_result` tự fan-out sang các Muse thành viên khác tối đa `GROUP_TURN_LIMIT = 12` lượt. |
| `openai` | Gọi proxy `POST /api/openai/chat` phía server tới các agent OpenAI, lưu lịch sử tại SQLite cục bộ (`relay_openai_messages`). |
| `mixed` | Phát đồng thời mỗi tin nhắn của owner tới cả Muse Relay lẫn OpenAI agents trong cùng một dòng thời gian hợp nhất. |

---

## 5. Chạy Kiểm thử Cục bộ & Xử lý Sự cố

### 5.1 Chạy suite nghiệm thu cục bộ

[`scripts/local-acceptance-tests.ts`](../scripts/local-acceptance-tests.ts) kiểm thử toàn diện server cục bộ, SQLite WAL, luồng WebSocket/HTTP relay, upload/download `gw://` trên Gateway và bản vá Ed25519:

```bash
npm test
```

### 5.2 Xử lý sự cố thường gặp

| Triệu chứng | Nguyên nhân & Cách khắc phục |
|---|---|
| **API trả `401` / `403 forbidden`** | Kiểm tra tài khoản đăng nhập có khớp `OWNER_EMAIL` / `OWNER_PASSWORD` hay không. Với lệnh phía agent (`claim_message` / `submit_result` / `/functions/v1/ws`), kiểm tra `x-relay-token` có khớp hash SHA-256 trong `relay_muses`. |
| **Phòng chat Muse 1:1 bị khóa ("Chờ Muse kết nối")** | `relay_muses.setup_done` vẫn là `false`. Kiểm tra agent đã có đúng `RELAY_BASE_URL` và `RELAY_TOKEN` trong vault chưa và đã kết nối WS hoặc gọi `POST /functions/v1/claim_message` ít nhất một lần chưa. |
| **Kiểm tra khớp hash SHA-256 của `RELAY_TOKEN` cục bộ** | Chạy lệnh local (token không gửi ra ngoài):<br>`python -c "import hashlib; print(hashlib.sha256(input().encode()).hexdigest())"`<br>rồi đối chiếu với `token_hash` trong bảng `relay_muses`. |
| **Lỗi Node `import.meta.dirname` là `undefined`** | Nâng cấp Node.js lên phiên bản **>= 20.11** (`node -v`). |
