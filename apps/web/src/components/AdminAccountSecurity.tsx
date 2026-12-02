import { FormEvent, useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import { apiRequest } from "../api/client";

export default function AdminAccountSecurity({
  required,
  onChanged,
}: {
  required: boolean;
  onChanged: () => void;
}) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [visiblePasswords, setVisiblePasswords] = useState({ current: false, next: false, confirmation: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (newPassword !== confirmation) {
      setError("New passwords do not match.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await apiRequest("/auth/password/change", {
        method: "POST",
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmation("");
      setVisiblePasswords({ current: false, next: false, confirmation: false });
      onChanged();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Could not change your password.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="admin-panel admin-account-security">
      <div className="admin-panel-heading">
        <h2>Change password</h2>
      </div>
      {required && (
        <p className="admin-quote-notice" role="status">
          Change your temporary password to continue.
        </p>
      )}
      {error && (
        <div className="admin-banner-error" role="alert">
          {error}
        </div>
      )}
      <form className="admin-form admin-account-security-form" onSubmit={submit}>
        <label>
          Current password
          <span className="admin-password-field">
            <input
              type={visiblePasswords.current ? "text" : "password"}
              autoComplete="current-password"
              required
              maxLength={100}
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
            />
            <button
              type="button"
              className="admin-password-toggle"
              aria-label={visiblePasswords.current ? "Hide current password" : "Show current password"}
              aria-pressed={visiblePasswords.current}
              onClick={() => setVisiblePasswords((visible) => ({ ...visible, current: !visible.current }))}
            >
              {visiblePasswords.current ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          </span>
        </label>
        <label>
          New password
          <span className="admin-password-field">
            <input
              type={visiblePasswords.next ? "text" : "password"}
              autoComplete="new-password"
              required
              minLength={12}
              maxLength={100}
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
            />
            <button
              type="button"
              className="admin-password-toggle"
              aria-label={visiblePasswords.next ? "Hide new password" : "Show new password"}
              aria-pressed={visiblePasswords.next}
              onClick={() => setVisiblePasswords((visible) => ({ ...visible, next: !visible.next }))}
            >
              {visiblePasswords.next ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          </span>
        </label>
        <label>
          Confirm new password
          <span className="admin-password-field">
            <input
              type={visiblePasswords.confirmation ? "text" : "password"}
              autoComplete="new-password"
              required
              minLength={12}
              maxLength={100}
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
            />
            <button
              type="button"
              className="admin-password-toggle"
              aria-label={visiblePasswords.confirmation ? "Hide password confirmation" : "Show password confirmation"}
              aria-pressed={visiblePasswords.confirmation}
              onClick={() => setVisiblePasswords((visible) => ({ ...visible, confirmation: !visible.confirmation }))}
            >
              {visiblePasswords.confirmation ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          </span>
        </label>
        <button className="admin-primary" disabled={busy}>
          {busy ? "Changing..." : "Change password"}
        </button>
      </form>
    </section>
  );
}
