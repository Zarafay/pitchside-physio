import { v2 as cloudinary } from "cloudinary";
import { createHash } from "node:crypto";

// Deliberately not wired into the local runtime. An explicit transport is
// required so offline contracts cannot accidentally upload to a real account.
export type MediaTransport = (
  url: string,
  init: RequestInit,
) => Promise<Response>;
export type CloudinaryCredentials = {
  cloud_name: string;
  api_key: string;
  api_secret: string;
};
const validId =
  /^pitchside\/private-photos\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export class CloudinaryPhotoStore {
  constructor(
    private credentials: CloudinaryCredentials,
    private transport: MediaTransport,
  ) {
    if (
      !/^[a-z0-9_-]+$/.test(credentials.cloud_name) ||
      !/^\d+$/.test(credentials.api_key) ||
      !credentials.api_secret
    )
      throw new Error("Invalid server media configuration.");
  }
  private async request(url: string, init: RequestInit, limit: number) {
    try {
      const response = await this.transport(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok || !response.body) throw new Error();
      const reader = response.body.getReader();
      let size = 0;
      const chunks: Uint8Array[] = [];
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          size += next.value.length;
          if (size > limit) throw new Error();
          chunks.push(next.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      return Buffer.concat(chunks);
    } catch {
      throw new Error("Media provider request failed.");
    }
  }
  private async command(
    action: "upload" | "destroy",
    parameters: Record<string, string | number | boolean>,
    bytes?: Buffer,
  ) {
    const params = { ...parameters, timestamp: Math.floor(Date.now() / 1000) };
    const signed = cloudinary.utils.sign_request(params, {
      ...this.credentials,
      signature_algorithm: "sha256",
    });
    const form = new FormData();
    for (const [key, value] of Object.entries(signed))
      form.set(key, String(value));
    if (bytes)
      form.set(
        "file",
        new Blob([new Uint8Array(bytes)], { type: "image/jpeg" }),
        "photo.jpg",
      );
    const reply = await this.request(
      `https://api.cloudinary.com/v1_1/${this.credentials.cloud_name}/image/${action}`,
      { method: "POST", body: form },
      65536,
    );
    try {
      return JSON.parse(reply.toString());
    } catch {
      throw new Error("Invalid media provider response.");
    }
  }
  async upload(id: string, sanitised: Buffer) {
    if (
      !validId.test(id) ||
      !sanitised.length ||
      sanitised.length > 262144 ||
      sanitised[0] !== 255 ||
      sanitised[1] !== 216
    )
      throw new Error("Invalid prepared photo.");
    const result = await this.command(
      "upload",
      { public_id: id, type: "authenticated", overwrite: false },
      sanitised,
    );
    if (
      result.public_id !== id ||
      result.type !== "authenticated" ||
      result.resource_type !== "image" ||
      result.format !== "jpg" ||
      !/^[a-f0-9]{32}$/.test(result.asset_id)
    )
      throw new Error("Unexpected media provider asset.");
    // No provider URL, signature or credential leaves this adapter.
    return { publicId: id, assetId: result.asset_id as string };
  }
  async read(id: string, expectedHash: string) {
    if (!validId.test(id) || !/^[a-f0-9]{64}$/.test(expectedHash))
      throw new Error("Invalid photo reference.");
    const options = {
      ...this.credentials,
      type: "authenticated" as const,
      resource_type: "image" as const,
      expires_at: Math.floor(Date.now() / 1000) + 60,
      attachment: false,
      signature_algorithm: "sha256",
    };
    const url = cloudinary.utils.private_download_url(id, "jpg", options);
    const bytes = await this.request(url, { method: "GET" }, 262144);
    if (createHash("sha256").update(bytes).digest("hex") !== expectedHash)
      throw new Error("Media integrity check failed.");
    return bytes;
  }
  async remove(id: string) {
    if (!validId.test(id)) throw new Error("Invalid photo reference.");
    const reply = await this.command("destroy", {
      public_id: id,
      type: "authenticated",
      invalidate: true,
    });
    if (!["ok", "not found"].includes(reply.result))
      throw new Error("Media removal was not confirmed.");
  }
}
