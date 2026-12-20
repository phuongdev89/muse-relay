import { useEffect, useMemo, useState } from "react";
import { fetchApiKeys } from "../../lib/api";
import { useLang } from "../../lib/i18n";
import { CopyIcon } from "../common/Icons";
import { copyText } from "../common/ui";

// Shown until the owner creates a key.
const KEY_PLACEHOLDER = "sk-relay-YOUR_KEY";

interface EndpointDoc {
  /** anchor id for section links */
  id: string;
  title: string;
  description: string;
  curl: string;
}

export function ApiDocsTab({ keyId }: { keyId?: string }) {
  const { lang, t } = useLang();
  const vi = lang === "vi";
  const origin = useMemo(() => window.location.origin, []);
  const baseUrl = `${origin}/v1`;
  const aliasUrl = `${origin}/api/v1`;
  // Newest active key, injected verbatim so the header line and every curl
  // below are copy-and-run. Placeholder until the owner creates a key.
  const [secret, setSecret] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void fetchApiKeys().then((res) => {
      if (!alive) return;
      const now = Date.now();
      const active = res.keys.find(
        (k) =>
          (keyId === undefined || k.id === keyId) &&
          k.key !== null &&
          !k.revoked_at &&
          (!k.expires_at || Date.parse(k.expires_at) > now),
      );
      setSecret(active?.key ?? null);
    });
    return () => {
      alive = false;
    };
  }, [keyId]);
  const auth = `Authorization: Bearer ${secret ?? KEY_PLACEHOLDER}`;

  const specUrl = `${baseUrl}/openapi.json?transport=m4a`;
  const endpoints: EndpointDoc[] = [
    {
      id: "docs-ep-models",
      title: "GET /v1/models",
      description: vi
        ? "Liệt kê tài khoản Muse4AI. Dùng giá trị id của tài khoản làm model khi gọi chat."
        : "Lists Muse4AI accounts. Use an account's id as the model for chat.",
      curl: [
        `curl -sS -H "${auth}" \\`,
        `  ${baseUrl}/models`,
      ].join("\n"),
    },
    {
      id: "docs-ep-chat",
      title: "POST /v1/chat/completions",
      description: vi
        ? "Gửi các tin nhắn văn bản. Đặt Idempotency-Key mới cho mỗi yêu cầu và giữ nguyên khi gửi lại. stream: true trả toàn bộ câu trả lời khi Muse4AI xử lý xong."
        : "Sends text messages. Use a new Idempotency-Key for each request and reuse it on retry. With stream: true, the entire reply arrives once Muse4AI finishes.",
      curl: [
        `curl -sS -X POST ${baseUrl}/chat/completions \\`,
        `  -H "${auth}" \\`,
        '  -H "Content-Type: application/json" \\',
        '  -H "Idempotency-Key: example-chat-1" \\',
        "  -d '{",
        '    "model": "MODEL_ID_FROM_MODELS",',
        '    "messages": [{ "role": "user", "content": "Say hello" }]',
        "  }'",
      ].join("\n"),
    },
  ];

  return (
    <div className="overview-scroll docs-pane">
      <section className="ov-section docs-section" aria-label={t("docs.quickTitle")}>
        <div className="ov-section-head">
          <div className="ov-section-title">
            <h3>{t("docs.quickTitle")}</h3>
          </div>
        </div>
        <ol className="docs-steps">
          <li>{t("docs.step1")}</li>
          <li>
            {t("docs.baseLabel")}: <code className="docs-inline-code">{baseUrl}</code>
            <span className="docs-alias"> ({t("docs.step2", { base: baseUrl, alias: aliasUrl })})</span>
          </li>
          <li>
            {t("docs.authLabel")}: <code className="docs-inline-code">{auth}</code>
          </li>
        </ol>
        <p className="docs-note">{t("docs.rateLimit")}</p>
        <p className="docs-note">{vi
          ? "Kết nối Muse4AI trong Cài đặt trước khi gọi API. Dùng API key Relay với các ví dụ bên dưới. API tương thích hiện hỗ trợ chat văn bản."
          : "Connect Muse4AI in Settings before using the API. Use a Relay API key in the examples below. The compatibility API currently supports text chat."}</p>
      </section>

      {endpoints.map((ep) => (
        <section
          key={ep.id}
          id={ep.id}
          className="ov-section docs-section"
          aria-label={ep.title}
        >
          <div className="ov-section-head">
            <div className="ov-section-title">
              <h3>{ep.title}</h3>
            </div>
          </div>
          <p className="docs-desc">{ep.description}</p>
          <div className="docs-curl">
            <button
              type="button"
              className="btn-ghost btn-sm docs-copy"
              aria-label={t("docs.curlAria", { name: ep.title })}
              onClick={() => void copyText(ep.curl, t("common.copied"))}
            >
              <CopyIcon size={13} />
              <span>{t("docs.copyCurl")}</span>
            </button>
            <pre>
              <code>{ep.curl}</code>
            </pre>
          </div>
        </section>
      ))}

      <section className="ov-section docs-section" aria-label={t("docs.openapiAria")}>
        <p className="docs-desc">
          {t("docs.openapiLead")}{" "}
          <a
            className="docs-openapi-link"
            href={specUrl}
            target="_blank"
            rel="noreferrer"
            aria-label={t("docs.openapiAria")}
          >
            {t("docs.openapiLink")}
          </a>
        </p>
      </section>
    </div>
  );
}
