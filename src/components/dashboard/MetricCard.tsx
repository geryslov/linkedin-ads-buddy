import { cn } from "@/lib/utils";
import { LucideIcon } from "lucide-react";

interface MetricCardProps {
  title: string;
  value: string | number;
  change?: string;
  changeType?: "positive" | "negative" | "neutral";
  /** Kept for call-site compatibility; stat cards are numbers, not icons. */
  icon?: LucideIcon;
  delay?: number;
  /** The one standout fact on the screen: ink tile, lime number. */
  highlight?: boolean;
}

export function MetricCard({
  title,
  value,
  change,
  changeType = "neutral",
  delay = 0,
  highlight = false,
}: MetricCardProps) {
  return (
    <div
      className={cn(
        "rounded-2xl p-5 animate-slide-up flex flex-col gap-3",
        highlight ? "ink-tile" : "bg-card border border-border"
      )}
      style={{ animationDelay: `${delay}ms`, boxShadow: highlight ? undefined : "var(--shadow-sm)" }}
    >
      <p className={cn("text-xs font-medium truncate", highlight ? "text-white/70" : "text-muted-foreground")}>
        {title}
      </p>
      <p
        className={cn(
          "font-display text-[28px] font-semibold tracking-tight tabular-nums leading-none",
          highlight ? "text-lime" : "text-foreground"
        )}
      >
        {value}
      </p>
      {change && (
        <p
          className={cn(
            "text-xs font-medium tabular-nums",
            changeType === "positive" && (highlight ? "text-lime" : "text-success"),
            changeType === "negative" && (highlight ? "text-[#ff8a5c]" : "text-destructive"),
            changeType === "neutral" && (highlight ? "text-white/60" : "text-muted-foreground")
          )}
        >
          {change}
        </p>
      )}
    </div>
  );
}
