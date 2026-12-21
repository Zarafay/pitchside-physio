import { createClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { ensure } from "./db.ts";
export const caseFileBucket = "pitchside-case-evidence";
export const caseFileMaxBytes = 10 * 1024 * 1024;
export const caseFileInput = z
  .object({
    upload_key: z.uuid(),
    request_id: z.uuid().nullable().default(null),
    label: z.string().trim().min(3).max(120),
    mime: z.enum(["application/pdf", "image/png", "image/jpeg"]),
    content: z.string().min(4).max(14000000),
  })
  .strict();
export function caseFileHash(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}
export function decodeCaseFile(content: string, mime: string) {
  const bytes = Buffer.from(content, "base64");
  ensure(
    bytes.length > 0 && bytes.toString("base64") === content,
    400,
    "Use a valid base64-encoded supporting file.",
  );
  ensure(
    bytes.length <= caseFileMaxBytes,
    413,
    "Maximum supporting file size is 10 MB.",
  );
  const matches =
    mime === "application/pdf"
      ? bytes.subarray(0, 5).toString() === "%PDF-"
      : mime === "image/png"
        ? bytes
            .subarray(0, 8)
            .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        : mime === "image/jpeg" && bytes[0] === 255 && bytes[1] === 216;
  ensure(
    matches,
    400,
    "The supporting file format does not match its contents.",
  );
  return bytes;
}
export interface CaseFileStore {
  put(path: string, bytes: Buffer, mime: string): Promise<void>;
  get(path: string): Promise<Buffer>;
  remove(path: string): Promise<void>;
}
// Dedicated bounded server-side Storage client. Never imported by a client app.
const storage = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: (input, init) =>
        fetch(input, {
          ...init,
          signal: AbortSignal.any([
            AbortSignal.timeout(10000),
            ...(init?.signal ? [init.signal] : []),
          ]),
        }),
    },
  },
).storage;
export async function ensureCaseFileBucket() {
  const existing = await storage.getBucket(caseFileBucket);
  if (existing.error) {
    const created = await storage.createBucket(caseFileBucket, {
      public: false,
      fileSizeLimit: caseFileMaxBytes,
      allowedMimeTypes: ["application/pdf", "image/png", "image/jpeg"],
    });
    if (created.error) throw Error("case_file_bucket_setup_failed");
  }
  const result = await storage.getBucket(caseFileBucket);
  if (
    result.error ||
    !result.data ||
    result.data.public ||
    Number(result.data.file_size_limit) !== caseFileMaxBytes ||
    JSON.stringify([...(result.data.allowed_mime_types || [])].sort()) !==
      JSON.stringify(["application/pdf", "image/jpeg", "image/png"])
  )
    throw Error("case_file_bucket_configuration_mismatch");
}
export const caseFileStore: CaseFileStore = {
  async put(path, bytes, mime) {
    const r = await storage
      .from(caseFileBucket)
      .upload(path, bytes, { contentType: mime, upsert: false });
    if (r.error) throw Error("case_file_upload_failed");
  },
  async get(path) {
    const r = await storage.from(caseFileBucket).download(path);
    if (r.error || !r.data || r.data.size < 1 || r.data.size > caseFileMaxBytes)
      throw Error("case_file_storage_unavailable");
    return Buffer.from(await r.data.arrayBuffer());
  },
  async remove(path) {
    const r = await storage.from(caseFileBucket).remove([path]);
    if (r.error) throw Error("case_file_cleanup_failed");
  },
};
