export type ArticleDocument = {
  title: string;
  summary: string;
  category: string;
  cover: string;
  cover_alt: string;
  sections: { heading: string; body: string }[];
};
export const emptyArticle: ArticleDocument = {
  title: "",
  summary: "",
  category: "Club guides",
  cover: "",
  cover_alt: "",
  sections: [{ heading: "", body: "" }],
};
export function articleMinutes(document: ArticleDocument) {
  return Math.max(
    1,
    Math.ceil(
      [
        document.summary,
        ...document.sections.map((s) => s.heading + " " + s.body),
      ]
        .join(" ")
        .trim()
        .split(/\s+/).length / 200,
    ),
  );
}
