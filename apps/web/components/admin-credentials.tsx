"use client";
import { AdminStudents } from "./admin-students";
import Link from "next/link";
import { AdminFilterContent } from "./admin-shell";
import { CredentialInformation } from "./credential-information";
import { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";

type Props = {
  request: (path: string, method?: string, body?: any) => Promise<any>;
  notify: (message: string) => void;
  onChange: () => Promise<void>;
  workspacePath?: string;
};
const filters = [
  ["pending", "Awaiting review"],
  ["expiring", "Expiring soon"],
  ["expired", "Expired"],
  ["failed", "Safety check issues"],
  ["rejected", "Rejected"],
  ["needs_information", "Awaiting information"],
  ["all", "All documents"],
];
const label = (s: string) => s.replaceAll("_", " ");
function DocumentCredentials({
  request,
  notify,
  onChange,
  workspacePath = "/admin",
}: Props) {
  const search = useSearchParams(),
    router = useRouter();
  const filter = filters.some(([key]) => key === search.get("filter"))
    ? search.get("filter")!
    : "pending";
  const page = Math.min(10000, Math.max(1, Number(search.get("page")) || 1));
  const q = search.get("q") || "";
  const account = search.get("account") || "";
  const path = `/v1/admin/credentials?${new URLSearchParams({ filter, page: String(page), q, ...(account ? { account } : {}) })}`;
  const [result, setResult] = useState<any>(null),
    [error, setError] = useState(""),
    [revision, setRevision] = useState(0),
    [busy, setBusy] = useState<string | null>(null),
    [notes, setNotes] = useState<Record<string, string>>({});
  useEffect(() => {
    let active = true;
    request(path)
      .then((data) => {
        if (!active) return;
        const lastPage = Math.max(1, Math.ceil(data.total / data.page_size));
        if (page > lastPage) {
          router.replace(
            `${workspacePath}?${new URLSearchParams({ tab: "credentials", filter, q, page: String(lastPage), ...(account ? { account } : {}) })}`,
          );
          return;
        }
        setResult({ path, data });
      })
      .catch((e) => {
        if (active) setResult({ path, error: e.message });
      });
    return () => {
      active = false;
    };
  }, [
    path,
    revision,
    request,
    page,
    filter,
    q,
    router,
    account,
    workspacePath,
  ]);
  useEffect(() => {
    const timer = setInterval(() => setRevision((x) => x + 1), 15000);
    return () => clearInterval(timer);
  }, []);
  const data = result?.path === path ? result.data : null;
  function navigate(values: { filter: string; q: string; page: number }) {
    router.replace(
      `${workspacePath}?${new URLSearchParams({ tab: "credentials", filter: values.filter, q: values.q, page: String(values.page), ...(account ? { account } : {}) })}`,
    );
  }
  async function act(
    id: string,
    status: "approved" | "rejected" | "rescan" | "information",
  ) {
    if (busy) return;
    setBusy(id);
    setError("");
    try {
      await request(
        `/v1/admin/credentials/${id}${status === "rescan" ? "/rescan" : status === "information" ? "/information" : ""}`,
        "POST",
        status === "rescan"
          ? { reason: notes[id] || "" }
          : status === "information"
            ? {
                version: data.items.find((c: any) => c.id === id)
                  .review_version,
                question: notes[id] || "",
              }
            : {
                status,
                note: notes[id] || "",
                version: data.items.find((c: any) => c.id === id)
                  .review_version,
              },
      );
      setRevision((x) => x + 1);
      await onChange();
      notify(
        status === "rescan"
          ? "Safety check queued. Refresh to see the result."
          : "Review saved and audit recorded.",
      );
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  }
  return (
    <section aria-label="Credential review queue" className="stack">
      <AdminFilterContent
        onClear={() => navigate({ filter: "pending", q: "", page: 1 })}
      >
        <form
          key={`${filter}:${q}`}
          className="panel padded stack"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            navigate({
              filter: String(f.get("filter")),
              q: String(f.get("q") || "").trim(),
              page: 1,
            });
          }}
        >
          <div className="form-grid">
            <label className="field">
              <span>Search documents</span>
              <input
                name="q"
                defaultValue={q}
                maxLength={160}
                placeholder="Practitioner, document or profession"
              />
            </label>
            <label className="field">
              <span>Review queue</span>
              <select name="filter" defaultValue={filter}>
                {filters.map(([value, title]) => (
                  <option key={value} value={value}>
                    {title}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="row gap">
            <button className="button" type="submit">
              Apply filters
            </button>
            <button
              className="button secondary"
              type="button"
              disabled={!!busy}
              onClick={() => setRevision((x) => x + 1)}
            >
              Refresh documents
            </button>
          </div>
        </form>
      </AdminFilterContent>
      {(error || (result?.path === path && result.error)) && (
        <p role="alert" className="notice">
          {error || result.error}
        </p>
      )}
      {!data && !result?.error ? (
        <p role="status">Loading documents…</p>
      ) : (
        data && (
          <>
            <p>
              {data.total} matching{" "}
              {data.total === 1 ? "document" : "documents"} · Page {data.page}{" "}
              of {Math.max(1, Math.ceil(data.total / data.page_size))}
            </p>
            <div className="panel padded">
              {data.items.length === 0 ? (
                <p>No documents match this queue.</p>
              ) : (
                data.items.map((c: any) => (
                  <article className="admin-item" key={c.id}>
                    <div className="row between">
                      <div>
                        <h3>
                          {c.full_name} · {c.label}
                        </h3>
                        <p>
                          {label(c.kind)} · {c.profession}
                        </p>
                      </div>
                      <span className="badge">{label(c.status)}</span>
                    </div>
                    <p>
                      {c.expires_at
                        ? `Valid through ${c.expires_at} (Europe/Dublin). ${c.days_remaining < 0 ? "Expired." : c.days_remaining === 0 ? "Expires today." : `${c.days_remaining} days remaining.`}`
                        : "No expiry date recorded."}
                      {c.has_replacement
                        ? " Approved replacement evidence is available."
                        : ""}
                    </p>
                    {c.storage_path && c.scan_status === "clean" ? (
                      <a
                        className="text-link"
                        href={`/api/v1/credentials/${c.id}/document`}
                      >
                        Download private document
                      </a>
                    ) : (
                      <p className="small muted">
                        {!c.storage_path
                          ? "Synthetic credential; no file attached."
                          : c.scan_status === "blocked"
                            ? "This file was blocked. Request a replacement; this result cannot be overridden."
                            : `Safety check: ${label(c.scan_status)}. Download and approval remain unavailable.`}
                      </p>
                    )}
                    <CredentialInformation
                      credential={c}
                      request={request}
                      onChange={onChange}
                    />
                    {c.can_review === false && (
                      <p>Another verifier must review your own evidence.</p>
                    )}
                    <label className="field">
                      <span>Review note or information request</span>
                      <input
                        value={notes[c.id] || ""}
                        maxLength={2000}
                        onChange={(e) =>
                          setNotes({ ...notes, [c.id]: e.target.value })
                        }
                        placeholder="Evidence checked and reason"
                      />
                    </label>
                    <div className="row gap wrap">
                      <button
                        className="button small-button"
                        disabled={
                          !!busy ||
                          c.can_review === false ||
                          c.status === "approved" ||
                          c.status === "needs_information" ||
                          (c.expires_at && c.days_remaining < 0) ||
                          !c.scan_cleared
                        }
                        onClick={() => act(c.id, "approved")}
                      >
                        Approve
                      </button>
                      <button
                        className="button secondary small-button"
                        disabled={
                          !!busy ||
                          c.can_review === false ||
                          c.status === "rejected"
                        }
                        onClick={() => act(c.id, "rejected")}
                      >
                        Reject document
                      </button>
                      <button
                        className="button secondary small-button"
                        disabled={
                          !!busy ||
                          c.can_review === false ||
                          !["pending", "rejected"].includes(c.status)
                        }
                        onClick={() => act(c.id, "information")}
                      >
                        Request information
                      </button>
                      {c.scan_status === "failed" && (
                        <button
                          className="button secondary small-button"
                          disabled={!!busy || c.can_review === false}
                          onClick={() => act(c.id, "rescan")}
                        >
                          Retry safety check
                        </button>
                      )}
                    </div>
                  </article>
                ))
              )}
            </div>
            <nav aria-label="Credential pages" className="row between">
              <button
                className="button secondary"
                disabled={page <= 1 || !!busy}
                onClick={() => navigate({ filter, q, page: page - 1 })}
              >
                Previous page
              </button>
              <button
                className="button secondary"
                disabled={page * data.page_size >= data.total || !!busy}
                onClick={() => navigate({ filter, q, page: page + 1 })}
              >
                Next page
              </button>
            </nav>
          </>
        )
      )}
    </section>
  );
}

export function AdminCredentials(props: Props) {
  const search = useSearchParams(),
    students = search.get("view") === "students",
    account = search.get("account") || "",
    path = props.workspacePath || "/admin";
  const href = (view: string) =>
    path +
    "?" +
    new URLSearchParams({
      tab: "credentials",
      ...(view ? { view } : {}),
      ...(account ? { account } : {}),
    });
  return (
    <div className="stack">
      <nav className="row gap wrap" aria-label="Verification sections">
        <Link
          className={"button " + (students ? "secondary" : "")}
          aria-current={!students ? "page" : undefined}
          href={href("")}
        >
          Documents
        </Link>
        <Link
          className={"button " + (!students ? "secondary" : "")}
          aria-current={students ? "page" : undefined}
          href={href("students")}
        >
          Student information
        </Link>
        {account && (
          <Link
            className="text-link"
            href={
              path +
              "?" +
              new URLSearchParams({
                tab: "credentials",
                ...(students ? { view: "students" } : {}),
              })
            }
          >
            Show all accounts
          </Link>
        )}
      </nav>
      {students ? (
        <AdminStudents
          key={account}
          request={props.request}
          account={account}
          workspacePath={path}
        />
      ) : (
        <DocumentCredentials {...props} />
      )}
    </div>
  );
}
