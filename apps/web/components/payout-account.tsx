"use client";
import { BankPayouts } from "./bank-payouts";
import Link from "next/link";
import { Wallet, ShieldCheck, ArrowUpRight } from "lucide-react";
import { usePayoutAccount } from "@pitchside/contracts/use-payout-account";
export function PayoutAccount({
  request,
}: {
  request: (path: string, method?: string, body?: any) => Promise<any>;
}) {
  const v = usePayoutAccount(request, (url) => window.location.assign(url));
  return (
    <div className="narrow">
      <p className="eyebrow">PAYOUT SETTINGS</p>
      <section
        className="panel padded"
        style={{ background: "#142e26", color: "#fff", marginBottom: 20 }}
      >
        <Wallet size={30} color="#dfff59" />
        <h1 style={{ color: "inherit", marginTop: 18 }}>{v.title}</h1>
        <p style={{ color: "#dce7df", lineHeight: 1.65 }}>{v.detail}</p>
        <span
          className="badge"
          style={{ background: "#dfff59", color: "#142e26" }}
        >
          Sandbox preview
        </span>
      </section>
      {v.loading && <p role="status">Loading payout settings…</p>}
      {v.error && (
        <p className="error" role="alert">
          {v.error}
        </p>
      )}
      {v.notice && (
        <p className="notice" role="status">
          {v.notice}
        </p>
      )}
      {v.data && (
        <section className="panel padded">
          <h2>
            <ShieldCheck size={20} /> Secure account setup
          </h2>
          <p>
            Enter verification and bank details directly with Stripe. Pitchside
            does not collect them on this screen.
          </p>
          {!v.data.available && (
            <p className="notice">
              Payout provider setup is not connected in this local preview. No
              real payout can be made.
            </p>
          )}
          {v.data.account?.checked_at && (
            <p>
              Last checked:{" "}
              {new Date(v.data.account.checked_at).toLocaleString("en-IE")}
            </p>
          )}
          <div
            style={{
              display: "flex",
              gap: 12,
              flexWrap: "wrap",
              margin: "20px 0",
            }}
          >
            {v.data.available &&
              v.data.account?.create_error !== "review_required" && (
                <button
                  className="button"
                  disabled={v.busy}
                  onClick={() => void v.act("onboarding")}
                >
                  Continue with Stripe <ArrowUpRight size={16} />
                </button>
              )}
            {v.data.available && v.data.account?.linked && (
              <button
                className="button secondary"
                disabled={v.busy}
                onClick={() => void v.act("refresh")}
              >
                Check with provider
              </button>
            )}
            <button
              className="button secondary"
              disabled={v.busy}
              onClick={() => void v.act("load")}
            >
              Reload status
            </button>
          </div>
          <p className="muted">
            Returning from Stripe does not confirm setup or release a booking
            payment. Check the latest status here.
          </p>
          <Link href="/support">Get help with payouts</Link>
        </section>
      )}
      <BankPayouts request={request} />
      {!v.data && !v.loading && (
        <button
          className="button secondary"
          disabled={v.busy}
          onClick={() => void v.act("load")}
        >
          Try again
        </button>
      )}
    </div>
  );
}
