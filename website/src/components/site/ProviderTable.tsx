import { CheckCircle2, CircleDashed } from "lucide-react";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { LIVE_PROVIDERS, BETA_PROVIDERS, type ProviderEntry } from "@/lib/providers";
import { logoSrc } from "./logos";

function StatusCell({ tier }: { tier: ProviderEntry["tier"] }) {
  return (
    <TableCell className="whitespace-nowrap px-3.5 py-3">
      <span className={tier === "live" ? "cell-status is-live" : "cell-status is-beta"}>
        {tier === "live" ? (
          <CheckCircle2 aria-hidden="true" className="size-4 shrink-0" />
        ) : (
          <CircleDashed aria-hidden="true" className="size-4 shrink-0" />
        )}
        <span>{tier}</span>
      </span>
    </TableCell>
  );
}

function ProviderRow({ p }: { p: ProviderEntry }) {
  return (
    <TableRow className={p.highlight ? "is-highlight" : undefined}>
      <TableCell className="whitespace-normal px-3.5 py-3 text-sm text-ink">
        <span className="p-logo">
          <img src={logoSrc(p.name)} alt="" width={20} height={20} />
          <span>{p.name}</span>
        </span>
        <span className="cell-detail">
          <span className="cd-line">
            <a className="site-link" href={p.url}>
              {p.site}
            </a>
          </span>
          <span className="cd-line">{p.auth}</span>
          <span className="cd-line cell-mono">{p.models}</span>
        </span>
      </TableCell>
      <td className="cell-wide text-sm">
        <a className="site-link" href={p.url}>
          {p.site}
        </a>
      </td>
      <td className="cell-wide text-sm text-ink-2">{p.auth}</td>
      <td className="cell-wide cell-mono">{p.models}</td>
      <StatusCell tier={p.tier} />
    </TableRow>
  );
}

export default function ProviderTable({ compact = false }: { compact?: boolean }) {
  return (
    <Table className={compact ? "text-sm is-compact" : "text-sm"}>
      <TableCaption className="px-3.5 pt-4 pb-1 text-left text-sm text-dim">
        Providers supported by aibridge: live means a captured session completed a live chat stream; beta means implemented and tested while live completions are blocked upstream or awaiting verification.
      </TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead className="h-11 px-3.5">Provider</TableHead>
          <TableHead className="cell-wide h-11 px-3.5">Site</TableHead>
          <TableHead className="cell-wide h-11 px-3.5">Auth</TableHead>
          <TableHead className="cell-wide h-11 px-3.5">Models</TableHead>
          <TableHead className="h-11 px-3.5">Status</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {LIVE_PROVIDERS.map((p) => (
          <ProviderRow key={p.name} p={p} />
        ))}
        {BETA_PROVIDERS.map((p) => (
          <ProviderRow key={p.name} p={p} />
        ))}
      </TableBody>
    </Table>
  );
}
