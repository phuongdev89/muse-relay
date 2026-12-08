import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  createDashboardUser, deleteDashboardUser, listDashboardUsers, updateDashboardUser,
  type DashboardUser, type OwnerUser,
} from "../../lib/api";
import { useLang, type I18nKey } from "../../lib/i18n";
import { PlusIcon, RefreshIcon } from "../common/Icons";
import { Chip, ErrorMsg, Modal, toast } from "../common/ui";
import "./UsersAdminView.css";

const USER_ERROR_KEYS: Record<string, I18nKey> = {
  email_exists: "users.errEmailExists",
  invalid_email: "users.errEmail",
  invalid_password: "users.errPassword",
  invalid_display_name: "users.errName",
  cannot_modify_self_access: "users.errSelf",
  workspace_owner_protected: "users.errOwner",
  last_admin_required: "users.errLastAdmin",
  user_not_found: "users.errNotFound",
  admin_required: "users.errAdmin",
};

export function UsersAdminView({ currentUser }: { currentUser: OwnerUser }) {
  const { t } = useLang();
  const [users, setUsers] = useState<DashboardUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [editor, setEditor] = useState<{ user: DashboardUser | null } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DashboardUser | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const errorText = (code: string) => USER_ERROR_KEYS[code] ? t(USER_ERROR_KEYS[code]) : t("common.errorPrefix", { err: code });

  const load = useCallback(async () => {
    setLoading(true);
    const result = await listDashboardUsers();
    setLoading(false);
    if (result.error) { setError(result.error); return; }
    setError("");
    setUsers(result.users);
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function remove() {
    if (!deleteTarget || busy) return;
    setBusy(true);
    const err = await deleteDashboardUser(deleteTarget.id);
    setBusy(false);
    if (err) { setDeleteError(errorText(err)); return; }
    setDeleteTarget(null);
    toast(t("users.deleted"));
    void load();
  }

  return (
    <div className="overview-scroll users-admin">
      <div className="users-toolbar">
        <p className="sub">{t("users.permissions")}</p>
        <div className="users-actions">
          <button type="button" className="btn-ghost btn-sm" disabled={loading} onClick={() => void load()}>
            <RefreshIcon size={14} /><span>{t("common.refresh")}</span>
          </button>
          <button type="button" className="btn btn-sm" onClick={() => setEditor({ user: null })}>
            <PlusIcon size={14} /><span>{t("users.add")}</span>
          </button>
        </div>
      </div>
      {error && <div role="alert" className="banner-error">{errorText(error)}</div>}
      {loading ? <p className="sub" role="status">{t("users.loading")}</p> : (
        <div className="users-list">
          {users.map((user) => {
            const isSelf = user.id === currentUser.id;
            const isOwner = user.id === currentUser.workspaceOwnerId;
            return (
              <article className="users-card" key={user.id}>
                <div className="users-identity">
                  <strong>{user.displayName} {isSelf && <span className="sub">({t("users.you")})</span>}</strong>
                  <span className="sub users-email">{user.email}</span>
                </div>
                <div className="users-status">
                  <Chip state={user.role === "admin" ? "processing" : "idle"} label={t(user.role === "admin" ? "users.admin" : "users.user")} />
                  <Chip state={user.disabled ? "failed" : "idle"} label={t(user.disabled ? "users.disabled" : "users.active")} />
                </div>
                <div className="users-actions">
                  <button type="button" className="btn-ghost btn-sm" onClick={() => setEditor({ user })} aria-label={t("users.editNamed", { name: user.displayName })}>{t("common.edit")}</button>
                  {!isSelf && !isOwner && <button type="button" className="btn-ghost btn-sm danger-text" onClick={() => { setDeleteError(""); setDeleteTarget(user); }} aria-label={t("users.deleteNamed", { name: user.displayName })}>{t("common.delete")}</button>}
                </div>
              </article>
            );
          })}
        </div>
      )}
      {editor && <UserEditor user={editor.user} currentUser={currentUser} onClose={() => setEditor(null)} onSaved={() => { setEditor(null); void load(); }} />}
      {deleteTarget && <Modal open dismissable={!busy} onClose={() => { if (!busy) setDeleteTarget(null); }} labelledBy="delete-user-title">
        <h2 id="delete-user-title">{t("users.deleteNamed", { name: deleteTarget.displayName })}</h2>
        <p className="lead">{t("users.deleteLead")}</p>
        <ErrorMsg text={deleteError} />
        <div className="actions">
          <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void remove()}>{t(busy ? "common.deleting" : "common.delete")}</button>
          <button type="button" className="btn-ghost" disabled={busy} onClick={() => setDeleteTarget(null)}>{t("common.cancel")}</button>
        </div>
      </Modal>}
    </div>
  );
}

function UserEditor({ user, currentUser, onClose, onSaved }: {
  user: DashboardUser | null; currentUser: OwnerUser; onClose: () => void; onSaved: () => void;
}) {
  const { t } = useLang();
  const [email, setEmail] = useState(user?.email ?? "");
  const [name, setName] = useState(user?.displayName ?? "");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<"admin" | "user">(user?.role ?? "user");
  const [disabled, setDisabled] = useState(user?.disabled ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const accessProtected = Boolean(user && (user.id === currentUser.id || user.id === currentUser.workspaceOwnerId));

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    if (!name.trim() || name.trim().length > 100) { setError(t("users.errName")); return; }
    if ((!user || password) && (password.length < 8 || password.length > 256)) { setError(t("users.errPassword")); return; }
    setSaving(true);
    setError("");
    const err = user
      ? await updateDashboardUser(user.id, { displayName: name.trim(), ...(accessProtected ? {} : { role, disabled }), ...(password ? { password } : {}) })
      : await createDashboardUser({ email: email.trim(), displayName: name.trim(), password, role });
    setSaving(false);
    if (err) { setError(USER_ERROR_KEYS[err] ? t(USER_ERROR_KEYS[err]) : t("common.errorPrefix", { err })); return; }
    toast(t(user ? "users.saved" : "users.created"));
    onSaved();
  }

  return <Modal open dismissable={!saving} onClose={() => { if (!saving) onClose(); }} labelledBy="user-editor-title">
    <form onSubmit={(event) => void submit(event)}>
      <h2 id="user-editor-title">{t(user ? "users.edit" : "users.add")}</h2>
      <label htmlFor="dashboard-user-name">{t("users.name")}</label>
      <input id="dashboard-user-name" value={name} required maxLength={100} autoComplete="off" onChange={(event) => setName(event.target.value)} />
      <label htmlFor="dashboard-user-email">{t("login.emailLabel")}</label>
      <input id="dashboard-user-email" type="email" value={email} required maxLength={254} readOnly={Boolean(user)} autoComplete="off" onChange={(event) => setEmail(event.target.value)} />
      <label htmlFor="dashboard-user-role">{t("users.role")}</label>
      <select id="dashboard-user-role" value={role} disabled={accessProtected} onChange={(event) => setRole(event.target.value as "admin" | "user")}>
        <option value="user">{t("users.user")}</option><option value="admin">{t("users.admin")}</option>
      </select>
      <p className="sub users-role-help">{t(role === "admin" ? "users.adminHelp" : "users.userHelp")}</p>
      <label htmlFor="dashboard-user-password">{t(user ? "users.resetPassword" : "login.passwordLabel")}</label>
      <input id="dashboard-user-password" type="password" value={password} required={!user} minLength={password ? 8 : undefined} maxLength={256} autoComplete="new-password" onChange={(event) => setPassword(event.target.value)} />
      <p className="sub users-role-help">{t(user ? "users.passwordOptional" : "users.passwordHelp")}</p>
      {user && <label className="users-check" htmlFor="dashboard-user-disabled"><input id="dashboard-user-disabled" type="checkbox" checked={disabled} disabled={accessProtected} onChange={(event) => setDisabled(event.target.checked)} /><span>{t("users.disableAccess")}</span></label>}
      <ErrorMsg text={error} />
      <div className="actions">
        <button type="submit" className="btn" disabled={saving}>{t(saving ? "common.saving" : "common.save")}</button>
        <button type="button" className="btn-ghost" disabled={saving} onClick={onClose}>{t("common.cancel")}</button>
      </div>
    </form>
  </Modal>;
}
