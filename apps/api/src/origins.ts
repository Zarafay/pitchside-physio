import { httpsOrigin } from "@pitchside/contracts/https-origin";

const devOrigins = [
  "http://localhost:3008",
  "http://127.0.0.1:3008",
  "http://localhost:8081",
  "http://127.0.0.1:8081",
  "http://localhost:8088",
  "http://127.0.0.1:8088",
];

export function resolveOrigins(mode?: string, configured?: string) {
  if (mode === "production") {
    const web = httpsOrigin(configured || "", "WEB_ORIGIN");
    return { web, browsers: [web], redirects: [web], secure: true };
  }
  if (configured || (mode && mode !== "local" && mode !== "test"))
    throw new Error("WEB_ORIGIN is reserved for the production API and workers.");
  return {
    web: devOrigins[0],
    browsers: devOrigins,
    redirects: devOrigins.slice(0, 2),
    secure: false,
  };
}

// The API and worker import modules before the local DB loads dotenv.
export const origins = () =>
  process.env.VERCEL === "1" && process.env.APP_ENV === "staging"
    ? resolveOrigins("production", process.env.APP_URL)
    : resolveOrigins(process.env.APP_ENV, process.env.WEB_ORIGIN);

export function webLink(path: string) {
  if (!/^\/(?![\\/])/.test(path) || /[\x00-\x20\\]/.test(path))
    throw Error("Expected an application path");
  return origins().web + path;
}

export function authRedirect(target?: string) {
  const { web, redirects } = origins();
  const url = new URL(target || web);
  if (
    url.username ||
    url.password ||
    (!redirects.includes(url.origin) &&
      !(url.protocol === "pitchside:" && url.host === "auth" && url.pathname === "/callback"))
  ) throw Error("Invalid Auth email destination");
  return url.toString();
}

export function conversationOrigin(origin: string | undefined) {
  if (origin === undefined) return "native";
  return origins().browsers.includes(origin) ? origin : null;
}
