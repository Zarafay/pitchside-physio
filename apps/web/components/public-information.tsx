"use client";
import { usePublishedContent } from "./published-content";
import Link from "next/link";
import { ContentImage as Image } from "./content-image";
import { ArrowUpRight } from "lucide-react";
import {
  BookingGuide,
  CoverOptions,
  FrequentlyAskedQuestions,
} from "./home-information";

const pages = {
  "/about": {
    label: "About Pitchside",
    eyebrow: "MADE FOR THE SIDELINES OF IRISH SPORT",
    title: "Good care. Great games.",
    description:
      "A place for the people who organise the game and the professionals who help keep players supported. Pitchside Physio brings clubs, teams and pitchside practitioners together across Ireland.",
  },
  "/how-it-works": {
    label: "How it works",
    eyebrow: "YOUR NEXT GAME, STEP BY STEP",
    title: "From finding cover to match day.",
    description:
      "Arrange a single fixture or find someone for the season. Follow the steps for your team or your practice, with quotes, bookings and conversations in one place.",
  },
  "/faq": {
    label: "Common questions",
    eyebrow: "A LITTLE CLARITY BEFORE KICK-OFF",
    title: "Let’s get you game-ready.",
    description:
      "Understand how cover, professional checks, payments and booking changes work. For a question about your own booking, our support form helps you reach the right place.",
  },
};

export function PublicInformationPage({ page }: { page: keyof typeof pages }) {
  const { text, image: contentImage } = usePublishedContent();
  const base = pages[page];
  const content = {
    ...base,
    ...Object.fromEntries(
      ["eyebrow", "title", "description"].map((key) => [
        key,
        text(`${page.slice(1)}.${key}`),
      ]),
    ),
  } as typeof base;
  return (
    <main>
      <section className="information-intro">
        <div className="container">
          <nav className="information-nav" aria-label="About and help">
            {Object.entries(pages).map(([href, item]) => (
              <Link
                key={href}
                href={href}
                aria-current={href === page ? "page" : undefined}
              >
                {item.label}
              </Link>
            ))}
          </nav>
          <div
            className={page === "/faq" ? undefined : "information-hero-grid"}
          >
            <div>
              <p className="eyebrow green-text">{content.eyebrow}</p>
              <h1>{content.title}</h1>
              <p className="information-lead">{content.description}</p>
              <Link
                href={page === "/faq" ? "/support" : "/post-job"}
                className="button"
              >
                {page === "/faq" ? "Contact our team" : "Find pitchside cover"}
                <ArrowUpRight size={18} aria-hidden="true" />
              </Link>
            </div>
            {page !== "/faq" && (
              <div className="information-hero-image">
                <Image
                  src={contentImage(
                    `${page.slice(1)}.image`,
                    page === "/about"
                      ? "/images/pitchside-care.jpg"
                      : "/images/team-preparation.jpg",
                  )}
                  alt={
                    page === "/about"
                      ? "Illustrative practitioner supporting a player beside the pitch"
                      : "Illustrative team preparing together before a match"
                  }
                  fill
                  priority
                  sizes="(max-width: 700px) 100vw, 45vw"
                />
              </div>
            )}
          </div>
        </div>
      </section>
      {page === "/about" && <CoverOptions showStory={false} />}
      {page === "/how-it-works" && <BookingGuide showBanner={false} />}
      {page === "/faq" && <FrequentlyAskedQuestions />}
      <section className="container information-next" aria-label="Next steps">
        <h2>Keep your next game moving.</h2>
        <p>Find the right cover, explore opportunities or ask us a question.</p>
        <div className="home-final-actions">
          <Link href="/post-job" className="button">
            Find cover <ArrowUpRight size={18} aria-hidden="true" />
          </Link>
          <Link href="/jobs" className="button secondary">
            Find work <ArrowUpRight size={18} aria-hidden="true" />
          </Link>
          <Link href="/support" className="text-link">
            Contact & support
          </Link>
        </div>
      </section>
    </main>
  );
}
