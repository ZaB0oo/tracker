import type { CSSProperties } from "react";

/**
 * Position of a chart tooltip (fractions 0..1 of the container): anchored to
 * the point, but pulled inward near the edges so it never overflows (otherwise
 * the page gains a horizontal scrollbar).
 */
export function tipPos(fx: number, fy: number): CSSProperties {
  const anchorX = fx < 0.25 ? "0%" : fx > 0.75 ? "-100%" : "-50%";
  // below the point across the whole upper half: a 6-line tooltip would
  // otherwise be cut off by the top edge of the panel
  const anchorY = fy < 0.55 ? "14px" : "calc(-100% - 14px)";
  return {
    left: `${(Math.min(Math.max(fx, 0.02), 0.98) * 100).toFixed(2)}%`,
    top: `${(fy * 100).toFixed(2)}%`,
    transform: `translate(${anchorX}, ${anchorY})`,
  };
}
