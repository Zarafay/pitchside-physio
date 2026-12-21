"use client";
import { createContext, useContext, useEffect, useState } from "react";
import {
  contentDefaults,
  contentImageURL,
} from "@pitchside/contracts/site-content";
const ContentContext = createContext(contentDefaults);
const DraftContext = createContext(false);
export function PublishedContentProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [values, setValues] = useState(contentDefaults),
    [draft, setDraft] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    const refresh = () => {
      const preview =
        new URLSearchParams(window.location.search).get("contentPreview") ===
        "1";
      return fetch(preview ? "/api/v1/admin/content" : "/api/v1/content")
        .then((r) => {
          if (!r.ok)
            throw new Error("Draft preview requires an administrator session.");
          return r.json();
        })
        .then((data) => {
          if (active) {
            setValues(
              preview ? { ...contentDefaults, ...data.draft } : data.values,
            );
            setDraft(preview);
            setError("");
          }
        })
        .catch((e) => {
          if (active && preview) {
            setValues(contentDefaults);
            setDraft(false);
            setError(e.message);
          }
        });
    };
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
    };
  }, []);
  return (
    <DraftContext.Provider value={draft}>
      <ContentContext.Provider value={values}>
        {draft && (
          <div role="status" className="admin-draft-preview-banner">
            Private draft preview · changes are not published
          </div>
        )}
        {error && (
          <div role="alert" className="admin-draft-preview-banner">
            {error}
          </div>
        )}
        {children}
      </ContentContext.Provider>
    </DraftContext.Provider>
  );
}
export function usePublishedContent() {
  const values = useContext(ContentContext),
    draft = useContext(DraftContext);
  return {
    text: (key: string) => values[key] ?? contentDefaults[key] ?? "",
    image: (key: string, fallback: string) =>
      contentImageURL(
        values[key] ?? contentDefaults[key] ?? "",
        "/api",
        draft,
      ) || fallback,
  };
}
