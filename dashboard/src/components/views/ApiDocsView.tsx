// API Docs — Mission Control "docs" tab. Static reference for the owner's
// API v1 gateway (Dev A contract): muse-only models (model id = Muse name
// slug), Bearer key auth, 120 req/min/key. Every curl uses the REAL page
// origin so a copy from LAN http works verbatim, copies ride the shared
// copyText helper (execCommand fallback → TRUE-copy on non-secure contexts),
// and the owner's newest active key is injected into the header line and
// every curl — keys are not hidden from the only person who can open this
// UI (owner call 29/11), so a copy is ready to run as-is.
import { useEffect, useMemo, useState } from "react";
import { fetchApiKeys } from "../../lib/api";
import { useLang, type I18nKey } from "../../lib/i18n";
import { CopyIcon } from "../common/Icons";
import { copyText } from "../common/ui";

// Shown until the owner creates a key.
const KEY_PLACEHOLDER = "sk-relay-YOUR_KEY";

interface EndpointDoc {
  /** anchor id for section links */
  id: string;
  titleKey: I18nKey;
  descKey: I18nKey;
  curl: string;
}

export function ApiDocsTab({ keyId }: { keyId?: string }) {
  const { t } = useLang();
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

  const endpoints: EndpointDoc[] = useMemo(
    () => [
      {
        id: "docs-ep-models",
        titleKey: "docs.epModelsTitle",
        descKey: "docs.epModelsDesc",
        curl: [
          `curl -sS -H "${auth}" \\`,
          `  ${origin}/v1/models`,
        ].join("\n"),
      },
      {
        id: "docs-ep-chat",
        titleKey: "docs.epChatTitle",
        descKey: "docs.epChatDesc",
        curl: [
          `curl -sS -X POST ${origin}/v1/chat/completions \\`,
          `  -H "${auth}" \\`,
          `  -H "Content-Type: application/json" \\`,
          `  -d '{`,
          `    "model": "muse-ngoc",`,
          `    "messages": [{ "role": "user", "content": "Say hello" }],`,
          `    "stream": false`,
          `  }'`,
        ].join("\n"),
      },
      {
        id: "docs-ep-images",
        titleKey: "docs.epImagesTitle",
        descKey: "docs.epImagesDesc",
        curl: [
          `curl -sS -X POST ${origin}/v1/images/generations \\`,
          `  -H "${auth}" \\`,
          `  -H "Content-Type: application/json" \\`,
          `  -d '{`,
          `    "model": "muse-ngoc",`,
          `    "prompt": "autumn banner, warm tones",`,
          `    "n": 2,`,
          `    "size": "1024x1792"`,
          `  }'`,
        ].join("\n"),
      },
      {
        id: "docs-ep-edits",
        titleKey: "docs.epEditsTitle",
        descKey: "docs.epEditsDesc",
        curl: [
          `curl -sS -X POST ${origin}/v1/images/edits \\`,
          `  -H "${auth}" \\`,
          `  -F image=@input.png \\`,
          `  -F 'prompt=make the sky sunset orange' \\`,
          `  -F model=muse-ngoc \\`,
          `  -F size=1024x1792`,
        ].join("\n"),
      },
      {
        id: "docs-ep-videos",
        titleKey: "docs.epVideosTitle",
        descKey: "docs.epVideosDesc",
        curl: [
          `# 1) kick off — returns 202 + { "id": "..." }`,
          `curl -sS -X POST ${origin}/v1/videos/generations \\`,
          `  -H "${auth}" \\`,
          `  -H "Content-Type: application/json" \\`,
          `  -d '{`,
          `    "model": "muse-binh",`,
          `    "prompt": "intro clip 8s, vertical",`,
          `    "seconds": 8,`,
          `    "size": "720x1280"`,
          `  }'`,
          ``,
          `# 2) poll until done`,
          `curl -sS -H "${auth}" \\`,
          `  ${origin}/v1/videos/generations/<id>`,
        ].join("\n"),
      },
      {
        id: "docs-ep-video-edits",
        titleKey: "docs.epVideoEditsTitle",
        descKey: "docs.epVideoEditsDesc",
        curl: [
          `# 1) kick off — video tham chiếu (tối đa 2 file, ≤ 50 MB/file)`,
          `curl -sS -X POST ${origin}/v1/videos/edits \\`,
          `  -H "${auth}" \\`,
          `  -F video=@reference.mp4 \\`,
          `  -F 'prompt=rewrite this clip with sunset lighting' \\`,
          `  -F model=muse-binh \\`,
          `  -F seconds=8 \\`,
          `  -F size=720x1280`,
          ``,
          `# 2) poll — same status endpoint as videos/generations`,
          `curl -sS -H "${auth}" \\`,
          `  ${origin}/v1/videos/generations/<id>`,
        ].join("\n"),
      },
      {
        id: "docs-ep-project-crud",
        titleKey: "docs.epProjectCrudTitle",
        descKey: "docs.epProjectCrudDesc",
        curl: [
          `# create`,
          `curl -sS -X POST ${origin}/v1/projects \\`,
          `  -H "${auth}" \\`,
          `  -H "Content-Type: application/json" \\`,
          `  -d '{"name": "Campaign X", "description": "Mô tả ngắn"}'`,
          ``,
          `# update`,
          `curl -sS -X PATCH ${origin}/v1/projects/<project-uuid> \\`,
          `  -H "${auth}" \\`,
          `  -H "Content-Type: application/json" \\`,
          `  -d '{"description": "Mô tả mới"}'`,
          ``,
          `# delete (conversations trong project bị xoá theo)`,
          `curl -sS -X DELETE ${origin}/v1/projects/<project-uuid> \\`,
          `  -H "${auth}"`,
        ].join("\n"),
      },
      {
        id: "docs-ep-conv-crud",
        titleKey: "docs.epConvCrudTitle",
        descKey: "docs.epConvCrudDesc",
        curl: [
          `# create — 1 model → muse_single, 2+ models → muse_group`,
          `curl -sS -X POST ${origin}/v1/conversations \\`,
          `  -H "${auth}" \\`,
          `  -H "Content-Type: application/json" \\`,
          `  -d '{`,
          `    "project_id": "<project-uuid>",`,
          `    "title": "Kế hoạch tuần",`,
          `    "models": ["muse-ngoc", "muse-binh"]`,
          `  }'`,
          ``,
          `# update title / system prompt`,
          `curl -sS -X PATCH ${origin}/v1/conversations/<conv-uuid> \\`,
          `  -H "${auth}" \\`,
          `  -H "Content-Type: application/json" \\`,
          `  -d '{"title": "Tên mới"}'`,
          ``,
          `# delete (xoá cả group + tin nhắn liên quan)`,
          `curl -sS -X DELETE ${origin}/v1/conversations/<conv-uuid> \\`,
          `  -H "${auth}"`,
        ].join("\n"),
      },
      {
        id: "docs-ep-conv-chat",
        titleKey: "docs.epConvChatTitle",
        descKey: "docs.epConvChatDesc",
        curl: [
          `# gửi tin vào conversation — 1 Muse: trả lời ngay (≤ 300s)`,
          `curl -sS -X POST ${origin}/v1/conversations/<conv-uuid>/messages \\`,
          `  -H "${auth}" \\`,
          `  -H "Content-Type: application/json" \\`,
          `  -d '{"content": "Chốt giúp mình việc tuần này nhé"}'`,
          ``,
          `# group nhiều Muse: nhắc @Tên (hoặc @all) — trả 202 + poll:`,
          `curl -sS -H "${auth}" \\`,
          `  ${origin}/v1/conversations/<conv-uuid>/messages`,
        ].join("\n"),
      },
      {
        id: "docs-ep-projects",
        titleKey: "docs.epProjectsTitle",
        descKey: "docs.epProjectsDesc",
        curl: [
          `curl -sS -H "${auth}" \\`,
          `  ${origin}/v1/projects`,
        ].join("\n"),
      },
      {
        id: "docs-ep-conversations",
        titleKey: "docs.epConvsTitle",
        descKey: "docs.epConvsDesc",
        curl: [
          `curl -sS -H "${auth}" \\`,
          `  "${origin}/v1/conversations?project_id=<project-uuid>"`,
        ].join("\n"),
      },
      {
        id: "docs-ep-openapi",
        titleKey: "docs.epOpenapiTitle",
        descKey: "docs.epOpenapiDesc",
        curl: [
          `curl -sS -H "${auth}" \\`,
          `  ${origin}/v1/openapi.json`,
        ].join("\n"),
      },
    ],
    [auth, origin],
  );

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
      </section>

      {endpoints.map((ep) => (
        <section
          key={ep.id}
          id={ep.id}
          className="ov-section docs-section"
          aria-label={t(ep.titleKey)}
        >
          <div className="ov-section-head">
            <div className="ov-section-title">
              <h3>{t(ep.titleKey)}</h3>
            </div>
          </div>
          <p className="docs-desc">{t(ep.descKey)}</p>
          <div className="docs-curl">
            <button
              type="button"
              className="btn-ghost btn-sm docs-copy"
              aria-label={t("docs.curlAria", { name: t(ep.titleKey) })}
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
            href={`${baseUrl}/openapi.json`}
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
