import { useEffect, useRef, useState } from "react";
import type { MapPoint } from "./travel.ts";

type Match = MapPoint & { label: string };
type Request = (
  path: string,
  method: string,
  body: unknown,
) => Promise<Match[]>;
export function useVenueSearch(
  request: Request,
  onChange: (point: MapPoint | null) => void,
) {
  const sequence = useRef(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [matches, setMatches] = useState<Match[]>([]);
  useEffect(
    () => () => {
      sequence.current++;
    },
    [],
  );

  function reset() {
    sequence.current++;
    setBusy(false);
    setMessage("");
    setMatches([]);
  }
  function choose(match: Match) {
    onChange(match);
    setMessage("Pinned " + match.label);
  }
  async function search(venue: string, county: string) {
    reset();
    const id = sequence.current;
    setBusy(true);
    try {
      const results = await request("/v1/venues/search", "POST", {
        venue,
        county,
      });
      if (id !== sequence.current) return;
      if (!results.length) {
        setMessage(
          "No match found. Check the Eircode, try a fuller address or choose a point on the map.",
        );
        return;
      }
      choose(results[0]);
      setMatches(results);
    } catch (e) {
      if (id === sequence.current) setMessage((e as Error).message);
    } finally {
      if (id === sequence.current) setBusy(false);
    }
  }
  return { busy, message, matches, search, choose, reset };
}
