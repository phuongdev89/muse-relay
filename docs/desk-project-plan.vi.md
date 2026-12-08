# Kế hoạch triển khai Desk

Desk là repo riêng dành cho Codex và Antigravity. Người dùng giao brief trong phiên desktop. Desk lập kế hoạch, điều phối cảnh và dựng phim cục bộ. Muse Relay thực thi job và cung cấp màn hình web để người dùng theo dõi cùng project.

## Phạm vi bản đầu

- Một CLI dùng chung và một skill hướng dẫn Desk đi từ brief đến bản xuất. CLI là giao diện tự động hóa đầu tiên.
- Một project Studio có CinemaFlow, nhóm chat tùy nhu cầu, quản lý tài nguyên và khôi phục phiên sau khi đóng Desk.
- Bài nghiệm thu là video hoạt hình 40 giây. Có thể chia 5 cảnh × 8 giây nếu năng lực tạo video hỗ trợ. Kiểm tra năng lực trước khi chốt thời lượng từng cảnh.

## Cấu trúc repo và workspace

Repo đặt client HTTP, CLI và quy trình sản xuất dưới `src/`, skill dưới `skills/`, fixture kiểm thử dưới `tests/`. Hợp đồng OpenAPI và fixture tích hợp được lấy theo phiên bản Gateway đã chốt. Cấu hình Desk gồm địa chỉ Relay, nguồn credential và thư mục workspace mặc định.

Mỗi workspace có `project.json` lưu phiên bản schema, brief, Relay project ID, storyboard revision, group ID tùy chọn, ID cảnh, khóa idempotency, ID job và ID tài nguyên. Ghi manifest nguyên tử và giữ đường dẫn tương đối. Relay là nguồn trạng thái job và tài nguyên đã đăng ký. Manifest giữ ý định, ánh xạ ID và tình trạng tệp cục bộ. Credential nằm trong cấu hình bảo mật của Desk.

| Thư mục | Nội dung |
| --- | --- |
| `refs/` | Brief và ảnh tham chiếu |
| `storyboard/` | Kịch bản, phân cảnh, mô tả nhân vật và hình mẫu |
| `assets/` | Clip và ảnh theo ID cảnh, giữ các phiên bản cần thiết |
| `audio/` | Thoại, nhạc, hiệu ứng và phụ đề |
| `edit/` | Timeline, tệp trung gian và cấu hình render |
| `exports/` | Bản duyệt, `final.mp4` và báo cáo kiểm tra |

## Các bước triển khai

1. **Client và CLI.** Cung cấp các lệnh `init`, `plan`, `status`, `resume`, `retry`, `group` và `export` với đầu ra JSON dùng được trong cả hai desktop agent. Viết adapter giả lập theo hợp đồng Gateway để phát triển trước khi server sẵn sàng.
2. **Lập project.** Tạo workspace và ghi ý định tạo project trước khi gọi Relay. Lấy năng lực tạo ảnh và video, chia cảnh, gắn ảnh tham chiếu, ghi storyboard theo revision. Tạo group theo nhu cầu và dùng mention cụ thể khi giao việc. Dữ liệu từ group chỉ cung cấp ngữ cảnh cho Desk.
3. **Điều phối và phục hồi.** Lưu khóa idempotency trước mỗi lệnh tạo. Sau lỗi mạng, gửi lại cùng khóa. Khi mở lại, đọc snapshot Relay và khớp ID trước khi tiếp tục. Retry có chủ đích dùng khóa mới sau khi xác nhận lần cũ đã kết thúc. Tải kết quả vào tệp tạm, kiểm tra tệp rồi mới đăng ký là đã tải trong manifest.
4. **Dựng và bàn giao.** Ráp theo timeline bằng FFmpeg, trộn tiếng và phụ đề theo brief. Dùng `ffprobe` để xác nhận có video stream và thời lượng 40 giây trong sai số một khung hình. Xem lại thứ tự cảnh, độ liền mạch của nhân vật và âm thanh. Upload và gắn bản xuất vào project, trả vị trí tệp và liên kết project web.

## Hợp đồng cần từ Gateway

Desk dùng API đề xuất `/api/desk/v1` để phát hiện năng lực, tạo và đọc project, ghi storyboard, tạo và theo dõi job theo ID, đăng ký tài nguyên và vận hành group. Gửi job nhận `202` cùng `job_id`. Desk dùng polling theo ID ở bản đầu. Chốt OpenAPI giữa hai repo trước khi nối môi trường thật. Khi dùng chế độ `desk`, riêng Desk điều phối lịch sản xuất của project đó.

## Nghiệm thu và bàn giao

- Từ repo Desk cài riêng, chạy cùng CLI qua Codex và Antigravity với một Relay thử nghiệm. Chứng minh tạo project mới, đồng bộ storyboard, hoàn thành từng cảnh, gom tài nguyên đúng thư mục và xuất video 40 giây.
- Ngắt Desk sau khi Gateway nhận job nhưng trước khi Desk lưu phản hồi. Mở lại và xác minh cùng `job_id`. Kiểm tra một cảnh lỗi rồi chạy lại riêng cảnh đó.
- Chạy thử một project có group. Xác minh nhóm liên kết đúng project, lịch sử hiển thị trên web và một tin nhắn không mention chỉ được ghi vào lịch sử.
- Bàn giao CLI, skill, hướng dẫn cấu hình, fixture, workspace mẫu sau nghiệm thu và bằng chứng Relay hiển thị cùng project, job và bản xuất.
