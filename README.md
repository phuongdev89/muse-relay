# Muse Relay v3

Muse Relay cho phép chọn Muse4AI (M4A) hoặc Muse2API (M2A) khi đăng nhập Dashboard. Muse4AI cung cấp danh sách tài khoản, kênh trực tiếp và API tương thích OpenAI. Muse2API cung cấp màn chat văn bản dành cho chủ workspace.

## Chạy Relay

Cần Node.js 22, npm và dịch vụ API tương ứng với chế độ sử dụng.

```bash
cp .env.example .env
```

Đặt `OWNER_EMAIL` và `OWNER_PASSWORD` để khởi tạo quản trị viên khi DB còn trống. Tạo và lưu `RELAY_SIGNING_SECRET` riêng cho môi trường này. Relay dùng giá trị đó để bảo vệ phiên. Khi chạy sau reverse proxy, đặt `PUBLIC_BASE_URL` thành origin công khai của Relay.

```bash
npm run install:all
npm run build
npm start
```

Mở Dashboard trên cổng `PORT` trong `.env`, mặc định là `3000`. Khi phát triển, dùng `npm run dev` để chạy server và Vite.

## Chọn API khi đăng nhập

Điền các biến tương ứng trong `.env` trên máy chủ Relay, rồi khởi động lại Relay để nạp cấu hình.

| Chế độ | Địa chỉ API | Khóa API |
|---|---|---|
| Muse4AI | `MUSE4AI_BASE_URL`, ví dụ `http://127.0.0.1:47821` khi cả hai tiến trình chạy trên cùng máy | `MUSE4AI_API_KEY` có quyền Staff để quản lý tài khoản |
| Muse2API | `MUSE2API_BASE_URL`, ví dụ `http://127.0.0.1:18610/v1`, địa chỉ gốc hoặc URL đầy đủ của chat completions | `MUSE2API_API_KEY` |

Có thể đặt `MUSE2API_ACCOUNT_ID` để ghim tài khoản chat Muse2API. Cấu hình môi trường thuộc workspace được chỉ định bởi `RELAY_OWNER_ID`, hoặc workspace chủ duy nhất trong DB. Relay đọc cấu hình Muse4AI cũ theo workspace trong thời gian chuyển tiếp khi cả hai biến M4A còn trống. Khi chuyển sang `.env`, dùng cùng địa chỉ và key để tiếp tục các kênh Muse4AI hiện có.

Để Relay tự đọc lại hạn mức, đặt `MUSE4AI_DESKTOP_URL` thành origin HTTPS của cùng máy Muse4AI Desktop và `MUSE4AI_DESKTOP_MIRROR_KEY` thành khóa **Đồng bộ máy khách** của máy đó. Node.js cần tin cậy chứng chỉ HTTPS của Desktop. Relay đợi một giờ từ hoạt động gần nhất do Desktop báo hoặc lần đọc hạn mức gần nhất, rồi lần lượt kiểm tra từng tài khoản đang rảnh, cách nhau ít nhất một phút.

Chọn **Muse4AI** để vào Dashboard với Agents và Kênh trực tiếp. Chọn **Muse2API** bằng tài khoản chủ workspace để mở chat văn bản. Muse2API nối lượt khi gateway trả URL hội thoại trong trường `thread` của luồng SSE. Đăng xuất rồi đăng nhập lại để đổi chế độ.

OpenAI Agent, agent tạo ảnh, KOC và quản lý người dùng có luồng riêng trong Dashboard. Tool Studio hỗ trợ mở và chỉnh sửa dự án, đồng thời có thể chọn tài khoản M4A cho project. Canvas phát job ảnh, video và mô tả mục tiêu qua Muse4AI theo [chính sách phân bổ](docs/production-dispatch-policy.vi.md). Với API Muse4AI hiện tại, tỉ lệ khung hình và thời lượng video được gửi như hướng dẫn trong prompt.

## API Keys

Tạo key trong màn **API Keys** của Relay và dùng nó trong header `Authorization: Bearer …` khi gọi Relay. Khóa API của nhà cung cấp được đọc từ môi trường máy chủ Relay.

| Endpoint | Công dụng |
|---|---|
| `GET /v1/models` | Lấy danh sách model tương ứng với tài khoản M4A |
| `POST /v1/chat/completions` | Chat văn bản theo định dạng tương thích OpenAI, có hỗ trợ truyền phản hồi dạng luồng |
| `GET /v1/openapi.json` | Đọc hợp đồng API của Relay |

## Muse Desk

Chủ workspace cấp Desk credential và quyền theo project trong Dashboard. Muse Desk CLI gửi credential bằng `Authorization: Bearer …` đến `/api/desk/v1`. Relay dùng kết nối Muse4AI của workspace và roster của project để phát job. Project cũ còn roster Helper chưa ánh xạ cần chọn lại tài khoản Muse4AI. CLI đọc `/api/desk/v1/capabilities` để biết kiểu job và khả năng tham chiếu đang có. Muse4AI nhận ảnh tham chiếu và hướng dẫn thời lượng trong prompt.

Kiểm thử hợp đồng với Muse4AI giả lập và SQLite tạm sau khi build server. Bộ kiểm thử cần `ffmpeg` và `ffprobe` trên `PATH`.

```bash
npm --prefix server run build
node server/node_modules/tsx/dist/cli.mjs scripts/desk-m4a-tests.mts
```

## Dữ liệu và vận hành

Relay dùng SQLite để lưu người dùng, cấu hình kết nối, dự án, lịch sử và ánh xạ hội thoại. DB mặc định ở `data/relay.db`. Dùng `RELAY_DB_PATH` khi cần vị trí riêng. Muse4AI giữ tệp và tham chiếu của kênh trực tiếp. Relay kiểm tra quyền trước khi chuyển tệp kết quả cho người dùng. Các luồng khác, như tài nguyên dự án và agent tạo ảnh, có thể dùng kho tệp Relay.

Kiểm tra dịch vụ tại `GET /api/health`. Trước khi nâng cấp bản chạy có dữ liệu, sao lưu SQLite và xác minh bản sao. Relay áp dụng migration khi khởi động. Xem [changelog](CHANGELOG.md) và [quy tắc dự án](AGENTS.md) khi làm thay đổi hoặc triển khai.
