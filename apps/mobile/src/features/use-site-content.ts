import { useEffect, useState } from "react";
import {
  contentDefaults,
  contentImageURL,
} from "@pitchside/contracts/site-content";
import { mobileApiURL } from "../api-url";
import { useForeground } from "../components/use-foreground";
export function useSiteContent() {
  const [values, setValues] = useState(contentDefaults);
  const foreground = useForeground();
  useEffect(() => {
    let active = true;
    fetch(mobileApiURL + "/v1/content")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (active && d?.values) setValues(d.values);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [foreground]);
  return (key: string) =>
    contentImageURL(values[key] ?? contentDefaults[key] ?? "", mobileApiURL);
}
