"use client";
import Link from "next/link";
export default function ErrorPage({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <main className="container section narrow">
      <p className="eyebrow">PITCHSIDE PHYSIO</p>
      <h1>Let’s get you moving again.</h1>
      <p>
        This page could not load. Your account and bookings are still saved.
      </p>
      <div className="row gap">
        <button className="button" onClick={reset}>
          Try again
        </button>
        <Link href="/" className="button secondary">
          Back to home
        </Link>
      </div>
    </main>
  );
}
