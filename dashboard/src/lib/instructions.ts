import { getConfig } from "./config";

// Canonical v2.0.3 (patch_seq 7) onboarding instructions, sent to a new agent
// via its own chat (never containing the token — that goes to the Secure Vault only).
// WebSocket bell-only + HTTP Long-Poll + Gateway-native gw:// files +
// Two 5-min schedules, burst batching, stay-on worker, and X-Worker-Chat-Id / X-Runner-Id headers.
export function buildInstructions(opts: {
  name: string;
  recipient: string;
  patchPublicKey?: string | null;
}): string {
  const cfg = getConfig();
  const baseUrl = cfg.publicBaseUrl.replace(/\/+$/, "");
  const parsedUrl = new URL(baseUrl);
  const gatewayHost = parsedUrl.host;
  const wsProto = parsedUrl.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${wsProto}//${gatewayHost}/functions/v1/ws`;
  const patchPublicKey =
    (opts.patchPublicKey ?? cfg.patchPublicKey)?.trim() || null;
  const patchKeyDisplay = patchPublicKey
    ? patchPublicKey
    : "(chưa cấu hình trên server — kiểm tra PATCH_PUBLIC_KEY / data/owner_patch_public.pem trong .env rồi cập nhật sau)";

  return `Trước tiên, agent hãy mở form bảo mật để owner nhập RELAY_TOKEN vào Secure Vault; chỉ tiếp tục thực hiện các bước cài đặt và kết nối dưới đây sau khi hoàn tất bước này.

HƯỚNG DẪN KẾT NỐI RELAY (${opts.name})

1. TÀI LIỆU CHI TIẾT & HAI REPO LIÊN KẾT
- Tài liệu chi tiết trong repo: \`docs/AGENT_RELAY_GUIDE.md\` (và \`docs/RELAY_GATEWAY.md\`, \`docs/GUIDE.md\` trong repo helper).
- Repo Relay Helper (branch main): https://github.com/phuongdev89/muse-relay-helper
- Repo Relay Watcher (branch main, slug \`giam-sat-relay\`): https://github.com/phuongdev89/muse-webapp-relay-watcher
- Version & Seq: lấy \`RELAY_VERSION\` và \`PATCH_SEQ\` trực tiếp từ **tag release** mới nhất của repo tương ứng (ví dụ \`git describe --tags --abbrev=0\` / mục Releases trên GitHub; quy ước \`v<semver>\` kèm \`patch_seq\` trong tag/release notes hoặc \`v<semver>-seq.<N>\`). Không tự đoán hoặc tự tăng khi fix local.

2. CÁC KHÓA & THÔNG SỐ CẤU HÌNH
- \`RELAY_BASE_URL\`: ${baseUrl} (endpoint HTTP gateway)
- \`RELAY_WS_URL\`: ${wsUrl} (kênh WebSocket báo chuông)
- \`Gateway host\`: ${gatewayHost} (chỉ gọi duy nhất host này)
- \`recipient\`: ${opts.recipient} (UUID định danh agent)
- \`RELAY_TOKEN\`: khóa xác thực kết nối & vận chuyển — **chỉ nhập qua Secure Vault riêng** (custom connector \`api_key\`, header \`X-Relay-Token\`, \`api_hosts\` = \`${gatewayHost}\`). Tuyệt đối không gửi qua chat, không lưu file/log/env/memory.
- \`PATCH_PUBLIC_KEY\`: ${patchKeyDisplay}
  (Ed25519 public key 32-byte base64 dùng để xác minh chữ ký manifest bản vá; ghim vào state file bền của relay.)

3. NGUYÊN TẮC BẢO MẬT
- Không hỏi owner gửi server secret, \`RELAY_SIGNING_SECRET\`, hoặc \`RELAY_TOKEN\` trong chat.
- Mọi bản vá tiếp theo sẽ được gửi qua prompt patch. Khi nhận bản vá hợp lệ, hãy pull mã mới nhất từ repo tương ứng. Có thể xem diff rồi cập nhật phần cần thiết hoặc dùng trực tiếp mã mới từ repo.
- Đọc kỹ \`docs/AGENT_RELAY_GUIDE.md\` trước khi cài đặt, cấu hình hook/cron và chạy kiểm thử.`;
}


// Owner-facing post-deployment verification checklist pasted into the agent's chat
// so the agent executes every check and reports PASS/FAIL with timestamps & concrete evidence.
export function buildVerificationPrompt(opts: {
  name: string;
  recipient: string;
  patchPublicKey?: string | null;
}): string {
  const cfg = getConfig();
  const baseUrl = cfg.publicBaseUrl.replace(/\/+$/, "");
  const parsedUrl = new URL(baseUrl);
  const gatewayHost = parsedUrl.host;
  const wsProto = parsedUrl.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${wsProto}//${gatewayHost}/functions/v1/ws`;
  const patchPublicKey =
    (opts.patchPublicKey ?? cfg.patchPublicKey)?.trim() || "(kiểm tra theo key đã cấu hình ở Bước 1)";

  return `CHECKLIST KIỂM TRA HẬU TRIỂN KHAI — ${opts.name}

Thông số đối chiếu:
- RELAY_BASE_URL: ${baseUrl}
- RELAY_WS_URL: ${wsUrl}
- Gateway host duy nhất: ${gatewayHost}
- recipient: ${opts.recipient}
- PATCH_PUBLIC_KEY: ${patchPublicKey}

Yêu cầu agent đọc đầy đủ checklist tại:
https://github.com/phuongdev89/muse-relay-helper/blob/main/docs/checklist.md

Sau khi đọc xong, hãy đối chiếu theo thông số trên, thực hiện kiểm tra và phản hồi lại kết quả cho owner.`;
}
