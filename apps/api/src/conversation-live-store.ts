import { liveWorkspaceSession } from "./workspace-session.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { AppError, ensure, one, pool } from "./db.ts";
import { lockConversationAccess } from "./conversation-access.ts";
import { consumeRateLimit, rateLimitKey } from "./rate-limit.ts";

type Binding = {
  user_id: string;
  session_id: string;
  conversation_id: string;
  mfa_verified: boolean;
  credential_expires: Date;
};
const hash = (ticket: string) =>
  createHash("sha256").update(ticket).digest("hex");

export function createConversationLiveStore(
  database: pg.Pool = pool,
  secret = process.env.RATE_LIMIT_SECRET || "",
) {
  const key = (scope: string, value: string) =>
    rateLimitKey(secret, `conversation-live:${scope}:v1`, value);
  async function tx<T>(work: (db: pg.PoolClient) => Promise<T>): Promise<T> {
    const db = await database.connect();
    try {
      await db.query("begin");
      await db.query(
        "set local lock_timeout='2s'; set local statement_timeout='4s'",
      );
      const result = await work(db);
      await db.query("commit");
      return result;
    } catch (error) {
      await db.query("rollback");
      throw error;
    } finally {
      db.release();
    }
  }
  async function authorize(db: pg.PoolClient, binding: Binding) {
    await lockConversationAccess(db, binding.conversation_id, binding.user_id);
    const identity = await one(
      db,
      `select p.is_admin, not p.is_admin and exists(select 1 from private.staff_access a where a.user_id=p.id and cardinality(a.permissions)>0) needs_mfa
       from public.profiles p where p.id=$1`,
      [binding.user_id],
    );
    ensure(
      identity &&
        (!identity.needs_mfa || binding.mfa_verified) &&
        (!identity.is_admin ||
          (await liveWorkspaceSession(
            db,
            binding.session_id,
            binding.user_id,
          ))),
      403,
      "Conversation access changed.",
    );
    const session = await one(
      db,
      "select private.lock_conversation_live_session($1,$2,$3) allowed",
      [
        binding.session_id,
        binding.user_id,
        binding.mfa_verified || !!identity?.needs_mfa,
      ],
    );
    ensure(session?.allowed, 403, "Conversation access changed.");
    const fresh = await one(
      db,
      "select $1::timestamptz>clock_timestamp() fresh",
      [binding.credential_expires],
    );
    ensure(fresh?.fresh, 403, "Conversation access changed.");
  }
  return {
    async issue(binding: Binding, origin: string) {
      return tx(async (db) => {
        ensure(
          (await consumeRateLimit(db, key("tickets", binding.user_id), 60))
            .allowed,
          429,
          "Please reconnect shortly.",
        );
        await authorize(db, binding);
        // Amortize expiry cleanup with admission, so high churn cannot outrun
        // the periodic maintenance batch. Never wait on another active row.
        await db.query(`delete from private.conversation_live_tickets where token_hash in
          (select token_hash from private.conversation_live_tickets where expires_at<clock_timestamp() order by expires_at limit 8 for update skip locked)`);
        const count = await one(
          db,
          "select count(*)::int n from private.conversation_live_tickets where user_id=$1 and expires_at>clock_timestamp()",
          [binding.user_id],
        );
        ensure(count!.n < 8, 429, "Please reconnect shortly.");
        const ticket = randomBytes(32).toString("base64url");
        const result = await one(
          db,
          `with t as(select clock_timestamp() at) insert into private.conversation_live_tickets
          (token_hash,user_id,session_id,conversation_id,origin,mfa_verified,credential_expires,created_at,expires_at)
          select $1,$2,$3,$4,$5,$6,$7,t.at,least(t.at+interval '15 seconds',$7::timestamptz) from t returning expires_at`,
          [
            hash(ticket),
            binding.user_id,
            binding.session_id,
            binding.conversation_id,
            origin,
            binding.mfa_verified,
            binding.credential_expires,
          ],
        );
        return { ticket, expires_at: result!.expires_at };
      });
    },
    async reserve(ip: string, origin: string) {
      return tx(async (db) => {
        const ipKey = key("ip", ip);
        // A single admission lock coordinates the bounded total and IP count
        // across API processes; established connections do not take this lock.
        await db.query(
          "select pg_advisory_xact_lock(hashtextextended('conversation-live:admission',0))",
        );
        await db.query(`delete from private.conversation_live_connections where id in
          (select id from private.conversation_live_connections where expires_at<clock_timestamp() order by expires_at limit 8 for update skip locked)`);
        ensure(
          (await consumeRateLimit(db, key("opens", ip), 60)).allowed,
          429,
          "Please reconnect shortly.",
        );
        const counts = await one(
          db,
          `select (select count(*)::int from (select 1 from private.conversation_live_connections where closed_at is null and expires_at>clock_timestamp() limit 1000) x) total,
          (select count(*)::int from private.conversation_live_connections where ip_key=$1 and closed_at is null and expires_at>clock_timestamp()) per_ip`,
          [ipKey],
        );
        ensure(
          counts!.total < 1000 && counts!.per_ip < 24,
          429,
          "Please reconnect shortly.",
        );
        const id = randomUUID();
        await db.query(
          `with t as(select clock_timestamp() at) insert into private.conversation_live_connections
          (id,ip_key,origin,created_at,absolute_expires,expires_at)
          select $1,$2,$3,t.at,t.at+interval '10 minutes',t.at+interval '10 seconds' from t`,
          [id, ipKey, origin],
        );
        return id;
      });
    },
    async redeem(id: string, ticket: string): Promise<Binding | null> {
      if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) return null;
      try {
        return await tx(async (db) => {
          const connection = await one(
            db,
            "select * from private.conversation_live_connections where id=$1 for update",
            [id],
          );
          if (!connection || connection.closed_at || connection.user_id)
            return null;
          const grant = await one<
            Binding & { origin: string; expires_at: Date }
          >(
            db,
            "select * from private.conversation_live_tickets where token_hash=$1 for update",
            [hash(ticket)],
          );
          if (!grant || grant.origin !== connection.origin) return null;
          await db.query(
            "select pg_advisory_xact_lock(hashtextextended($1,0))",
            [`conversation-live:user:${grant.user_id}`],
          );
          await authorize(db, grant);
          const count = await one(
            db,
            "select count(*)::int n from private.conversation_live_connections where user_id=$1 and closed_at is null and expires_at>clock_timestamp()",
            [grant.user_id],
          );
          if (count!.n >= 4) return null;
          const current = await one(
            db,
            "select $1::timestamptz>clock_timestamp() and $2::timestamptz>clock_timestamp() fresh",
            [grant.expires_at, connection.expires_at],
          );
          if (!current?.fresh) return null;
          await db.query(
            "delete from private.conversation_live_tickets where token_hash=$1",
            [hash(ticket)],
          );
          await db.query(
            `update private.conversation_live_connections set user_id=$2,session_id=$3,conversation_id=$4,mfa_verified=$5,credential_expires=$6,
          expires_at=least(clock_timestamp()+interval '45 seconds',absolute_expires,$6::timestamptz) where id=$1`,
            [
              id,
              grant.user_id,
              grant.session_id,
              grant.conversation_id,
              grant.mfa_verified,
              grant.credential_expires,
            ],
          );
          return grant;
        });
      } catch (error) {
        if (error instanceof AppError && [403, 404].includes(error.status))
          return null;
        throw error;
      }
    },
    async withAccess(id: string, enqueue: () => void) {
      try {
        return await tx(async (db) => {
          const connection = await one<
            Binding & { closed_at: Date | null; expires_at: Date }
          >(
            db,
            "select * from private.conversation_live_connections where id=$1 for update",
            [id],
          );
          if (!connection?.user_id || connection.closed_at) return false;
          await authorize(db, connection);
          const renewed = await one(
            db,
            `update private.conversation_live_connections
          set expires_at=least(clock_timestamp()+interval '45 seconds',absolute_expires,credential_expires)
          where id=$1 and closed_at is null and expires_at>clock_timestamp() and absolute_expires>clock_timestamp() and credential_expires>clock_timestamp() returning id`,
            [id],
          );
          if (!renewed) return false;
          // Synchronous, bounded socket enqueue only. No network wait while
          // organisation/profile/Auth locks protect the authorization boundary.
          enqueue();
          return true;
        });
      } catch (error) {
        if (error instanceof AppError && [403, 404].includes(error.status))
          return false;
        throw error;
      }
    },
    async release(id: string) {
      await database.query(
        "update private.conversation_live_connections set closed_at=clock_timestamp(),expires_at=least(expires_at,clock_timestamp()) where id=$1 and closed_at is null",
        [id],
      );
    },
    async prune() {
      await database.query(`delete from private.conversation_live_tickets where token_hash in
        (select token_hash from private.conversation_live_tickets where expires_at<clock_timestamp() order by expires_at limit 256 for update skip locked)`);
      await database.query(`delete from private.conversation_live_connections where id in
        (select id from private.conversation_live_connections where expires_at<clock_timestamp()-interval '1 minute' order by expires_at limit 256 for update skip locked)`);
    },
  };
}
