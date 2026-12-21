"use client";
import {
  useStaffAccess,
  staffPermissions,
} from "@pitchside/contracts/use-staff-access";
export function StaffAccess({
  request,
  id,
}: {
  request: (path: string, method?: string, body?: any) => Promise<any>;
  id: string;
}) {
  const v = useStaffAccess(request, id);
  return (
    <section className="panel padded stack" aria-label="Staff workspace access">
      <h3>Staff workspace access</h3>
      <p>
        Grant each department separately. Full administrator access is excluded.
        Authenticator verification is required.
      </p>
      {v.error && <p role="alert">{v.error}</p>}
      {v.notice && <p role="status">{v.notice}</p>}
      {!v.data && !v.error && <p role="status">Loading access…</p>}
      {v.data &&
        staffPermissions.map((permission) => (
          <div key={permission.key} className="stack">
            <strong>{permission.title}</strong>
            <p>
              {permission.description}.{" "}
              {v.data.permissions.includes(permission.key)
                ? "Enabled"
                : "Not enabled"}
              .
            </p>
            <button
              className="button"
              disabled={
                v.busy ||
                v.data.is_admin ||
                v.data.account_state !== "active" ||
                v.data.verification_status === "suspended"
              }
              onClick={() =>
                void v.save(
                  permission.key,
                  !v.data.permissions.includes(permission.key),
                )
              }
            >
              {v.data.permissions.includes(permission.key) ? "Remove" : "Grant"}{" "}
              {permission.key} access
            </button>
          </div>
        ))}
      <button
        className="button secondary"
        disabled={v.busy}
        onClick={v.refresh}
      >
        Reload access
      </button>
    </section>
  );
}
