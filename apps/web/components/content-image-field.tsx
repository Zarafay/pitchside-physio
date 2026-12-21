"use client";
import { useEffect, useState } from "react";
import { contentImageURL } from "@pitchside/contracts/site-content";
export function ContentImageField({
  label,
  value,
  onChange,
  api,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  api: (path: string, method?: string, body?: any) => Promise<any>;
}) {
  const [media, setMedia] = useState<any[]>([]),
    [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(false),
    [error, setError] = useState(""),
    [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    setError("");
    api("/v1/admin/content/media")
      .then((v) => {
        if (active) setMedia(v);
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, api]);
  async function upload(file: File) {
    if (file.size > 4 * 1024 * 1024) {
      setError("Choose a JPEG, PNG or WebP image up to 4 MB.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const content = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(",")[1]);
        reader.onerror = () => reject(new Error("Image could not be read"));
        reader.readAsDataURL(file);
      });
      const image = await api("/v1/admin/content/media", "POST", {
        label: file.name.slice(0, 120),
        mime: file.type,
        content,
      });
      onChange("media:" + image.id);
      setMedia((items) => [image, ...items]);
      setOpen(false);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="stack admin-media-field">
      <label>
        {label}
        <input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="Upload an image or paste a Cloudinary URL"
          disabled={busy}
        />
      </label>
      {value && (
        <img
          className="admin-content-image"
          src={contentImageURL(value, "/api", true)}
          alt={label + " preview"}
        />
      )}
      <div className="row wrap">
        <input
          className="admin-file-input"
          aria-label={"Upload " + label}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          disabled={busy}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void upload(f);
            e.target.value = "";
          }}
        />
        {busy && <span role="status">Uploading…</span>}
        <button
          className="button secondary small-button"
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
        >
          {open ? "Close library" : "Choose from library"}
        </button>
      </div>
      <small>
        JPEG, PNG or WebP · up to 4 MB. Uploads stay local; draft images remain
        private until the content is published.
      </small>
      {error && (
        <p role="alert" className="error-box">
          {error}
        </p>
      )}
      {open && (
        <div className="admin-media-grid" aria-label="Image library">
          {loading && <p role="status">Loading images…</p>}
          {!loading && !error && media.length === 0 && (
            <p>No uploaded images yet.</p>
          )}
          {media.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                onChange("media:" + item.id);
                setOpen(false);
              }}
            >
              <img
                src={contentImageURL("media:" + item.id, "/api", true)}
                alt=""
              />
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
