export async function clearTemporaryExport() {}
export async function saveAccountExport(value: unknown) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "pitchside-account-export.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return "opened";
}
