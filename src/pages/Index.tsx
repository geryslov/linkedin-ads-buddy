import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { useLinkedInAuth } from "@/hooks/useLinkedInAuth";
import { Button } from "@/components/ui/button";
import { ArrowRight, Loader2, ShieldCheck } from "lucide-react";
import pipelightLogo from "@/assets/pipelight-logo.png";

const features = [
  {
    title: "Campaign analytics",
    description:
      "Impressions, clicks, conversions and cost per result for every account you manage, against the period before.",
  },
  {
    title: "Bulk editing",
    description:
      "Copy ads into campaigns and update targeting across many campaigns at once, instead of one LinkedIn tab each.",
  },
  {
    title: "Audience and companies",
    description:
      "Which companies, titles and seniorities your budget reaches, and which accounts are warming up.",
  },
  {
    title: "Client reports",
    description:
      "Weekly narratives written by Claude, published to a link your client can open without logging in.",
  },
];

/* Illustrative numbers for the preview, not live data */
const previewStats = [
  { label: "Impressions", value: "1.24M", delta: "+12% vs prior" },
  { label: "Clicks", value: "18,392", delta: "+8% vs prior" },
  { label: "Spend", value: "$42,730", delta: "-3% vs prior" },
];
const previewBars = [42, 58, 45, 66, 52, 74, 61, 83, 70, 92, 78, 88];
const best = previewBars.indexOf(Math.max(...previewBars));

function Wordmark({ size = 36 }: { size?: number }) {
  return (
    <div className="flex items-center gap-2.5">
      <img src={pipelightLogo} alt="" style={{ height: size, width: size }} />
      <span className="font-display text-[19px] font-semibold tracking-[-0.02em]">Pipelight</span>
    </div>
  );
}

export default function Index() {
  const navigate = useNavigate();
  const { isAuthenticated, isLoading, initiateAuth } = useLinkedInAuth();

  useEffect(() => {
    if (isAuthenticated) navigate("/dashboard");
  }, [isAuthenticated, navigate]);

  return (
    <div className="min-h-screen relative overflow-hidden">
      {/* Two soft circles bleeding off the edges, per Pipelight light */}
      <div aria-hidden className="pointer-events-none absolute -top-40 -right-40 h-[560px] w-[560px] rounded-full bg-lime/20" />
      <div aria-hidden className="pointer-events-none absolute top-[640px] -left-56 h-[480px] w-[480px] rounded-full bg-brand/[0.06]" />

      <div className="relative">
        <header className="mx-auto max-w-6xl px-6 h-20 flex items-center justify-between">
          <Wordmark />
          <Button variant="outline" size="sm" onClick={initiateAuth} disabled={isLoading} className="rounded-full px-4">
            Sign in
          </Button>
        </header>

        <main className="mx-auto max-w-6xl px-6">
          {/* ── Hero: text left, product right ─────────────────── */}
          <section className="grid lg:grid-cols-[1fr_1.1fr] gap-12 lg:gap-16 items-center pt-10 pb-24 lg:pt-16">
            <div>
              <span className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-text-2">
                <span className="signal-dot" />
                LinkedIn Ads, by Pipelight
              </span>
              <h1 className="mt-6 font-display text-5xl md:text-6xl font-semibold leading-[0.98] tracking-[-0.04em]">
                Your LinkedIn ads,{" "}
                <span className="bg-lime px-1.5 rounded-md box-decoration-clone">finally legible</span>
              </h1>
              <p className="mt-6 text-lg text-text-2 max-w-[46ch] leading-relaxed">
                One dashboard for analytics, bulk editing, audience intelligence and client
                reports across every ad account you run.
              </p>
              <div className="mt-8 flex flex-wrap items-center gap-4">
                <Button size="lg" onClick={initiateAuth} disabled={isLoading} className="rounded-full px-6">
                  {isLoading && <Loader2 className="animate-spin" />}
                  Connect LinkedIn account
                  <ArrowRight />
                </Button>
                <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  Signs in with LinkedIn OAuth
                </p>
              </div>
            </div>

            {/* Product preview */}
            <div className="rounded-3xl border border-border bg-card p-5 shadow-md">
              <div className="flex items-center justify-between">
                <p className="font-display text-base font-semibold">Overview</p>
                <span className="rounded-full bg-secondary px-2.5 py-1 text-[11px] font-medium text-text-2">Last 30 days</span>
              </div>
              <div className="mt-4 grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                {previewStats.map((s) => (
                  <div key={s.label} className="rounded-xl border border-border p-3">
                    <p className="text-[11px] font-medium text-muted-foreground">{s.label}</p>
                    <p className="mt-1.5 font-display text-xl font-semibold tabular-nums tracking-[-0.02em]">{s.value}</p>
                    <p className={s.delta.startsWith("-") ? "mt-1 text-[11px] text-destructive" : "mt-1 text-[11px] text-success"}>
                      {s.delta}
                    </p>
                  </div>
                ))}
                <div className="ink-tile rounded-xl p-3">
                  <p className="text-[11px] font-medium text-white/70">Conversions</p>
                  <p className="mt-1.5 font-display text-xl font-semibold tabular-nums tracking-[-0.02em] text-lime">1,208</p>
                  <p className="mt-1 text-[11px] text-white/60">+22% vs prior</p>
                </div>
              </div>
              <div className="mt-2.5 rounded-xl border border-border p-4">
                <div className="flex items-center justify-between mb-3">
                  <span className="text-xs font-medium">Weekly conversions</span>
                  <span className="text-[11px] text-muted-foreground">12 weeks</span>
                </div>
                <div className="flex items-end gap-1.5 h-28">
                  {previewBars.map((h, i) => (
                    <div
                      key={i}
                      className={i === best ? "flex-1 rounded-t-[4px] bg-brand" : "flex-1 rounded-t-[4px] bg-compare"}
                      style={{ height: `${h}%` }}
                    />
                  ))}
                </div>
              </div>
            </div>
          </section>

          {/* ── Features: numbered sections ─────────────────────── */}
          <section className="pb-24">
            <h2 className="font-display text-3xl md:text-4xl font-semibold tracking-[-0.03em] max-w-[22ch]">
              Built for the work after a campaign goes live
            </h2>
            <div className="mt-10 grid sm:grid-cols-2 gap-3.5">
              {features.map((f, i) => (
                <div key={f.title} className="rounded-2xl border border-border bg-card p-6 shadow-sm">
                  <span className="inline-grid place-items-center h-6 w-6 rounded-md bg-ink text-white text-xs font-semibold">
                    {i + 1}
                  </span>
                  <h3 className="mt-4 font-display text-lg font-semibold">{f.title}</h3>
                  <p className="mt-1.5 text-sm text-text-2 leading-relaxed max-w-[52ch]">{f.description}</p>
                </div>
              ))}
            </div>
          </section>

          {/* ── Closing CTA: the one ink tile ───────────────────── */}
          <section className="pb-24">
            <div className="ink-tile rounded-3xl px-8 py-12 md:px-12 flex flex-col md:flex-row md:items-center justify-between gap-8">
              <div>
                <h2 className="font-display text-3xl md:text-4xl font-semibold tracking-[-0.03em] text-white">
                  See your account <span className="text-lime">clearly</span>
                </h2>
                <p className="mt-3 text-white/70 max-w-[48ch]">
                  Connect with LinkedIn and your campaigns, creatives and audiences are on screen.
                  Nothing to install.
                </p>
              </div>
              <Button
                size="lg"
                onClick={initiateAuth}
                disabled={isLoading}
                className="rounded-full px-6 bg-lime text-ink hover:bg-lime/85 shrink-0"
              >
                {isLoading && <Loader2 className="animate-spin" />}
                Connect LinkedIn account
              </Button>
            </div>
          </section>
        </main>

        <footer className="border-t border-border">
          <div className="mx-auto max-w-6xl px-6 py-8 flex flex-col md:flex-row items-center justify-between gap-3 text-xs text-muted-foreground">
            <Wordmark size={24} />
            <p>Pipelight, B2B LinkedIn Ads, Tel Aviv</p>
          </div>
        </footer>
      </div>
    </div>
  );
}
