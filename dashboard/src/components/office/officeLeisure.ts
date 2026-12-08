export const HOST_REPLIES = {
  boss: [
    "Chào em, hôm nay ổn chứ?", "Có ý tưởng hay thì kể anh nghe nhé.",
    "Nghỉ một chút rồi làm tiếp nhé.", "Hôm nay tinh thần tốt đấy!",
    "Cảm ơn em đã ghé chào.", "Nhớ uống nước đầy đủ nhé.",
    "Công việc có gì vướng cứ nói nhé.", "Chúc em một ngày nhiều cảm hứng.",
    "Đi dạo cho thoải mái đầu óc nhé.", "Lát nữa mình xem kết quả nhé.",
  ],
  secretary: [
    "Chào bạn, cần mình giúp gì không?", "Hôm nay lịch cũng khá thoáng đấy.",
    "Mình vừa sắp xếp xong giấy tờ.", "Có tin mới mình báo ngay nhé.",
    "Bạn uống nước chưa?", "Cảm ơn bạn ghé hỏi thăm!",
    "Đi lại nhẹ thôi, sếp đang tập trung.", "Nghỉ một chút cũng tốt mà.",
    "Chúc bạn làm việc thuận lợi nhé.", "Có gì cần nhắn sếp cứ bảo mình.",
  ],
  guard: [
    "Chào cháu, đi dạo à?", "Mọi thứ vẫn yên ổn nhé.",
    "Đi chơi nhớ về đúng giờ đấy.", "Bác đang trông cửa, cứ yên tâm.",
    "Đừng nghịch cây của bác nhé!", "Hôm nay trời đẹp thật.",
    "Uống nước rồi hãy làm tiếp nhé.", "Cảm ơn cháu đã hỏi thăm.",
    "Đi đứng cẩn thận, đừng va nhau.", "Có bác ở đây rồi, cứ yên tâm làm việc.",
  ],
} as const;

export type LeisureKind =
  | "walk"
  | "window"
  | "chat"
  | "drink"
  | "coffee"
  | "snack"
  | "guard"
  | "sneak"
  | "secretary"
  | "boss"
  | "leaves"
  | "teaseBarista"
  | "restroom"
  | "washFace"
  | "fight";

export const LEISURE_LABELS: Record<LeisureKind, string> = {
  walk: "Đi dạo một vòng",
  window: "Ngắm cảnh bên cửa sổ",
  chat: "Tám chuyện một chút",
  drink: "Ra quầy lấy nước",
  coffee: "Ra quầy gọi cà phê",
  snack: "Mua đồ ăn vặt",
  guard: "Hỏi thăm bảo vệ",
  sneak: "Thử trốn đi chơi",
  fight: "Va nhau rồi cãi cọ!",
  secretary: "Đi hỏi thăm thư ký",
  boss: "Đi chào sếp",
  leaves: "Lén vặt lá cây",
  teaseBarista: "Đi trêu lễ tân tí",
  restroom: "Đi vệ sinh chút",
  washFace: "Đi rửa mặt cho tỉnh",
};

export const NPC_RESTROOM_LINES = {
  restroom: [
    "Xin phép đi vệ sinh chút nhé.",
    "Uống nhiều trà quá, đi WC cái đã.",
    "Ra phòng vệ sinh một lát nhé.",
  ],
  washFace: [
    "Đi rửa mặt cho tỉnh táo nào.",
    "Rửa tay rửa mặt chút rồi quay lại.",
  ],
} as const;

export const BARISTA_REACTIONS = [
  "Này, đừng trêu chị đang pha đồ nhé!",
  "Ủa làm gì vậy, để chị còn phục vụ khách!",
  "Hư quá nha, gọi bác bảo vệ giờ!",
  "Đừng phá quầy bar của chị chứ!",
  "Trêu nữa là hết phần trà sữa nhé!",
] as const;

export const BARISTA_SERVE_LINES = [
  "Mời anh dùng tách trà nóng nhé!",
  "Em mang bánh ngọt với trà mời anh ạ.",
  "Anh dùng tạm ly cà phê sữa đá nhé?",
  "Gửi anh gói thuốc với ly trà đậm vị ạ.",
  "Trà thơm mới pha xong, mời anh thưởng thức!",
  "Chút bánh quy và trà chiều cho đỡ mệt anh nhé.",
] as const;

export const GUEST_THANKS_LINES = [
  "Cảm ơn em nhé, thơm quá!",
  "Tuyệt vời, đúng lúc anh đang khát.",
  "Cảm ơn nhé, quán pha chuẩn vị đấy!",
  "Ngon quá, cảm ơn em nhiều!",
  "Đúng gu anh luôn, cảm ơn em!",
] as const;

export const GUEST_APPROVAL_OK_REPLIES = [
  "Ok, quá tuyệt!",
  "Ok em, duyệt luôn nhé!",
  "Ok, ổn áp đấy!",
  "Ok nha, đúng ý anh rồi!",
  "Ok luôn, làm tốt lắm!",
  "Ok, tiếp tục cảnh tiếp theo nhé!",
] as const;

export type GuestSocialKind = "askSecretary" | "greetGuard" | "askBarista";

export const GUEST_SOCIAL_COPY: Record<
  GuestSocialKind,
  {
    intent: string;
    ask: readonly string[];
    reply: readonly string[];
    busyOrAway: readonly string[];
  }
> = {
  askSecretary: {
    intent: "Ra hỏi tiến độ thư ký",
    ask: [
      "Em ơi, tiến độ dự án tới đâu rồi?",
      "Cho anh hỏi tình hình xử lý hiện tại nhé.",
      "Đội ngũ làm tới phần nào rồi em?",
    ],
    reply: [
      "Dạ anh yên tâm, mọi người đang làm đúng tiến độ ạ.",
      "Các bạn đang hoàn thiện nốt, có kết quả em báo ngay nhé!",
      "Tiến độ vẫn ổn ạ, lát có bản mới em mang sang mời anh xem.",
    ],
    busyOrAway: [
      "Thư ký đang bận hoặc đi vắng, lát mình hỏi lại sau.",
      "Thư ký chưa ngồi ở bàn, mình quay lại ghế chờ vậy.",
    ],
  },
  greetGuard: {
    intent: "Ra hỏi thăm bác bảo vệ",
    ask: [
      "Bác bảo vệ hôm nay trực có vất vả không ạ?",
      "Chào bác, ngoài cửa hôm nay yên ắng chứ bác?",
    ],
    reply: [
      "Cảm ơn cháu hỏi thăm, mọi thứ vẫn ổn cả!",
      "Bác vẫn khỏe, cháu cứ ngồi trong kia nghỉ ngơi thoải mái nhé.",
      "Ngoài này bác trông cẩn thận rồi, yên tâm nhé!",
    ],
    busyOrAway: [
      "Bác bảo vệ đang bận hoặc ra ngoài rồi, mình về ghế đây.",
      "Chưa thấy bác ở chốt, lát mình ra chào sau vậy.",
    ],
  },
  askBarista: {
    intent: "Ra quầy xin đồ lễ tân",
    ask: [
      "Em ơi, cho anh xin thêm ly trà nhé!",
      "Cho anh xin phần bánh và nước được không em?",
      "Em pha giúp anh ly cà phê sữa đá nhé.",
    ],
    reply: [
      "Dạ có ngay ạ, mời anh dùng nhé!",
      "Em gửi anh đồ uống mới pha đây ạ!",
      "Chúc anh dùng ngon miệng, cần gì cứ gọi em nhé.",
    ],
    busyOrAway: [
      "Quầy lễ tân đang bận hoặc vắng người, lát mình xin sau vậy.",
      "Lễ tân đang đi vắng rồi, mình quay lại sofa trước.",
    ],
  },
};


