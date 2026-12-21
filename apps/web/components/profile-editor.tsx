"use client";
import { profileCounties, profileSports } from "@pitchside/contracts/profile";
import { useProfileEditor } from "@pitchside/contracts/use-profile-editor";
export function ProfileEditor({
  me,
  request,
  onSaved,
}: {
  me: any;
  request: (path: string, method?: string, body?: any) => Promise<any>;
  onSaved: (profile: any) => void | Promise<void>;
}) {
  const e = useProfileEditor(me, request, onSaved),
    d = e.draft;
  const choices = (key: "sports" | "preferred_counties", options: string[]) => (
    <div className="checkbox-grid">
      {[...new Set([...options, ...d[key]])].map((value) => (
        <label className="check-label" key={value}>
          <input
            type="checkbox"
            checked={d[key].includes(value)}
            onChange={() => e.toggle(key, value)}
          />
          {value}
        </label>
      ))}
    </div>
  );
  return (
    <form
      className="panel padded stack"
      onSubmit={(event) => {
        event.preventDefault();
        void e.save();
      }}
    >
      <h2>
        {me.is_practitioner ? "Your professional profile" : "Your profile"}
      </h2>
      <fieldset
        disabled={e.busy}
        style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
        className="stack"
      >
        <label className="field">
          Full name
          <input
            required
            minLength={2}
            maxLength={100}
            autoComplete="name"
            value={d.full_name}
            onChange={(x) => e.field("full_name", x.target.value)}
          />
        </label>
        <label className="field">
          Home county
          <select
            value={d.county}
            onChange={(x) => e.field("county", x.target.value)}
          >
            {[...new Set([d.county, ...profileCounties])].map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
        {me.is_practitioner && (
          <label className="field">
            Years of experience
            <input
              type="number"
              min={0}
              max={70}
              step={1}
              required
              value={d.experience_years}
              onChange={(x) => e.field("experience_years", x.target.value)}
            />
          </label>
        )}
        <label className="field">
          About you
          <textarea
            rows={5}
            maxLength={2000}
            value={d.bio}
            onChange={(x) => e.field("bio", x.target.value)}
          />
        </label>
        {me.is_practitioner && (
          <>
            <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
              <legend>Sports you cover</legend>
              {choices("sports", profileSports)}
              <p className="small muted">
                Job alerts use your selected sports.
              </p>
            </fieldset>
            <div className="stack">
              <h3>Work preferences</h3>
              <p className="small muted">These preferences are private.</p>
              <details>
                <summary>
                  Preferred counties ·{" "}
                  {d.preferred_counties.length
                    ? `${d.preferred_counties.length} selected`
                    : "Any county"}
                </summary>
                <p className="small muted">
                  Choose where you want job alerts. Leave all unchecked for any
                  county.
                </p>
                {choices("preferred_counties", profileCounties)}
                {!!d.preferred_counties.length && (
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => e.field("preferred_counties", [])}
                  >
                    Use any county
                  </button>
                )}
              </details>
              {!!d.preferred_counties.length && (
                <p className="small">{d.preferred_counties.join(" · ")}</p>
              )}
              <label className="field">
                Preferred minimum fixture fee (€)
                <input
                  type="number"
                  min={0}
                  max={100000}
                  step="0.01"
                  placeholder="No preference"
                  value={d.minimum_fee}
                  onChange={(x) => e.field("minimum_fee", x.target.value)}
                />
              </label>
              <p className="small muted">
                A private guide when you write a quote. It does not hide jobs or
                set your price. Leave blank for no preference.
              </p>
            </div>
          </>
        )}
        <button type="submit" className="button">
          {e.busy ? "Saving…" : "Save profile"}
        </button>
      </fieldset>
      {e.error && (
        <div role="alert">
          <p>{e.error}</p>
          <button
            type="button"
            className="button secondary"
            disabled={e.busy}
            onClick={() => void e.reload()}
          >
            Reload latest profile
          </button>
        </div>
      )}
      {e.success && <p role="status">{e.success}</p>}
    </form>
  );
}
