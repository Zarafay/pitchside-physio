import {
  SessionController,
  SessionChangedError,
} from "./session-controller.ts";

type Transport = typeof fetch;
type Request = (path: string, method?: string, data?: unknown) => Promise<any>;
const errorWithStatus = (message: string, status: number) =>
  Object.assign(new Error(message), { status });

export function createSessionClient(
  controller: SessionController,
  api: string,
  transport: Transport = fetch,
  timeoutMs = 20000,
) {
  let refreshFlight: { generation: number; work: Promise<void> } | null = null;

  async function send(
    path: string,
    method: string,
    data: unknown,
    token?: string,
  ) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const response = await transport(api + path, {
        method,
        // React Native XMLHttpRequest enables cookies by default. Authentication
        // here is exclusively the explicit token, including after local logout.
        credentials: "omit",
        signal: abort.signal,
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      });
      let body: any;
      try {
        // Private attachments use this same refresh/session-generation guard.
        // Error bodies remain JSON, including a revoked or expired session.
        body =
          response.ok &&
          ["application/octet-stream", "text/csv"].includes(
            response.headers.get("content-type")?.split(";")[0] || "",
          )
            ? await response.arrayBuffer()
            : await response.json();
      } catch {
        throw errorWithStatus(
          "The server response could not be read. Please try again.",
          response.status,
        );
      }
      return { response, body };
    } catch (error) {
      if (abort.signal.aborted)
        throw new Error(
          "The request timed out. Check its status before trying again.",
        );
      if (error instanceof Error && "status" in error) throw error;
      throw new Error(
        "Could not connect. Check your connection and try again.",
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async function refresh(generation: number, failedToken: string) {
    controller.assertGeneration(generation);
    // A different request may already have rotated this token.
    if (controller.getSnapshot().session?.access_token !== failedToken) return;
    if (refreshFlight?.generation === generation) return refreshFlight.work;
    const session = controller.getSnapshot().session!;
    const work = (async () => {
      const { response, body } = await send("/auth/refresh", "POST", {
        refresh_token: session.refresh_token,
        native: true,
      });
      controller.assertGeneration(generation);
      if (!response.ok) {
        // A temporary outage/rate limit must not discard working credentials.
        if (response.status === 401 || response.status === 403) {
          await controller.clearIfCurrent(generation);
          if (controller.getSnapshot().generation === generation + 1)
            controller.setNotice("Your session ended. Please sign in again.");
        }
        throw errorWithStatus(
          body?.error || "Could not refresh your session. Please try again.",
          response.status,
        );
      }
      await controller.replaceRefreshed(body.session, generation);
    })();
    const flight = { generation, work };
    refreshFlight = flight;
    try {
      await work;
    } finally {
      if (refreshFlight === flight) refreshFlight = null;
    }
  }

  const request: Request = async (path, method = "GET", data) => {
    const snapshot = controller.getSnapshot();
    if (!snapshot.restored || snapshot.storageIssue)
      throw new Error("Secure storage must be ready before continuing.");
    const { generation } = snapshot;
    let result = await send(path, method, data, snapshot.session?.access_token);
    controller.assertGeneration(generation);
    if (
      result.response.status === 401 &&
      snapshot.session &&
      (path.startsWith("/v1/") || path.startsWith("/auth/mfa/"))
    ) {
      await refresh(generation, snapshot.session.access_token);
      controller.assertGeneration(generation);
      result = await send(
        path,
        method,
        data,
        controller.getSnapshot().session?.access_token,
      );
      controller.assertGeneration(generation);
    }
    // Refresh can succeed while application access has been revoked. A
    // forbidden /me response is an account-level denial; ordinary action-level
    // 403s (for example a finance user opening a manager action) are not logout.
    if (
      snapshot.session &&
      (result.response.status === 401 ||
        (path === "/v1/me" && result.response.status === 403)) &&
      path.startsWith("/v1/")
    ) {
      await controller.clearIfCurrent(generation);
      if (controller.getSnapshot().generation === generation + 1)
        controller.setNotice("Your session ended. Please sign in again.");
    }
    if (!result.response.ok)
      throw errorWithStatus(
        result.body?.error || "Request failed. Please try again.",
        result.response.status,
      );
    return result.body;
  };

  const signOut = async () => {
    const snapshot = controller.getSnapshot();
    // Clear screen state at once; a slow network must not keep private UI open.
    const cleared = controller.persist(null).then(
      () => null,
      (error: unknown) => error,
    );
    const generation = controller.getSnapshot().generation;
    let remoteConfirmed = !snapshot.session;
    try {
      if (snapshot.session) {
        const result = await send(
          "/auth/logout",
          "POST",
          {},
          snapshot.session.access_token,
        );
        remoteConfirmed = result.response.ok;
      }
    } catch {
      /* Local sign-out still applies if the network is unavailable. */
    }
    // The storage rejection was observed immediately, even while offline.
    const storageError = await cleared;
    if (storageError) throw storageError;
    if (controller.getSnapshot().generation !== generation)
      throw new SessionChangedError();
    if (!remoteConfirmed)
      controller.setNotice(
        "Signed out on this device. Server sign-out could not be confirmed; the previous session may remain active until it expires.",
      );
  };
  return { request, signOut };
}
