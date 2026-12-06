import type { ImageAgentConfig, OpenAIAgent } from "../types";
import { useLang } from "./i18n";
export const isImageAgent = (agent?: OpenAIAgent | null) => agent?.modality === "image";
export const isChatAgent = (agent: OpenAIAgent) => !isImageAgent(agent) && !agent.archived_at;
export function defaultImageConfig(): ImageAgentConfig { return {
  supports_generations:true,supports_edits:true,multipart_image_field:"image[]",response_format:"auto",
  supported_options:{n:[1,2,3,4],size:["1024x1024","1024x1536","1536x1024","auto"],quality:["auto","low","medium","high"],output_format:["png","jpeg","webp"]},
  defaults:{n:1},max_input_images:4,max_input_bytes:10485760,max_output_images:4,max_output_bytes:20971520,max_pixels:40000000,timeout_ms:300000,max_concurrency:2,output_url_allowlist:[],
}; }
const labels = {
  add:["Thêm agent tạo ảnh","Add image agent"], image:["Ảnh","Image"], chat:["Chat","Chat"],
  configure:["Cấu hình agent tạo/sửa ảnh","Configure image agent"], capabilities:["Khả năng","Capabilities"],
  generate:["Tạo ảnh","Generate image"], edit:["Sửa ảnh","Edit image"], advanced:["Tương thích nâng cao","Advanced compatibility"],
  defaults:["Tùy chọn mặc định","Default options"], size:["Kích thước","Size"], quality:["Chất lượng","Quality"], n:["Số ảnh","Image count"], output_format:["Định dạng","Format"],
  defaultValue:["Theo mặc định","Use default"], field:["Field ảnh multipart","Multipart image field"], response:["Kiểu kết quả","Response format"],
  maxRefs:["Số ảnh tham chiếu tối đa","Maximum reference images"], maxBytes:["MiB mỗi ảnh tham chiếu","MiB per reference image"], timeout:["Thời gian chờ (giây)","Timeout (seconds)"],
  supported:["Giá trị hỗ trợ, cách nhau bởi dấu phẩy","Supported values, comma separated"], style:["Phong cách mặc định (ghép vào prompt)","Default style (appended to prompt)"],
  prefixError:["Nhập tiền tố API, không nhập nguyên /images/generations hoặc /images/edits.","Enter an API prefix, not a full /images/generations or /images/edits endpoint."],
  capabilitiesError:["Bật ít nhất một khả năng tạo hoặc sửa ảnh.","Enable generation or editing."], invalidConfig:["Kiểm tra giới hạn và các tùy chọn hỗ trợ.","Check limits and supported options."],
  configOk:["Cấu hình hợp lệ. Chưa gọi provider hoặc kiểm tra API key.","Configuration valid. No provider request or API key verification performed."], validate:["Kiểm tra cấu hình","Validate configuration"],
  archive:["Lưu trữ agent","Archive agent"], archiveLead:["Ngừng nhận yêu cầu mới; giữ nguyên lịch sử và ảnh đã tạo.","Stop new requests while preserving image history and results."],
  imageHelp:["Tạo/sửa ảnh bằng Images API. Chỉ chạy khi người dùng gửi yêu cầu ảnh rõ ràng.","Generate/edit through the Images API, only when a user explicitly sends an image request."],
  members:["Agent ảnh trong chat","Chat image agents"], manage:["Quản lý agent ảnh","Manage image agents"], memberHint:["Chỉ chọn agent ảnh thuộc project. Thay đổi không gửi lệnh hoặc đổi lịch sử chat.","Choose project image agents. Changes do not dispatch requests or alter chat history."],
  addProject:["Thêm vào project","Add to project"], available:["Agent ảnh khác trong workspace","Other workspace image agents"], noAgents:["Chưa có agent ảnh trong chat. Chọn Quản lý agent ảnh để thêm.","No image agents in this chat. Use Manage image agents to add one."],
  conflict:["Danh sách đã thay đổi ở nơi khác. Đang tải lại; vui lòng chọn và lưu lại.","Membership changed elsewhere. Reloading; please select and save again."],
  target:["Agent ảnh","Image agent"], pick:["Chọn agent…","Choose an agent…"], prompt:["Mô tả ảnh muốn tạo hoặc chỉnh sửa…","Describe the image to generate or edit…"],
  refs:["Ảnh tham chiếu","Reference images"], attach:["Thêm ảnh tham chiếu","Add reference images"], options:["Tùy chọn","Options"],
  refsHint:["Chỉ ảnh đã chọn mới được gửi để sửa; trích dẫn Reply không tự đính kèm ảnh.","Only selected references are sent for editing; Reply does not attach images."],
  operation:["Thao tác","Operation"], uploading:["Đang tải ảnh tham chiếu…","Uploading reference images…"], sending:["Đang gửi yêu cầu…","Submitting request…"],
  invalidFiles:["Ảnh tham chiếu phải là PNG/JPEG/WebP và nằm trong giới hạn của agent.","References must be PNG/JPEG/WebP and within the agent limits."],
  unsupported:["Agent không hỗ trợ thao tác này. Giữ nguyên ảnh và chọn agent khác.","This operation is unsupported. Keep your references and choose another agent."],
  requestUncertain:["Chưa xác nhận được yêu cầu. Bấm gửi lại để kiểm tra cùng mã yêu cầu, tránh tạo trùng.","Request not confirmed. Send again to check the same request ID and avoid duplicates."],
  queued:["Đang chờ","Queued"], running:["Đang tạo/sửa ảnh","Generating/editing"], persisting:["Đang lưu ảnh","Saving images"], succeeded:["Hoàn tất","Completed"], failed:["Lỗi","Failed"], cancelled:["Đã hủy","Cancelled"], unknown:["Chưa xác định kết quả","Outcome unknown"],
  unknownHelp:["Provider có thể đã xử lý/tính phí. Không tự chạy lại; Tạo lại là yêu cầu mới.","The provider may have processed or charged this request. Regenerate creates a new request."],
  editThis:["Sửa ảnh này","Edit this image"], useReference:["Dùng làm tham chiếu","Use as reference"], regenerate:["Tạo lại (yêu cầu mới)","Regenerate (new request)"],
  queuedOnly:["Chỉ hủy được khi đang chờ. Tác vụ đã gửi provider tiếp tục chạy nền.","Only queued jobs can be cancelled. Requests already sent continue in the background."],
  loading:["Đang tải tác vụ ảnh…","Loading image jobs…"], more:["Tải tác vụ ảnh cũ hơn","Load earlier image jobs"], retryConfirm:["Tạo một yêu cầu mới có thể tính phí?","Create a new potentially billable request?"],
  saveAgain:["Lưu lại kết quả (không tạo ảnh mới)","Retry saving results (no new generation)"],
  maxOutputs:["Số ảnh đầu ra tối đa","Maximum output images"], maxOutputBytes:["MiB mỗi ảnh đầu ra","MiB per output image"], maxPixels:["Số pixel tối đa","Maximum pixels"], concurrency:["Số tác vụ đồng thời","Concurrent jobs"], allowlist:["Host tải ảnh đầu ra được cho phép","Allowed output download hosts"], privateHost:["Cho phép địa chỉ nội bộ của host này","Allow this host’s private addresses"], hostname:["Tên host (không gồm URL)","Hostname (without URL)"], archiveTag:["Đã lưu trữ","Archived"],
  test:["Tạo thử 1 ảnh","Generate a test image"], testWarning:["Thao tác này gọi provider và có thể tính phí.","This action calls the provider and may incur a charge."],
  testPrompt:["Prompt thử","Test prompt"], details:["Chi tiết","Details"], created:["Đã gửi yêu cầu ảnh","Image request submitted"],
} as const;
export type ImageLabel = keyof typeof labels;
export function useImageText() { const {lang}=useLang(); return (key:ImageLabel)=>labels[key][lang==="vi"?0:1]; }
