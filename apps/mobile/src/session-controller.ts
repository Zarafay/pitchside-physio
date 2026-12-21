export type Session = { access_token: string; refresh_token: string };
export type SessionStorage = {
  read(): Promise<string | null>;
  write(value: string): Promise<void>;
  remove(): Promise<void>;
};
type Snapshot = {
  session: Session | null;
  generation: number;
  dataRevision: number;
  restored: boolean;
  storageIssue: "restore" | "clear" | null;
  notice: string;
};

export class SessionChangedError extends Error {
  constructor() {
    super("Your session changed. Please try again.");
  }
}

// Project only the two credentials. Never retain user metadata or trust a
// decoded JWT as proof of identity; /v1/me remains the authority.
export function parseSession(value: unknown): Session {
  if (!value || typeof value !== "object")
    throw new Error("Invalid sign-in response. Please sign in again.");
  const candidate = value as Partial<Session>;
  for (const key of ["access_token", "refresh_token"] as const)
    if (
      typeof candidate[key] !== "string" ||
      !candidate[key]!.trim() ||
      candidate[key]!.length > 32768
    )
      throw new Error("Invalid sign-in response. Please sign in again.");
  return {
    access_token: candidate.access_token!,
    refresh_token: candidate.refresh_token!,
  };
}

export class SessionController {
  private state: Snapshot = {
    session: null,
    generation: 0,
    dataRevision: 0,
    restored: false,
    storageIssue: null,
    notice: "",
  };
  private listeners = new Set<() => void>();
  private storageTail: Promise<unknown> = Promise.resolve();
  private restoreFlight: Promise<void> | null = null;
  constructor(private storage: SessionStorage | null) {}
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(change: Partial<Snapshot>) {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const work = this.storageTail.then(operation);
    this.storageTail = work.catch(() => {});
    return work;
  }
  assertGeneration(generation: number) {
    if (this.state.generation !== generation) throw new SessionChangedError();
  }
  setNotice = (notice: string) => this.publish({ notice });

  isCurrentSession = (generation: number) =>
    this.state.generation === generation &&
    this.state.restored &&
    !this.state.storageIssue &&
    !!this.state.session;

  invalidateData = (generation: number) => {
    if (!this.isCurrentSession(generation)) return;
    this.publish({ dataRevision: this.state.dataRevision + 1 });
  };

  restore = (): Promise<void> => {
    if (this.restoreFlight) return this.restoreFlight;
    const generation = this.state.generation;
    const work = this.serial(async () => {
      try {
        const raw = this.storage ? await this.storage.read() : null;
        this.assertGeneration(generation);
        let session: Session | null = null;
        if (raw) {
          try {
            session = parseSession(JSON.parse(raw));
          } catch {
            // A corrupt record must be removed before allowing a new login.
            try {
              await this.storage?.remove();
            } catch {
              this.assertGeneration(generation);
              this.publish({ restored: true, storageIssue: "clear" });
              return;
            }
          }
        }
        this.assertGeneration(generation);
        this.publish({ session, restored: true, storageIssue: null });
      } catch (error) {
        if (error instanceof SessionChangedError) return;
        if (this.state.generation === generation)
          this.publish({
            session: null,
            restored: true,
            storageIssue: "restore",
          });
      }
    });
    this.restoreFlight = work.finally(() => {
      this.restoreFlight = null;
    });
    return this.restoreFlight;
  };

  // Explicit sign-in/MFA/sign-out is an identity boundary. Invalidate reads
  // synchronously, before any slow platform storage operation can finish.
  persist = async (value: Session | null) => {
    const session = value === null ? null : parseSession(value);
    const generation = this.state.generation + 1;
    this.publish({ session: null, generation, dataRevision: 0, notice: "" });
    await this.serial(async () => {
      this.assertGeneration(generation);
      try {
        if (session) await this.storage?.write(JSON.stringify(session));
        else await this.storage?.remove();
      } catch {
        if (this.state.generation === generation)
          this.publish({
            session: null,
            restored: true,
            storageIssue: "clear",
          });
        throw new Error(
          "Secure storage is unavailable. Retry before signing in.",
        );
      }
      this.assertGeneration(generation);
      this.publish({ session, restored: true, storageIssue: null });
    });
  };

  replaceRefreshed = async (value: unknown, generation: number) => {
    const session = parseSession(value);
    this.assertGeneration(generation);
    await this.serial(async () => {
      this.assertGeneration(generation);
      try {
        await this.storage?.write(JSON.stringify(session));
      } catch {
        if (this.state.generation === generation)
          this.publish({
            session: null,
            generation: generation + 1,
            storageIssue: "clear",
          });
        throw new Error(
          "Secure storage is unavailable. Retry before signing in.",
        );
      }
      this.assertGeneration(generation);
      this.publish({ session });
    });
    return session;
  };

  clearIfCurrent = async (generation: number) => {
    this.assertGeneration(generation);
    await this.persist(null);
  };

  retryStorage = async () => {
    if (this.state.storageIssue === "restore") await this.restore();
    else {
      try {
        await this.persist(null);
      } catch {
        /* Keep the blocking storage screen, without an unhandled error. */
      }
    }
  };
}
