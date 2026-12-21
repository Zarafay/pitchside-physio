import sharp from "sharp";
import { audit, emit } from "./events.ts";
import { createHash } from "node:crypto";
import { ensure, one, type DB } from "./db.ts";
import { scanDocument } from "./document-scanner.ts";

export const photoHash = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
// Two simultaneous decoders per process. External worker isolation and fleet
// limits remain deployment work; never let arbitrary concurrent uploads decode.
let decoding = 0;
export async function preparePhoto(
  content: string,
  mime: string,
  purpose: "profile" | "content" = "profile",
) {
  const input = Buffer.from(content, "base64");
  ensure(
    input.length > 0 && input.toString("base64") === content,
    400,
    "Use a valid image file.",
  );
  ensure(
    input.length <= 4 * 1024 * 1024,
    413,
    "Photos must be 4 MB or smaller.",
  );
  ensure(decoding < 2, 503, "Photo processing is busy. Please try again.");
  decoding++;
  try {
    let scan;
    try {
      scan = await scanDocument(input);
    } catch {
      ensure(
        false,
        503,
        "Photo safety checks are unavailable. Please try again.",
      );
    }
    ensure(
      scan!.status === "clean",
      400,
      "This image could not pass the safety check.",
    );
    try {
      const image = sharp(input, {
        limitInputPixels: 16000000,
        failOn: "warning",
      }).timeout({ seconds: 5 });
      const meta = await image.metadata();
      const expected = {
        "image/jpeg": "jpeg",
        "image/png": "png",
        "image/webp": "webp",
      }[mime];
      ensure(
        !!expected && meta.format === expected && (meta.pages ?? 1) === 1,
        400,
        "Choose a still JPEG, PNG or WebP photo.",
      );
      const bytes = await image
        .rotate()
        .resize(
          purpose === "profile" ? 512 : 1600,
          purpose === "profile" ? 512 : 1600,
          {
            fit: purpose === "profile" ? "cover" : "inside",
            withoutEnlargement: true,
          },
        )
        .flatten({ background: "#ffffff" })
        .jpeg({ quality: 82 })
        .toBuffer();
      ensure(
        bytes.length <= (purpose === "profile" ? 262144 : 1572864),
        413,
        "This image is too complex. Try a smaller photo.",
      );
      return { bytes, hash: photoHash(bytes), engine: scan!.engine };
    } catch (e: any) {
      if (e.status) throw e;
      ensure(
        false,
        400,
        "The photo could not be decoded. Choose a still JPEG, PNG or WebP image.",
      );
    }
  } finally {
    decoding--;
  }
  throw new Error("Unreachable photo result");
}
export async function readPhoto(db: DB, subject: string) {
  const p = await one(
    db,
    "select revision,content,content_hash from private.profile_photos where user_id=$1",
    [subject],
  );
  if (!p) return { photo: null };
  ensure(
    photoHash(p.content) === p.content_hash,
    503,
    "This photo is temporarily unavailable.",
  );
  return {
    photo: {
      revision: p.revision,
      mime: "image/jpeg",
      content: p.content.toString("base64"),
    },
  };
}

export async function savePhoto(
  db: DB,
  subject: string,
  photo: Awaited<ReturnType<typeof preparePhoto>>,
) {
  const current = await one(
    db,
    "select verification_status from public.profiles where id=$1 for update",
    [subject],
  );
  ensure(
    current && current.verification_status !== "suspended",
    403,
    "This account cannot update its photo.",
  );
  const old = await one(
    db,
    "select revision,content_hash from private.profile_photos where user_id=$1",
    [subject],
  );
  if (old?.content_hash === photo.hash)
    return { revision: old.revision, unchanged: true };
  const p = await one(
    db,
    `insert into private.profile_photos(user_id,content,content_hash,scanner_engine) values($1,$2,$3,$4)
        on conflict(user_id) do update set content=excluded.content,content_hash=excluded.content_hash,scanner_engine=excluded.scanner_engine,revision=gen_random_uuid(),updated_at=now() returning revision`,
    [subject, photo.bytes, photo.hash, photo.engine],
  );
  await audit(db, subject, "profile.photo_updated", subject, {});
  await emit(db, "profile.photo_updated", "profile", subject, subject, [
    subject,
  ]);
  return p;
}
