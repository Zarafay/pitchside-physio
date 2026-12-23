import Platform from "../../components/platform";

export default function Page() {
  return <Platform />;
}

// Prebuild the common entry points. Session and page data stay client-side.
export function generateStaticParams() {
  return [
    "login",
    "register",
    "jobs",
    "post-job",
    "how-it-works",
    "dashboard",
    "about",
    "faq",
    "support",
    "articles",
    "policies",
  ].map((segment) => ({ path: [segment] }));
}
