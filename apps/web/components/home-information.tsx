"use client";
import { usePublishedContent } from "./published-content";
import { ContentImage as Image } from "./content-image";
import Link from "next/link";
import {
  ArrowUpRight,
  CalendarDays,
  CalendarRange,
  ShieldCheck,
  MessageSquare,
  CreditCard,
  Users,
  Check,
  Plus,
} from "lucide-react";

export function CoverOptions({
  showStory = true,
}: { showStory?: boolean } = {}) {
  const { text, image: contentImage } = usePublishedContent();
  return (
    <section
      className="container section home-cover"
      aria-labelledby="cover-heading"
    >
      <div className="home-intro">
        <div>
          <p className="eyebrow green-text">
            ONE PLATFORM. BOTH SIDES OF THE SIDELINE.
          </p>
          <h2 id="cover-heading">{text("home.cover.title")}</h2>
        </div>
        <p>{text("home.cover.body")}</p>
      </div>
      {showStory && (
        <div className="home-visual-story">
          <div className="home-story-photo">
            <Image
              src={contentImage(
                "home.story.image",
                "/images/pitchside-care.jpg",
              )}
              alt="Illustrative pitchside practitioner helping an adult footballer prepare for a match"
              fill
              sizes="(max-width: 700px) 100vw, 60vw"
            />
            <span>{text("home.story.caption")}</span>
          </div>
          <div className="home-story-copy">
            <p className="eyebrow">{text("home.story.eyebrow")}</p>
            <h3>{text("home.story.title")}</h3>
            <p>{text("home.story.body")}</p>
            <Link href="/post-job" className="button lime">
              {text("home.story.cta")}
              <ArrowUpRight size={18} />
            </Link>
            <small>{text("home.story.note")}</small>
          </div>
        </div>
      )}
      <div className="home-cover-grid">
        {[
          {
            Icon: CalendarDays,
            image: contentImage(
              "home.card.0.image",
              "/images/pitchside-care.jpg",
            ),
            tag: text("home.card.0.tag"),
            title: text("home.card.0.title"),
            body: text("home.card.0.body"),
            items: [
              text("home.card.0.benefit.0"),
              text("home.card.0.benefit.1"),
              text("home.card.0.benefit.2"),
            ],
            href: "/post-job",
            cta: text("home.card.0.cta"),
          },
          {
            Icon: CalendarRange,
            image: contentImage(
              "home.card.1.image",
              "/images/team-preparation.jpg",
            ),
            tag: text("home.card.1.tag"),
            title: text("home.card.1.title"),
            body: text("home.card.1.body"),
            items: [
              text("home.card.1.benefit.0"),
              text("home.card.1.benefit.1"),
              text("home.card.1.benefit.2"),
            ],
            href: "/post-job",
            cta: text("home.card.1.cta"),
          },
          {
            Icon: Users,
            image: contentImage("home.card.2.image", "/images/pitch-hero.jpg"),
            tag: text("home.card.2.tag"),
            title: text("home.card.2.title"),
            body: text("home.card.2.body"),
            items: [
              text("home.card.2.benefit.0"),
              text("home.card.2.benefit.1"),
              text("home.card.2.benefit.2"),
            ],
            href: "/jobs",
            cta: text("home.card.2.cta"),
          },
        ].map(({ Icon, image, tag, title, body, items, href, cta }) => (
          <article className="home-cover-card" key={title}>
            <div className="home-service-photo">
              <Image
                src={image}
                alt=""
                fill
                sizes="(max-width: 700px) 100vw, 33vw"
              />
            </div>
            <span className="home-feature-icon">
              <Icon size={25} aria-hidden="true" />
            </span>
            <p className="home-card-tag">{tag}</p>
            <h3>{title}</h3>
            <p>{body}</p>
            <ul>
              {items.map((item) => (
                <li key={item}>
                  <Check size={16} aria-hidden="true" />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
            <Link href={href} className="home-card-link">
              {cta}
              <ArrowUpRight size={19} aria-hidden="true" />
            </Link>
          </article>
        ))}
      </div>
    </section>
  );
}

export function BookingGuide({
  showBanner = true,
}: { showBanner?: boolean } = {}) {
  const { text, image: contentImage } = usePublishedContent();
  return (
    <section
      className="home-process"
      id="how-it-works"
      aria-labelledby="process-heading"
    >
      <div className="container">
        <div className="section-heading">
          <div>
            <p className="eyebrow green-text">KNOW WHAT HAPPENS NEXT</p>
            <h2 id="process-heading">{text("home.guide.title")}</h2>
          </div>
          <p className="max-400">{text("home.guide.body")}</p>
        </div>
        {showBanner && (
          <div className="home-team-banner">
            <Image
              src={contentImage(
                "home.guide.image",
                "/images/team-preparation.jpg",
              )}
              alt="Illustrative amateur team and coach preparing together at an Irish sports ground"
              fill
              sizes="100vw"
            />
            <div>
              <span>{text("home.guide.banner_tag")}</span>
              <strong>{text("home.guide.banner_title")}</strong>
            </div>
          </div>
        )}
        <div className="home-journeys">
          <div className="home-journey">
            <p className="home-journey-label">FOR CLUBS & ORGANISERS</p>
            <h3>{text("home.guide.club_title")}</h3>
            <ol>
              {[
                [text("guide.step.0.title"), text("guide.step.0.body")],
                [text("guide.step.1.title"), text("guide.step.1.body")],
                [text("guide.step.2.title"), text("guide.step.2.body")],
                [text("guide.step.3.title"), text("guide.step.3.body")],
              ].map(([title, body], i) => (
                <li key={title}>
                  <span className="home-step-index">0{i + 1}</span>
                  <div>
                    <h4>{title}</h4>
                    <p>{body}</p>
                  </div>
                </li>
              ))}
            </ol>
            <Link href="/post-job" className="button">
              Find cover for your team
              <ArrowUpRight size={17} />
            </Link>
          </div>
          <div className="home-journey home-journey-practitioner">
            <p className="home-journey-label">FOR PRACTITIONERS</p>
            <h3>{text("home.guide.practitioner_title")}</h3>
            <ol>
              {[
                [text("guide.step.4.title"), text("guide.step.4.body")],
                [text("guide.step.5.title"), text("guide.step.5.body")],
                [text("guide.step.6.title"), text("guide.step.6.body")],
                [text("guide.step.7.title"), text("guide.step.7.body")],
              ].map(([title, body], i) => (
                <li key={title}>
                  <span className="home-step-index">0{i + 1}</span>
                  <div>
                    <h4>{title}</h4>
                    <p>{body}</p>
                  </div>
                </li>
              ))}
            </ol>
            <Link href="/register" className="button">
              Create your practitioner account
              <ArrowUpRight size={17} />
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}

export function TrustAndQuestions() {
  const { text } = usePublishedContent();
  return (
    <>
      <section
        className="container section home-confidence"
        aria-labelledby="confidence-heading"
      >
        <div className="section-heading">
          <div>
            <p className="eyebrow green-text">CLEAR BEFORE YOU COMMIT</p>
            <h2 id="confidence-heading">
              More than a name
              <br />
              and a phone number.
            </h2>
          </div>
          <p className="max-400">
            The information and tools to make an informed booking—and keep the
            important details together afterwards.
          </p>
        </div>
        <div className="home-confidence-grid">
          {[
            [ShieldCheck, text("trust.0.title"), text("trust.0.body")],
            [CreditCard, text("trust.1.title"), text("trust.1.body")],
            [MessageSquare, text("trust.2.title"), text("trust.2.body")],
            [Users, text("trust.3.title"), text("trust.3.body")],
          ].map(([Icon, title, body]: any) => (
            <article key={title}>
              <Icon size={25} aria-hidden="true" />
              <h3>{title}</h3>
              <p>{body}</p>
            </article>
          ))}
        </div>
        <p className="home-policy-note">
          {process.env.NEXT_PUBLIC_PITCHSIDE_HOSTED === "1"
            ? "This site is for testing. No payments are taken."
            : "This is a local preview. Payments are simulated and commercial terms are provisional."}{" "}
          <Link href="/policies">
            Read the current policy notes <ArrowUpRight size={14} />
          </Link>
        </p>
      </section>
      <FrequentlyAskedQuestions />
      <section
        className="container section home-final-cta"
        aria-labelledby="start-heading"
      >
        <div>
          <p className="eyebrow green-text">READY FOR THE NEXT GAME?</p>
          <h2 id="start-heading">{text("home.final.title")}</h2>
          <p>{text("home.final.body")}</p>
        </div>
        <div className="home-final-actions">
          <Link href="/post-job" className="button">
            Find pitchside cover
            <ArrowUpRight size={18} />
          </Link>
          <Link href="/jobs" className="button secondary">
            Find work
            <ArrowUpRight size={18} />
          </Link>
        </div>
      </section>
    </>
  );
}

export function FrequentlyAskedQuestions() {
  const { text, image: contentImage } = usePublishedContent();
  return (
    <section
      className="home-faq"
      id="questions"
      aria-labelledby="questions-heading"
    >
      <div className="container home-faq-layout">
        <div>
          <p className="eyebrow green-text">A FEW THINGS TO KNOW</p>
          <h2 id="questions-heading">
            Good questions.
            <br />
            Clear answers.
          </h2>
          <p>New to Pitchside? Start here.</p>
          <Link className="text-link" href="/support">
            Talk to our team
            <ArrowUpRight size={18} />
          </Link>
        </div>
        <div>
          {[
            [text("faq.0.question"), text("faq.0.answer")],
            [text("faq.1.question"), text("faq.1.answer")],
            [text("faq.2.question"), text("faq.2.answer")],
            [text("faq.3.question"), text("faq.3.answer")],
            [text("faq.4.question"), text("faq.4.answer")],
            [text("faq.5.question"), text("faq.5.answer")],
            [text("faq.6.question"), text("faq.6.answer")],
            [text("faq.7.question"), text("faq.7.answer")],
          ].map(([q, a]) => (
            <details key={q}>
              <summary>
                {q}
                <Plus size={20} aria-hidden="true" />
              </summary>
              <p>{a}</p>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}
