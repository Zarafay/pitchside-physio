// An origin is public configuration. Reject userinfo, paths, query strings,
// fragments and loopback hosts before any value reaches the browser or mail.
export function httpsOrigin(raw: string, name: string) {
  const fail = () => new Error(`${name} requires an HTTPS domain without a path`);
  if (!/^https:\/\/[a-z0-9.-]+\/?$/i.test(raw)) throw fail();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw fail();
  }
  const labels = url.hostname.split(".");
  if (
    labels.length < 2 ||
    !/^[a-z]{2,}$/i.test(labels.at(-1)!) ||
    ["local", "localhost"].includes(labels.at(-1)!) ||
    labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  ) throw fail();
  return url.origin;
}
