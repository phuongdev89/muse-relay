import { getConfig } from "../../lib/config";
import { useLang } from "../../lib/i18n";
import { CopyIcon } from "../common/Icons";
import { copyText } from "../common/ui";

const repository = "https://github.com/phuongdev89/muse-relay-agent";

const installCommand = `npx skills add ${repository} --skill muse-desk`;

export function DesktopAgentDocsTab() {
  const { t } = useLang();
  const relayUrl = getConfig().publicBaseUrl;
  const configExample = [
    `relayUrl: ${JSON.stringify(relayUrl)}`,
    "gatewayMode: http",
    'token: "sk-desk-..."',
  ].join("\n");

  return (
    <div className="overview-scroll docs-pane">
      <section className="ov-section docs-section" aria-label={t("keys.deskDocsTitle")}>
        <ol className="docs-steps">
          <li>
            {t("keys.deskDocsInstall")}
          </li>
          <li>
            {t("keys.deskDocsSkill")}{" "}
            <a href={repository} target="_blank" rel="noreferrer">muse-relay-agent</a>
            <div>
              <code className="docs-inline-code">{installCommand}</code>{" "}
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => void copyText(installCommand, t("common.copied"))}
              >
                <CopyIcon size={13} />
                <span>{t("keys.deskDocsCopyCommand")}</span>
              </button>
            </div>
          </li>
          <li>
            {t("keys.deskDocsSetup")}
            <div className="docs-curl">
              <pre><code>{configExample}</code></pre>
            </div>
            <p>{t("keys.deskDocsToken")}</p>
            <p>{t("keys.deskDocsVerify")} <code className="docs-inline-code">desk capabilities</code></p>
            <a href={`${repository}/blob/main/docs/configuration.md`} target="_blank" rel="noreferrer">
              {t("keys.deskDocsSetupLink")}
            </a>
          </li>
        </ol>
      </section>
    </div>
  );
}
