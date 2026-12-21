import { useEffect, useRef, useState } from "react";
import { profileDraft, profilePayload, type ProfileDraft } from "./profile.ts";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
// Render the editor with key={me.id}; never reuse one account's unsaved draft.
export function useProfileEditor(
  me: any,
  request: Request,
  onSaved: (profile: any) => void | Promise<void>,
) {
  const [draft, setDraft] = useState(() => profileDraft(me));
  const [revision, setRevision] = useState<number>(me.profile_revision);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [success, setSuccess] = useState("");
  const live = useRef(true),
    pending = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const field = <K extends keyof ProfileDraft>(
    key: K,
    value: ProfileDraft[K],
  ) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setSuccess("");
  };
  const toggle = (key: "sports" | "preferred_counties", value: string) => {
    setDraft((d) => ({
      ...d,
      [key]: d[key].includes(value)
        ? d[key].filter((x) => x !== value)
        : [...d[key], value],
    }));
    setSuccess("");
  };
  async function run(save: boolean) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setSuccess("");
    try {
      if (save)
        await request(
          "/v1/me",
          "PATCH",
          profilePayload(draft, me.id, revision),
        );
      const current = await request("/v1/me");
      if (!live.current) return;
      if (current.id !== me.id)
        throw Error("Your account changed. Reopen your profile.");
      setDraft(profileDraft(current));
      setRevision(current.profile_revision);
      await onSaved(current);
      if (live.current)
        setSuccess(save ? "Profile saved." : "Latest profile loaded.");
    } catch (e: any) {
      if (live.current)
        setError(e.message || "Profile could not be saved. Please try again.");
    } finally {
      pending.current = false;
      if (live.current) setBusy(false);
    }
  }
  return {
    draft,
    field,
    toggle,
    busy,
    error,
    success,
    save: () => run(true),
    reload: () => run(false),
  };
}
