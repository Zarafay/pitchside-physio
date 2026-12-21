import {
  CloudinaryPhotoStore,
  type MediaTransport,
} from "./cloudinary-photos.ts";
import { isVercel } from "./runtime-config.ts";
import { createHash } from "node:crypto";
import type { Pool } from "pg";

export function credentialStore(value: string, request: MediaTransport) {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "cloudinary:" ||
      url.port ||
      url.search ||
      url.hash ||
      (url.pathname && url.pathname !== "/")
    )
      throw Error();
    const store = new CloudinaryPhotoStore(
      {
        cloud_name: url.hostname,
        api_key: url.username,
        api_secret: decodeURIComponent(url.password),
      },
      request,
    );
    return { store, cloud: url.hostname };
  } catch {
    throw Error("Invalid server media configuration.");
  }
}

// The original DB preview remains the source for exports. Each revision is
// immutable. A committed receipt precedes external I/O, including failed sends.
export async function syncProfileMedia(db: Pool) {
  if (!isVercel || !process.env.CLOUDINARY_URL) return;
  const { store, cloud } = credentialStore(process.env.CLOUDINARY_URL, fetch);
  const { rows: removed } = await db.query(
    `
    select a.revision from private.staging_photo_assets a where a.cloud_name=$1
    and not exists(select 1 from private.profile_photos p where p.revision=a.revision)
    order by a.created_at limit 2`,
    [cloud],
  );
  for (const { revision } of removed) {
    await store.remove("pitchside/private-photos/" + revision);
    await db.query(
      "delete from private.staging_photo_assets where revision=$1 and cloud_name=$2",
      [revision, cloud],
    );
  }
  const {
    rows: [p],
  } = await db.query(
    `
    select p.revision,p.content,p.content_hash from private.profile_photos p
    left join private.staging_photo_assets a on a.revision=p.revision
    where a.revision is null or (a.cloud_name=$1 and not a.confirmed)
    order by a.created_at nulls first, p.updated_at limit 1`,
    [cloud],
  );
  if (!p) return;
  if (createHash("sha256").update(p.content).digest("hex") !== p.content_hash)
    throw Error("Photo integrity check failed");
  const id = "pitchside/private-photos/" + p.revision;
  const reservation = await db.query(
    "insert into private.staging_photo_assets(revision,cloud_name) values($1,$2) on conflict do nothing",
    [p.revision, cloud],
  );
  if (!reservation.rowCount) {
    // The previous upload may have completed even if the worker timed out.
    try {
      await store.read(id, p.content_hash);
    } catch {
      await store.upload(id, p.content);
    }
  } else await store.upload(id, p.content);
  await db.query(
    "update private.staging_photo_assets set confirmed=true where revision=$1 and cloud_name=$2",
    [p.revision, cloud],
  );
}
