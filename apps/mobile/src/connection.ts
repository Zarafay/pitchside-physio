const vercelAPI = "https://pitchside-physio.vercel.app/api";

export function connection(platform: string, dev: boolean, override?: string) {
  const url =
    override?.trim().replace(/\/+$/, "") ||
    (dev || platform === "web"
      ? platform === "android"
        ? "http://10.0.2.2:4100/api"
        : "http://127.0.0.1:4100/api"
      : vercelAPI);
  if (
    url !== vercelAPI &&
    !(
      (dev || platform === "web") &&
      /^http:\/\/(?:localhost|127\.0\.0\.1|10\.0\.2\.2):\d+\/api$/.test(url)
    )
  )
    throw Error("Unsupported Pitchside API address");
  return {
    url,
    hosted: url === vercelAPI,
    socket: url.replace(/^http/, "ws") + "/live/conversation",
    sessionKey:
      url === vercelAPI ? "pitchside-session-vercel" : "pitchside-session",
    deviceKey:
      url === vercelAPI
        ? "pitchside-push-installation-vercel"
        : "pitchside-push-installation",
  };
}
