import { cn } from "@/lib/utils";
import { PROVIDERS } from "@/lib/providers";
import { logoSrc } from "./logos";

/** Every registered provider as crisp Cobalt chips with real brand logos. */
export default function ProviderField() {
  return (
    <ul className="strip-row" aria-label="Providers, by tier">
      {PROVIDERS.map((p) => (
        <li key={p.name} className={cn("strip-chip", p.tier === "beta" && "is-beta")}>
          <img src={logoSrc(p.name)} alt="" width={18} height={18} />
          <span>{p.name}</span>
        </li>
      ))}
    </ul>
  );
}
