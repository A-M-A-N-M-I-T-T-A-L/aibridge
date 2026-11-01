/**
 * Provider logo asset resolver — a few brands exist only as raster captures
 * (MiMo / Tencent AI Studio ship PNG favicons), everything else is SVG.
 */
const EXT: Record<string, "png" | "svg"> = {
  mimo: "png",
  tencent: "png",
};

const base = (import.meta.env.BASE_URL ?? "/").replace(/\/+$/, "");

/** Site-root-relative URL for a provider's logo tile. */
export function logoSrc(name: string): string {
  return `${base}/logos/${name}.${EXT[name] ?? "svg"}`;
}
