/** Local bounded extrapolation in logical page coordinates. It predicts only
 * observed coherent UV translation; it makes no world/UV camera assumption. */
export interface VirtualTextureMotion {
  readonly frame: number;
  readonly time: number;
  readonly x: number;
  readonly y: number;
  readonly vx: number;
  readonly vy: number;
  readonly stable: number;
}

export function predictVirtualTextureMotion(
  previous: VirtualTextureMotion | undefined,
  sample: Readonly<{ frame: number; time: number; x: number; y: number }>,
  horizonMs: number,
): { motion: VirtualTextureMotion; dx: number; dy: number } {
  const reset = { motion: { ...sample, vx: 0, vy: 0, stable: 0 }, dx: 0, dy: 0 };
  if (!previous) return reset;
  if (sample.frame - previous.frame < 4) return { motion: previous, dx: 0, dy: 0 };
  const dt = sample.time - previous.time;
  const x = sample.x - previous.x,
    y = sample.y - previous.y;
  // Cuts, long feedback gaps, wrap discontinuities and abrupt reversals reset
  // confidence. No prediction spans more than one neighboring logical tile.
  if (dt <= 0 || dt > 500 || Math.hypot(x, y) > 4) return reset;
  const vx = x / dt,
    vy = y / dt;
  const coherent = vx * previous.vx + vy * previous.vy > 0;
  const stable = coherent ? previous.stable + 1 : 1;
  const motion = { ...sample, vx, vy, stable };
  const horizon = Math.max(0, Math.min(200, horizonMs));
  if (stable < 2 || Math.hypot(vx, vy) * horizon < 0.15) return { motion, dx: 0, dy: 0 };
  const dx = Math.abs(vx) >= Math.abs(vy) * 0.5 ? Math.sign(vx) : 0;
  const dy = Math.abs(vy) >= Math.abs(vx) * 0.5 ? Math.sign(vy) : 0;
  return { motion, dx, dy };
}
