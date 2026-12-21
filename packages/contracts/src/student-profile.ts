export const studentFields = [
  { key: "institution", label: "Educational institution", max: 160, min: 2 },
  { key: "course", label: "Course", max: 160, min: 2 },
  { key: "study_year", label: "Year of study", max: 2, min: 1 },
  { key: "completed_training", label: "Completed training", max: 3000, min: 3 },
  {
    key: "experience_competence",
    label: "Experience and competence",
    max: 3000,
    min: 10,
  },
] as const;
export type StudentField = (typeof studentFields)[number]["key"];
export const studentStatus: Record<string, string> = {
  not_submitted: "Not submitted",
  pending: "Awaiting review",
  reviewed: "Information reviewed",
  needs_information: "More information needed",
};
export const studentExplanation =
  "Your education and training details are private to you and the verification team. Information review does not approve independent pitchside work.";
export const studentEvidence =
  "Add current enrolment evidence under Your credentials. Include your completed training and current experience accurately; do not include patient details.";

export const studentReviewExplanation =
  "Review student education, completed training and competence. This information is private to the student and verification team; reviewing it does not approve independent pitchside work.";
