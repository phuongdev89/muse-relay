// API Docs — Mission Control "docs" tab. Static reference for the owner's
// API v1 gateway (Dev A contract): muse-only models (model id = Muse name
// slug), Bearer key auth, 120 req/min/key. Every curl uses the REAL page
// origin so a copy from LAN http works verbatim, and copies ride the shared
// copyText helper (execCommand fallback → TRUE-copy on non-secure contexts).
import { useMemo } from "react";
import { useLang, type I18nKey } from "../../lib/i18n";
import { CopyIcon } from "../common/Icons";
import { copyText } from "../common/ui";

const KEY_PLACEHOLDER = "sk-relay-YOUR_KEY";

interface EndpointDoc {
  /** anchor id for section links */
  id: string;
  titleKey: I18nKey;
  descKey: I18nKey;
  curl: string;
}

export function ApiDocsTab() {
  const { t } = useLang();
  const origin = useMemo(() => window.location.origin, []);
  const baseUrl = `${origin}/v1`;
  const aliasUrl = `${origin}/api/v1`;
  const auth = `Authorization: Bearer ${KEY_PLACEHOLDER}`;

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
      <header className="docs-head">
        <h3>{t("docs.title")}</h3>
        <span className="sub">{t("docs.sub")}</span>
      </header>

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
