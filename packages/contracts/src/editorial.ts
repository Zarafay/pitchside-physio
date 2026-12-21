export const editorialSurfaces = {
  content: "Website & app content",
  policy: "Policy page",
  article: "Article",
};
export const editorialActions = {
  draft: "Draft saved",
  publish: "Publication recorded",
  restore: "Revision restored to draft",
  unpublish: "Article unpublished",
};
export type EditorialSurface = keyof typeof editorialSurfaces;
export type EditorialAction = keyof typeof editorialActions;
export const editorialEventTypes = Object.keys(editorialSurfaces).flatMap(
  (surface) =>
    Object.keys(editorialActions)
      .filter((action) => action !== "unpublish" || surface === "article")
      .map((action) => `editorial.${surface}_${action}`),
);
export function editorialEditorPath(
  surface: EditorialSurface,
  subject: string,
) {
  return surface === "content"
    ? "/admin?tab=content"
    : surface === "policy"
      ? "/admin?tab=policy_pages&policy=" + encodeURIComponent(subject)
      : "/admin?tab=articles&article=" + encodeURIComponent(subject);
}
