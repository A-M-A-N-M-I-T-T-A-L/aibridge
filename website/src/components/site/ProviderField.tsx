import { cn } from "@/lib/utils";
import { BETA_PROVIDERS, LIVE_PROVIDERS } from "@/lib/providers";
import { logoSrc } from "./logos";

/** Registered providers split cleanly into Live first and Beta / experimental last. */
export default function ProviderField() {
  return (
    <div className="provider-groups" aria-label="Providers grouped by tier">
      <div className="strip-group">
        <p className="strip-label">
          Live <span className="strip-count">{LIVE_PROVIDERS.length}</span>
        </p>
        <ul className="strip-row" aria-label="Live providers">
          {LIVE_PROVIDERS.map((p) => (
            <li key={p.name} className="strip-chip">
              <img src={logoSrc(p.name)} alt="" width={18} height={18} />
              <span>{p.name}</span>
            </li>
          ))}
        </ul>
      </div>

      <div className="strip-group is-beta-group">
        <p className="strip-label">
          Beta / experimental <span className="strip-count">{BETA_PROVIDERS.length}</span>
        </p>
        <ul className="strip-row" aria-label="Beta and experimental providers">
          {BETA_PROVIDERS.map((p) => (
            <li key={p.name} className={cn("strip-chip", "is-beta")}>
              <img src={logoSrc(p.name)} alt="" width={18} height={18} />
              <span>{p.name}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
