# Phản biện & Đề xuất Bố cục View Office (Quy mô ~15 Agent)

> Tài liệu thiết kế thuần túy (chưa chỉnh sửa code). Các phân tích dựa trên bố cục hiện tại trong `dashboard/src/components/office/officeScene3D.ts`, `dashboard/src/components/office/officeLayout.ts` và luồng di chuyển trong `dashboard/src/components/office/OfficeCanvas3D.tsx`.

---

## 1. Phản biện bố cục View Office hiện tại

### Sơ đồ tóm tắt hiện trạng (`buildOfficeEnvironment`)
- **Trục X**: Chia 3 dải dọc `leftW (10.8m) | workW (16.3m cho 15 agent 4×4) | dormW (~6.3m)`.
- **Trục Z**: Trên (`minZ`, tường cửa sổ) là Khu Sếp + Làm việc + Phòng ngủ; Dưới (`maxZ`, mặt tiền) là Phòng vệ sinh (góc dưới-trái), Phòng khách (giữa-dưới), Cửa chính + Bảo vệ + Quầy Lễ tân (góc dưới-phải).

### Các điểm chưa phù hợp
1. **Thiếu ranh giới vật lý giữa Phòng khách và Khu làm việc**:
   - Giữa vùng bàn agent (`Z < entranceMinZ`) và vùng sofa (`Z >= entranceMinZ`) không có vách kính hay hành lang đệm, chỉ có dải thảm `publicHallZ`. Khách ngồi sofa nhìn thẳng vào lưng bàn làm việc; agent ra quầy hay ra cửa đều đi sát rìa sofa.
2. **Cửa Phòng ngủ mở thẳng xuống khu Cửa chính & Lễ tân (`officeScene3D.ts:2061`)**:
   - Vách `entranceMinZ` ngăn Phòng ngủ (`dormDivX..maxX`) với sảnh vào có cửa rộng `1.15m` ngay tại `dormDivX + 1.1`. Khách hoặc agent đứng trước quầy Lễ tân đứng sát ngay cửa phòng ngủ.
3. **Cụm Cửa chính – Bảo vệ – Quầy Lễ tân bị nén vào dải `dormW` (~6.3m) và lệch khỏi Phòng khách**:
   - Cửa chính, bàn bảo vệ, bar Lễ tân cùng 4 thiết bị (cây nước, máy bán hàng, quầy cà phê, lò vi sóng) đều nằm trong dải phải `dormDivX..maxX`, tách ngang khỏi Phòng khách ở dải giữa `workDivX..dormDivX`.
   - Đường phục vụ của Lễ tân (`baristaHome` → `loungeGuests[i].serveX/Z`) cắt ngang qua điểm đứng gọi đồ của agent (`cafeOrder`).
4. **Phòng vệ sinh ở góc dưới-trái bị cô lập và xa Phòng ngủ / nửa phải bàn làm việc**:
   - Phòng vệ sinh (`minX..minX+2.85`, `restroomZ..maxZ`) mở cửa ngang ra rìa dưới-trái sát khu vực chờ của Phòng khách. Agent từ Phòng ngủ hoặc dãy bàn bên phải phải đi băng ngang toàn bộ mặt bằng và cắt qua `publicHallZ` trước mặt khách để đi vệ sinh.
5. **Dư diện tích chết và mất cân đối chiều ngang khi có 15 agent**:
   - Dưới Phòng Sếp (`bossDivZ..restroomZ`) là khoảng trống lớn ~`10.8m × 6.7m` hầu như chỉ đặt 1 bảng trắng.
   - Dưới giường tầng Phòng ngủ (`dormD ≈ 10.4m`) so với chiều sâu `workD ≈ 18.1m` dư ~`7.7m` khoảng trống dọc.

---

## 2. Đề xuất Hai Sơ đồ Nhìn từ Trên Xuống (Mặt bằng Chữ nhật, Giường Dọc, Vệ sinh Mở ra Hành lang)

Quy ước ký hiệu trong cả hai sơ đồ:
- `minZ` (phía trên): Tường sau có cửa sổ toàn cảnh.
- `maxZ` (phía dưới): Mặt tiền có Cửa chính.
- `===` / `|||`: Tường hoặc vách kính ngăn vùng rõ ràng.
- `[Cửa]`: Cửa đi giữa các phân khu.
- Đường đi:
  - `(K)`: Khách (Cửa chính → Bảo vệ/Lễ tân → Sofa)
  - `(A)`: Agent ra quầy Lễ tân
  - `(T)`: Thư ký giao việc (Sếp → Thư ký → Bàn Agent)

---

### Phương án 1: Phân tầng Bắc–Nam theo Trục Hành lang Ngang (Giữ 3 khối trên, Dồn Công cộng xuống dải dưới)

```text
+--------------------+----------------------------------+------------------+
|  PHÒNG SẾP         |     KHU LÀM VIỆC (15 AGENT)      |   PHÒNG NGỦ      |
|  [Bàn Sếp]   [Thư  |  [D1][D2][D3][D4]  (hàng trên)   |  (Giường tầng    |
|  [Tủ sách]    ký]  |  [D5][D6][D7][D8]                |   xếp dọc 2×4)   |
|                    |  [D9][D10][D11][D12]             |  ||   ||   ||    |
+-----[D_Sếp]--------+  [D13][D14][D15]                 |  ||   ||   ||    |
| PHÒNG VỆ SINH      |                                  |                  |
| [Bồn] [WC]  [D_VS] |                                  |[D_Ngủ] (tường    |
|                    |                                  |         dưới kín)|
+=======+============+=========[D_Quầy]=================+==================+
|       |                HÀNH LANG CHÍNH (đệm kính 2.2m)                   |
+-------+--------------------------+---------------------------------------+
|  PHÒNG KHÁCH (SOFA DỰ ÁN)        |   QUẦY LỄ TÂN (Cà phê/Nước/Bán hàng)  |
|  [Sofa 1]   [Sofa 2]   [Sofa 3]  |   [Quầy bar]  <-- (A) Agent đứng      |
|    (K) <--- (K) <--- (K)         |                    ^                  |
|                     (K) <--------+--- [Bảo vệ] <----- [Cửa chính] (Dưới-P)|
+----------------------------------+---------------------------------------+
```

#### Kiểm tra ràng buộc Phương án 1
- **Mặt bằng chữ nhật**: Khép kín toàn khung, tận dụng vùng dưới Phòng Sếp cho Phòng Vệ sinh để triệt tiêu khoảng trống chết dưới Sếp.
- **Ranh giới rõ với khu làm việc**: Vách kính suốt dọc theo cạnh trên Hành lang chính; Phòng Khách và Lễ tân nằm hoàn toàn phía dưới vách kính.
- **Vệ sinh mở ra hành lang**: Phòng Vệ sinh nằm dưới Phòng Sếp, cửa `[D_VS]` mở trực tiếp ra Hành lang chính/lối đệm nội bộ (tường dưới nhìn sang Phòng Khách là tường đặc, không mở thẳng ra sofa).
- **Giường xếp dọc, không dính cửa chính**: Phòng Ngủ ở góc trên-phải giữ giường tầng xếp dọc theo trục `Z`; cạnh dưới áp sát tường kín, cửa `[D_Ngủ]` chỉ mở sang trái vào khu Hành lang nội bộ.

#### Đường đi trong Phương án 1
1. **Khách `(K)`**: `[Cửa chính]` (góc dưới-phải) → đi qua `[Bảo vệ]` & mặt trước `[Quầy Lễ tân]` → rẽ trái thẳng vào các cụm `[Sofa]` trong Phòng Khách. Hoàn toàn nằm trong băng công cộng phía dưới, **không đi qua bất kỳ bàn agent hay cửa phòng ngủ nào**.
2. **Agent ra quầy `(A)`**: Từ bàn làm việc đi theo lối dọc cạnh phải/trái khu bàn → xuống Hành lang chính → qua cửa `[D_Quầy]` nằm ngay đầu dãy Quầy Lễ tân → đứng mặt trước Quầy gọi đồ (tách khỏi vùng sofa khách bên trái) rồi quay lại theo đường cũ.
3. **Thư ký giao việc `(T)`**: Từ `[Bàn Sếp]` nhận hồ sơ → về `[Bàn Thư ký]` (sát vách phải phòng Sếp) → qua `[D_Sếp]` sang thẳng lối đi ngang đầu khu làm việc để phát hồ sơ tới từng hàng bàn agent.

#### Nhược điểm còn lại của Phương án 1
- Do Phòng Ngủ ở trên-phải có chiều cao bị kéo theo chiều sâu `workD` (~18m) trong khi 8 giường tầng dọc chỉ cần ~`10.4m`, phần đáy phía dưới Phòng Ngủ vẫn hơi dư chiều dài hoặc phải nới hành lang.
- Chiều ngang tổng `officeW = leftW + workW + dormW` (~33m) vẫn khá dài theo trục `X`.

---

### Phương án 2: Hai dải ngang cân đối — Cụm Nội bộ trên + Ngủ/Vệ sinh góc dưới-trái, Công cộng góc dưới-phải

```text
+--------------------+-----------------------------------------------------+
|  PHÒNG SẾP         |           KHU LÀM VIỆC (15 AGENT)                   |
|  [Bàn Sếp]   [Thư  |   [D1]  [D2]  [D3]  [D4]  [D5]   (tường cửa sổ)     |
|  [Tủ sách]    ký]  |   [D6]  [D7]  [D8]  [D9]  [D10]                     |
|                    |   [D11] [D12] [D13] [D14] [D15]                     |
+-----[D_Sếp]--------+-----------------------------------------------------+
|           HÀNH LANG NỘI BỘ XUYÊN SUỐT (rộng ~2.2m, vách kính dưới)       |
+---------------+---------+========[D_Sảnh]================================+
|  PHÒNG NGỦ    | PHÒNG   |  PHÒNG KHÁCH (SOFA)  |  QUẦY LỄ TÂN            |
|  (Giường dọc  | VỆ SINH |  [Sofa 1]  [Sofa 2]  |  [Quầy bar + Nước/CF/   |
|   2×4 tầng)   | [WC]    |  [Sofa 3]  [Sofa 4]  |   Máy bán hàng/Lò]      |
|  ||   ||      | [Bồn]   |      (K) <---+       |   <-- (A) Agent đứng    |
|  ||   ||      |         |              +-------+-- [Bảo vệ]              |
|  [D_Ngủ] mở   | [D_VS]  | (Tường đặc ngăn hẳn  |             [Cửa chính] |
|  lên Hành lang| mở lên  |  Vệ sinh/Ngủ & Khách)|             (Góc dưới-P)|
+---------------+---------+----------------------+-------------------------+
```

*(Lưu ý kích thước tại 15 agent: nếu dãy bàn là `5×3` ~`19.9m × 14.6m` hoặc `4×4` ~`16.3m × 18.1m`, tổng chiều rộng `Sếp + Bàn` ≈ `27–30m` khớp tự nhiên với chiều rộng băng dưới gồm `Phòng Ngủ (~6.3m) + Vệ sinh (~3.4m) + Phòng Khách (~10–12m) + Lễ tân & Cửa chính (~7–8m)`).*

#### Kiểm tra ràng buộc Phương án 2
- **Mặt bằng chữ nhật khít tuyệt đối**: Cả băng trên và băng dưới đều khép thành một hình chữ nhật gọn (~`27–30m × 26–28m`), triệt tiêu đồng thời khoảng trống chết dưới Phòng Sếp lẫn phần dư dưới Phòng Ngủ.
- **Phòng khách sát cửa chính & Lễ tân, ranh giới rõ với khu làm việc**: Toàn bộ cụm Cửa chính – Bảo vệ – Lễ tân – Phòng Khách gom gọn trong **phân khu Công cộng góc dưới-phải**, ngăn với Khu làm việc phía trên bằng **vách kính + Hành lang nội bộ**, và ngăn với Vệ sinh/Phòng ngủ bên trái bằng **tường đặc** (không có cửa thông trực tiếp từ Phòng Khách sang Phòng Ngủ).
- **Khách không đi qua bàn agent hay cửa phòng ngủ**: Khách vào từ góc dưới-phải đi thẳng vào Sofa ở ngay bên trái Lễ tân; không nhìn thấy và không đi ngang qua bất kỳ cửa phòng ngủ hay bàn làm việc nào.
- **Giường xếp dọc, Vệ sinh mở ra hành lang**: Phòng Ngủ ở góc dưới-trái có chiều sâu ~`10.4m` vừa khít cho 2 cột × 4 giường tầng xếp dọc (`bedStepZ = 2.32`). Cửa `[D_Ngủ]` và cửa `[D_VS]` đều **mở lên phía trên vào Hành lang nội bộ**.

#### Đường đi trong Phương án 2
1. **Khách `(K)`**: `[Cửa chính]` (góc dưới-phải) → qua `[Bảo vệ]` → chào `[Quầy Lễ tân]` → rẽ trái vài bước vào thẳng `[Sofa]` trong Phòng Khách. Tuyến ngắn, khép kín hoàn toàn trong vùng công cộng dưới-phải.
2. **Agent ra quầy `(A)`**: Từ bàn làm việc đi xuống Hành lang nội bộ → đi qua cửa `[D_Sảnh]` dẫn thẳng tới mặt trước `[Quầy Lễ tân]` (sát mép trên-trái của quầy, tách khỏi cụm sofa khách) → lấy đồ và quay ngược lại Hành lang về bàn.
3. **Thư ký giao việc `(T)`**: Từ `[Bàn Sếp]` (trên-trái) → qua `[Bàn Thư ký]` → đi qua `[D_Sếp]` trực tiếp vào lối đi dọc/ngang của Khu Làm việc (cùng băng trên, không cần xuống hành lang công cộng) để giao việc tới 15 bàn agent.

---

## 3. Đề xuất Phương án Phù hợp nhất cho ~15 Agent & Lý do

**Khuyến nghị chọn: Phương án 2.**

Lý do cụ thể cho quy mô ~15 agent:
1. **Tỷ lệ lấp đầy & hình khối cân đối nhất (giảm tối đa diện tích thừa)**:
   - Tại 15 agent, Phòng Ngủ dùng giường tầng chỉ cần ~`6.3m × 10.4m` (`2 cột × 4 tầng`). Đưa Phòng Ngủ xuống góc dưới-trái kết hợp với Phòng Vệ sinh (~`3.4m`) tạo thành khối `~9.7m × 10.4m` khớp trực tiếp với chiều rộng của Phòng Sếp (`~9.7m`) ở phía trên, còn Phòng Khách + Lễ tân + Cửa chính (~`17–20m × 10.4m`) khớp với chiều rộng Khu Làm việc phía trên.
   - Văn phòng thu gọn bề ngang từ ~`33.4m` xuống ~`27–30m`, không còn hai khoảng trống chết dưới Phòng Sếp và dưới Phòng Ngủ như Phương án 1 hay hiện trạng.
2. **Cách ly tuyệt đối vùng Công cộng – Nội bộ – Nghỉ ngơi**:
   - Cửa phòng ngủ và cửa nhà vệ sinh đều quay lưng lại với Phòng Khách và mở thẳng vào Hành lang nội bộ. Khách ngồi sofa hoàn toàn không thấy cửa WC hay cửa phòng ngủ.
3. **Quãng đường di chuyển ngắn và ít giao cắt cho mọi vai trò**:
   - **Khách**: đi chưa tới vài mét từ Cửa chính qua Lễ tân là tới sofa.
   - **Thư ký**: giao việc ngay trên cùng dải trên (`Phòng Sếp ↔ Khu Làm việc`), không vướng khách hay người ra quầy.
   - **Agent**: từ bàn đi xuống Hành lang nội bộ rẽ trái là tới ngay WC/Phòng ngủ (quãng đường ngắn hơn rõ rệt so với đi hết sang góc đối diện), rẽ phải qua `[D_Sảnh]` là chạm thẳng Quầy Lễ tân mà không cắt ngang cụm sofa.
4. **Dễ mở rộng tuyến tính**: Nếu tăng lên 16–20 agent, Khu Làm việc ở băng trên nới ngang/dọc sẽ đồng thời mở rộng thêm chiều ngang cho cụm Phòng Khách – Lễ tân ở băng dưới mà không phá vỡ cấu trúc phân khu.
