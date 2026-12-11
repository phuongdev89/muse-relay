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

## Yêu cầu kiểm chứng

- Kiểm tra tất cả đường phát lệnh sản xuất, không chỉ hàm chọn agent của Manager.
- Agent có quota miễn phí cao hơn phải thắng dù cơ chế phụ ưu tiên agent còn lại.
- Khi quota miễn phí bằng nhau, email không thuộc `gmail.com` phải thắng dù cơ chế phụ ưu tiên agent còn lại.
- Khi cả tiêu chí 1 và 2 bằng nhau, mới xét cơ chế phụ, rồi lần lượt tiêu chí 3–6.
- Các vòng retry và round-robin phải giữ cùng thứ tự ưu tiên.

Tài liệu này chỉ ghi nhận quy tắc đã được chủ dự án xác nhận. Việc sửa code và nghiệm thu tuân thủ là công việc riêng.
