import * as DocumentPicker from "expo-document-picker";
export async function clearTemporaryCaseFiles() {}
export async function chooseCaseFile() {
  const result = await DocumentPicker.getDocumentAsync({
    type: ["application/pdf", "image/png", "image/jpeg"],
    multiple: false,
  });
  if (result.canceled) return null;
  const asset = result.assets[0];
  if (!asset.file || !asset.size || asset.size > 10485760)
    throw Error("Choose a file up to 10 MB.");
  if (
    !["application/pdf", "image/png", "image/jpeg"].includes(
      asset.mimeType || "",
    )
  )
    throw Error("Choose a PDF, PNG or JPEG file.");
  const content = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(Error("Could not read this file."));
    reader.readAsDataURL(asset.file!);
  });
  return { name: asset.name, mime: asset.mimeType!, content };
}
export async function saveCaseFile(
  bytes: ArrayBuffer,
  name: string,
  mime: string,
  isCurrent: () => boolean,
) {
  if (!isCurrent())
    throw Error("Your session changed. Sign in to download this file again.");
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return "saved";
}
