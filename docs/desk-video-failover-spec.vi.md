# Đặc tả chẩn đoán và chuyển worker cho job video Desk

## Hiện tượng

Theo báo cáo từ Desk, project `735cd5c9-b191-49d3-97fa-8bdaad5ee4f8` render thành công 8/11 cảnh. Scene-3, scene-4 và scene-9 đều lỗi sau 12–28 giây qua 5–6 lần thử mỗi cảnh. Scene-1 lỗi bốn lần trước khi thành công. Gateway trả `generation_failed` với `retryable: false` và `assigned_agent: null`. Dữ liệu này mô tả triệu chứng, nguyên nhân từng lần lỗi cần đối chiếu với kết quả upstream.

## Gateway và hợp đồng API

- Đọc hai chương Muse Handbook và [quy tắc phân bổ production](production-dispatch-policy.vi.md) trước khi thiết kế. Giữ chi tiết nội bộ ở phía vận hành.
- Trả `assigned_agent` gồm ID và tên worker đã nhận lần chạy tương ứng. Giá trị null dành cho trường hợp chưa giao việc. Trả `error_code`, `error_message` và `retryable` từ tín hiệu thực tế, với thông báo đã lọc thông tin nhạy cảm. Phân biệt `content_policy_rejected`, `invalid_input`, `worker_quota_exceeded`, `worker_timeout` và `upstream_error`. Khi thiếu tín hiệu, báo rõ nguyên nhân chưa xác định, tránh suy diễn từ thời gian lỗi.
- Khi lỗi hạ tầng tạm thời, quota hoặc timeout, thử worker khác có capability video, đang live và đủ điều kiện. Cooldown có thời hạn cho worker lỗi liên tiếp. Giới hạn số lần chuyển, tránh chọn lại worker đã thử trong cùng job, giữ một kết quả hợp lệ khi có poll đồng thời hoặc phản hồi đến muộn. Lỗi policy và input kết thúc job ngay.
- `POST /projects/{id}/jobs` nhận `preferred_agent` và `exclude_agent_ids` tùy chọn. Kiểm tra ID, capability và trường hợp trùng giữa hai trường. Áp dụng loại trừ rõ ràng và điều kiện sức khỏe khi xác định tập ứng viên. Trong tập hợp lệ, quota miễn phí và email không thuộc Gmail luôn đứng đầu. Preference chỉ được xét sau hai tiêu chí này và trước token bổ sung. Cập nhật OpenAPI cùng hợp đồng triển khai.
- PUT storyboard và revise dùng cùng quy tắc kiểm tra reference. Phân biệt vượt `max_reference_assets` với ID không hợp lệ và cung cấp chi tiết đủ để sửa. Sau revise, status sync phải đọc đúng `video_prompt`, `start_prompt` và `end_prompt` mới nhất.

## CLI và skill trong muse-relay-agent

- `httpClient.ts` chuyển hai trường tùy chọn vào wire body của `createJob`. `desk retry` nhận `--agent <id>` và `--exclude-agent <id>` lặp được. JSON của retry và resume hiển thị `assigned_agent`, `error_code`, `error_message`, `retryable`.
- Trong `skills/muse-desk/SKILL.md`, quy định tự retry có backoff, tối đa 2–3 lần, cho lỗi được đánh dấu retryable hoặc đã xác định là lỗi tạm thời của hạ tầng/worker. Gộp ID worker vừa lỗi vào danh sách loại trừ. Lỗi policy/safety hoặc invalid_input dừng ngay và hướng dẫn sửa prompt/keyframe. Tính đến failover phía Gateway để tránh nhân số lượt thử.
- Với start/end/video prompt, bỏ nhãn nội bộ như Zone S1 và Zone S2. Ưu tiên mô tả dương tính các chi tiết có trong khung hình, hạn chế cụm phủ định như “no signs”, “no cordless drill”, “no text”.

## Nghiệm thu và bàn giao

1. Giả lập worker A gặp lỗi hạ tầng, Gateway chuyển sang worker B. Kiểm tra cooldown, cờ loại trừ và thứ tự quota/email kể cả khi có preference.
2. Giả lập lỗi policy và invalid_input. Kiểm tra mã lỗi, `retryable: false` và số lần gọi để chứng minh Gateway/CLI dừng ngay.
3. Chạy revise rồi `desk status --sync`, đối chiếu đủ ba prompt. Kiểm tra riêng hai dạng lỗi reference.
4. Kiểm tra JSON retry/resume và wire body với nhiều cờ loại trừ. Dùng fixture hoặc môi trường kiểm thử cô lập.
5. Bàn giao danh sách thay đổi, commit từng repo, lệnh test và kết quả thực tế, cách cập nhật bằng `bootstrap.sh` và xác minh bản `desk`. Ghi rõ trạng thái triển khai Gateway và bằng chứng kiểm tra nếu đã triển khai.
