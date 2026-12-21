"use client";
import { useTravelPreferences } from "@pitchside/contracts/use-travel-preferences";
import { travelExplanation } from "@pitchside/contracts/travel";
import { MapPointPicker } from "./map-point-picker";
export function TravelPreferences({
  userId,
  request,
}: {
  userId: string;
  request: (p: string, m?: string, b?: any) => Promise<any>;
}) {
  const e = useTravelPreferences(userId, request);
  return (
    <form
      className="panel padded stack"
      style={{ alignSelf: "start" }}
      onSubmit={(event) => {
        event.preventDefault();
        void e.save();
      }}
    >
      <h2>Your travel area</h2>
      <p className="small muted">{travelExplanation}</p>
      <fieldset
        disabled={e.busy || !e.loaded}
        className="stack"
        style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
      >
        <label className="check-label">
          <input
            type="checkbox"
            checked={e.enabled}
            onChange={(x) => e.setEnabled(x.target.checked)}
          />
          Use a travel radius for job alerts
        </label>
        {e.enabled ? (
          <>
            <MapPointPicker
              value={e.point}
              onChange={e.setPoint}
              radius={Number(e.radius)}
              label="Private base location"
              disabled={e.busy}
            />
            <label className="field">
              Travel radius (km)
              <input
                type="number"
                min={1}
                max={500}
                step={1}
                value={e.radius}
                onChange={(x) => e.setRadius(x.target.value)}
                required
              />
            </label>
          </>
        ) : (
          <p className="small">
            County preferences apply. Saving with radius off removes your saved
            base location.
          </p>
        )}
        <button className="button" type="submit">
          {e.busy ? "Saving…" : "Save travel preferences"}
        </button>
      </fieldset>
      {e.busy && !e.loaded && <p role="status">Loading travel preferences…</p>}
      {e.error && (
        <div role="alert">
          <p>{e.error}</p>
          <button
            type="button"
            className="button secondary"
            disabled={e.busy}
            onClick={() => void e.reload()}
          >
            Reload travel preferences
          </button>
        </div>
      )}
      {e.success && <p role="status">{e.success}</p>}
    </form>
  );
}
