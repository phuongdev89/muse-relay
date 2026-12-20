# Muse Relay v3

Muse Relay kết nối Dashboard với Muse4AI (M4A). Sau khi thiết lập kết nối, bạn có thể xem tài khoản M4A, mở kênh chat trực tiếp theo tài khoản và dùng API tương thích OpenAI cho chat văn bản.

## Chạy Relay

Cần Node.js 22, npm và một phiên bản Muse4AI đã bật REST API.

```bash
cp .env.example .env
```

Đặt `OWNER_EMAIL` và `OWNER_PASSWORD` để khởi tạo quản trị viên khi DB còn trống. Tạo và lưu `RELAY_SIGNING_SECRET` riêng cho môi trường này. Relay dùng giá trị đó để bảo vệ phiên và dẫn xuất khóa mã hóa API key M4A đã lưu. Khi chạy sau reverse proxy, đặt `PUBLIC_BASE_URL` thành origin công khai của Relay.

```bash
npm run install:all
npm run build
npm start
```

Mở Dashboard trên cổng `PORT` trong `.env`, mặc định là `3000`. Khi phát triển, dùng `npm run dev` để chạy server và Vite.

## Kết nối và sử dụng Muse4AI

1. Đăng nhập bằng tài khoản quản trị viên và mở **Cài đặt → Muse4AI**.
2. Nhập origin API mà tiến trình Relay truy cập được, ví dụ `http://127.0.0.1:47821` khi hai tiến trình chạy trên cùng một máy. Nhập API key M4A có quyền **Staff** để Relay đọc danh sách tài khoản và ID của chúng.
3. Chọn **Kiểm tra kết nối**, rồi **Lưu kết nối**.
4. Mở **Agents** hoặc chọn một tài khoản trong **Kênh trực tiếp**. Kênh dùng lại ID hội thoại đã lưu cho các lượt tiếp theo và gửi dưới dạng chat.

Nếu danh sách trống, kiểm tra M4A có tài khoản và key đọc được danh sách tài khoản. Nếu đổi API key hoặc endpoint, các kênh đã tạo vẫn gắn với kết nối ban đầu. Khôi phục kết nối ban đầu để tiếp tục chúng.

OpenAI Agent, agent tạo ảnh, KOC và quản lý người dùng có luồng riêng trong Dashboard. Tool Studio hỗ trợ mở và chỉnh sửa dự án, đồng thời có thể chọn tài khoản M4A cho project. Phát job production qua M4A vẫn bị giới hạn bởi [chính sách phân bổ](docs/production-dispatch-policy.vi.md).

## API Keys

Tạo key trong màn **API Keys** của Relay và dùng nó trong header `Authorization: Bearer …` khi gọi Relay. API key M4A được lưu và sử dụng phía server.

| Endpoint | Công dụng |
|---|---|
| `GET /v1/models` | Lấy danh sách model tương ứng với tài khoản M4A |
| `POST /v1/chat/completions` | Chat văn bản theo định dạng tương thích OpenAI, có hỗ trợ truyền phản hồi dạng luồng |
| `GET /v1/openapi.json` | Đọc hợp đồng API của Relay |

## Dữ liệu và vận hành

Relay dùng SQLite để lưu người dùng, cấu hình kết nối, dự án, lịch sử và ánh xạ hội thoại. DB mặc định ở `data/relay.db`. Dùng `RELAY_DB_PATH` khi cần vị trí riêng. Muse4AI giữ tệp và tham chiếu của kênh trực tiếp. Relay kiểm tra quyền trước khi chuyển tệp kết quả cho người dùng. Các luồng khác, như tài nguyên dự án và agent tạo ảnh, có thể dùng kho tệp Relay.

Kiểm tra dịch vụ tại `GET /api/health`. Trước khi nâng cấp bản chạy có dữ liệu, sao lưu SQLite và xác minh bản sao. Relay áp dụng migration khi khởi động. Xem [changelog](CHANGELOG.md) và [quy tắc dự án](AGENTS.md) khi làm thay đổi hoặc triển khai.
