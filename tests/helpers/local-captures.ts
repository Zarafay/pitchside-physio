/** Remove only exact captured-message IDs owned by a synthetic test fixture.
 * Mailpit treats an empty IDs list as delete-all, so never send an empty batch.
 */
export async function deleteLocalCaptures(ids: Iterable<string>) {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  if (unique.some((id) => typeof id !== "string" || !id.trim()))
    throw new Error("Refusing an invalid local capture ID.");
  const response = await fetch("http://127.0.0.1:55424/api/v1/messages", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ IDs: unique }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok)
    throw new Error(`Local capture cleanup failed (${response.status}).`);
}
