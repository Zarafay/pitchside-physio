import { useEffect, useRef, useState } from "react";
export const staffPermissions = [
  {
    key: "support",
    title: "Support",
    description: "Enquiries and support conversations",
  },
  {
    key: "verification",
    title: "Verification",
    description: "Credential review, private evidence and information requests",
  },
  {key:"finance",title:"Finance",description:"Payment review, refunds, payout reconciliation and financial ledger"},
] as const;
export type StaffPermission = (typeof staffPermissions)[number]["key"];
export function changedStaffPermissions(
  current: StaffPermission[],
  permission: StaffPermission,
  enabled: boolean,
) {
  return [
    ...new Set(
      enabled
        ? [...current, permission]
        : current.filter((x) => x !== permission),
    ),
  ].sort();
}
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function useStaffAccess(request: Request, id: string) {
  const [data, setData] = useState<any>(null),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [version, setVersion] = useState(0);
  const live = useRef(true),
    locked = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    let active = true;
    setData(null);
    setError("");
    request("/v1/admin/staff/" + id)
      .then((x) => {
        if (active) setData(x);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [request, id, version]);
  async function save(permission: StaffPermission, enabled: boolean) {
    if (locked.current || !data) return;
    locked.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const permissions = changedStaffPermissions(
        data.permissions,
        permission,
        enabled,
      );
      await request("/v1/admin/staff/" + id, "POST", {
        expected_revision: data.revision,
        permissions,
        reason: !permissions.length
          ? "access_removed"
          : data.permissions.length
            ? "role_change"
            : "role_assignment",
      });
      if (live.current) {
        setNotice(
          "Staff access updated. The change is audited and the account receives a security notification.",
        );
        setVersion((x) => x + 1);
      }
    } catch (e: any) {
      if (live.current) setError(e.message);
    } finally {
      locked.current = false;
      if (live.current) setBusy(false);
    }
  }
  return {
    data,
    error,
    notice,
    busy,
    save,
    refresh: () => setVersion((x) => x + 1),
  };
}
