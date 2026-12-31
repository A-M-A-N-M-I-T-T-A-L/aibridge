import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-[4px] px-1.5 py-0.5 text-[11px] font-medium leading-[14px] whitespace-nowrap transition-colors",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground",
        secondary: "bg-chip text-foreground",
        outline: "border border-border bg-transparent text-muted-foreground",
        destructive: "bg-[var(--bad-bg)] text-[var(--bad-text)]",
        success: "bg-[var(--ok-bg)] text-[var(--ok-text)]",
        warning: "bg-[var(--wait-bg)] text-[var(--wait-text)]",
        track: "bg-[var(--track-bg)] text-[var(--track-text)]",
      },
    },
    defaultVariants: {
      variant: "secondary",
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
  return (
    <span className={cn(badgeVariants({ variant }), className)} {...props} />
  );
}

export { Badge, badgeVariants };
