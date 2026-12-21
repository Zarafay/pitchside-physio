"use client";
import { useEffect, useState } from "react";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function ProfilePhoto({
  request,
  path = "/v1/me/photo",
  editable = false,
}: {
  request: Request;
  path?: string;
  editable?: boolean;
}) {
  const [photo, setPhoto] = useState<any>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setPhoto(null);
    setError("");
    request(path)
      .then((d) => {
        if (active) setPhoto(d.photo);
      })
      .catch(() => {
        if (active) setError("Photo unavailable.");
      });
    return () => {
      active = false;
    };
  }, [path, request]);
  async function upload(file?: File) {
    if (!file || busy) return;
    setBusy(true);
    setError("");
    try {
      if (file.size > 4 * 1024 * 1024)
        throw new Error("Photos must be 4 MB or smaller.");
      const content = await new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result).split(",")[1]);
        r.onerror = () => reject(new Error("Cannot read this photo."));
        r.readAsDataURL(file);
      });
      await request("/v1/me/photo", "POST", { content, mime: file.type });
      setPhoto((await request(path)).photo);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  if (!editable && !photo && !error) return null;
  return (
    <section
      className={editable ? "panel padded stack" : "stack"}
      aria-label="Profile photo"
    >
      {photo && (
        <img
          alt="Profile photo"
          src={`data:${photo.mime};base64,${photo.content}`}
          width={96}
          height={96}
          style={{ borderRadius: "50%", objectFit: "cover" }}
        />
      )}
      {editable && (
        <>
          <h2>Profile photo</h2>
          <p className="small muted">
            Optional. Hidden from fixture requesters until payment confirms the
            booking. Clubs reviewing your ongoing-role application can see it.
          </p>
          <label>
            Choose profile photo
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp"
              disabled={busy}
              onChange={(e) => {
                void upload(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
          </label>
          <p className="small muted">Still JPEG, PNG or WebP · up to 4 MB</p>
          {photo && (
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError("");
                try {
                  await request("/v1/me/photo/remove", "POST", {});
                  setPhoto(null);
                } catch (e: any) {
                  setError(e.message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              Remove photo
            </button>
          )}
          {busy && <p role="status">Checking and saving photo…</p>}
        </>
      )}
      {!!error && <p role="alert">{error}</p>}
    </section>
  );
}
