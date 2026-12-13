# Quy tắc phân bổ lệnh sản xuất

Nguồn: chủ dự án xác nhận trực tiếp ngày 11/12/2026 trong phiên Telegram muse-relay. Đây là yêu cầu chuẩn để đối chiếu khi thiết kế, sửa và kiểm thử cơ chế phân bổ; không phải mô tả rằng code hiện tại đã tuân thủ.

## Phạm vi bắt buộc

Áp dụng cho tất cả mọi lệnh sản xuất, bất kể nguồn gọi, vòng sản xuất hay cơ chế điều phối: Cinema Manager, thao tác thủ công trên canvas, Desk/API, round-robin, retry và các vòng sản xuất tiếp theo. Không được dùng round-robin hoặc cơ chế riêng của một luồng để bỏ qua thứ tự dưới đây.

## Thứ tự ưu tiên

So sánh lần lượt theo thứ tự; chỉ xét tiêu chí sau khi các tiêu chí trước bằng nhau. Không gộp thành điểm có trọng số khiến tiêu chí sau lấn át tiêu chí trước.

1. **Quota miễn phí còn nhiều hơn.**
2. **Email không thuộc `gmail.com` được ưu tiên hơn email thuộc `gmail.com`.**
3. **Token bổ sung còn nhiều hơn.**
4. **Tốc độ hoàn thành tác vụ gần nhất nhanh hơn.**
5. **Điểm QA của tác vụ gần nhất cao hơn.**
6. **Nếu vẫn bằng nhau thì chọn ngẫu nhiên.**

**Tiêu chí 1 và 2 luôn đứng đầu.** Các cơ chế điều phối bổ sung, nếu cần, chỉ được chèn **sau tiêu chí 2 và trước tiêu chí 3**. Ví dụ: ưu tiên chưa dùng trong vòng, ít lần bị từ chối hơn, hoặc cơ chế xoay vòng. Những cơ chế này không được đặt trước hay làm đảo thứ tự tiêu chí 1 và 2.

Các điều kiện hợp lệ để nhận việc phải được phân biệt với thứ tự ưu tiên; không được biến một ưu tiên điều phối như “chưa dùng trong vòng” thành điều kiện loại trừ nhằm vượt qua tiêu chí 1 và 2.

## Ngoại lệ được chủ dự án xác nhận cho job nhiều candidate (13/12/2026)

Để đảm bảo đa dạng kết quả và tránh dồn nhiều candidate của cùng một job lên một worker, chủ dự án xác nhận ngoại lệ áp dụng thống nhất cho **mọi job sinh nhiều candidate (`expected_count > 1`)** ở Desk/API và luồng thủ công dùng chung bộ lập lịch (gồm reserve ban đầu, hàng đợi chờ slot, retry và failover):

1. **Giữ nguyên hành vi cho job một candidate (`1 candidate`)**: Các lệnh 1 candidate (gồm Cinema Manager mỗi node 1 candidate, thao tác thủ công 1 candidate và Desk/API `count = 1` kể cả khi failover/retry) vẫn áp dụng đúng thứ tự ưu tiên 1–6 ở trên mà không ưu tiên rải trước tiêu chí 1–2.
2. **Phân nhóm theo job đối với job nhiều candidate (`> 1 candidate`)**: Tại mỗi lần cấp phát một slot cho job, chỉ xét các worker **đủ điều kiện hợp lệ và còn slot hệ thống** (live, hỗ trợ loại tác vụ, còn hạn mức, không thuộc danh sách loại trừ hoặc đã thử thất bại ở slot đó, không trong cooldown và `activeLoad < MAX_ACTIVE_TASKS_PER_AGENT`), rồi chia thành hai nhóm theo thứ tự bắt buộc:
   - **Nhóm 1 (ưu tiên trước):** các worker hợp lệ còn slot **chưa nhận candidate nào trong cùng job** (tính trên các slot khác đang giữ/đã xong của job).
   - **Nhóm 2 (chỉ xét khi Nhóm 1 rỗng):** các worker hợp lệ còn slot **đã nhận candidate trong cùng job** (ví dụ khi số worker khả dụng ít hơn số candidate hoặc mọi worker chưa nhận đều đã đầy cap/cooldown/bị loại trừ).
3. **Thứ tự xếp hạng trong từng nhóm:** Trong phạm vi nhóm được chọn (Nhóm 1 hoặc Nhóm 2), vẫn xếp hạng nghiêm ngặt theo: 1. Quota miễn phí còn nhiều hơn -> 2. Email ngoài `gmail.com` -> các cơ chế phụ hợp lệ (`activeLoad` thấp hơn, `preferred`, `rejections`, `rrOffset`) -> 3. Token bổ sung -> 4. Tốc độ gần nhất -> 5. Điểm QA gần nhất -> 6. Ngẫu nhiên.
4. **Bảo toàn cap hệ thống và chống đếm trùng khi cấp phát lại slot:** Tuyệt đối không vượt `MAX_ACTIVE_TASKS_PER_AGENT`, cooldown hoặc điều kiện hợp lệ để ép rải. Khi giải phóng slot để retry/failover (`releaseDeskJobSlotForRetryTx`), phải hủy `relay_message` cũ và xóa `recipient` của chính slot đó trước khi chọn lại; khi tính `usedInJob` bỏ qua `slotIndex` đang cấp phát lại và khử trùng qua `Set` để không đếm trùng tải hoặc đếm trùng worker cũ đã hỏng slot.

## Yêu cầu kiểm chứng

- Kiểm tra tất cả đường phát lệnh sản xuất, không chỉ hàm chọn agent của Manager.
- Với job 1 candidate: agent có quota miễn phí cao hơn phải thắng dù cơ chế phụ ưu tiên agent còn lại; khi quota miễn phí bằng nhau, email không thuộc `gmail.com` phải thắng.
- Với job nhiều candidate (`> 1`): các worker hợp lệ còn slot chưa nhận candidate trong job phải được chọn trước (xếp hạng nội bộ bằng quota miễn phí rồi email ngoài `gmail.com`), chỉ lặp worker khi nhóm chưa nhận đã rỗng, và giữ nguyên cap hệ thống khi chạy đồng thời nhiều job hoặc retry/failover.
- Khi cả tiêu chí 1 và 2 bằng nhau trong cùng nhóm, mới xét cơ chế phụ, rồi lần lượt tiêu chí 3–6.
- Các vòng retry và round-robin phải giữ cùng quy tắc.

Tài liệu này ghi nhận quy tắc đã được chủ dự án xác nhận ngày 11/12/2026 và ngoại lệ cho job nhiều candidate xác nhận ngày 13/12/2026.
