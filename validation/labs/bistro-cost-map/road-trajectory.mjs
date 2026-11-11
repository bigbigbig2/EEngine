/** Deterministic road traversal, advanced only by successful submissions. */
export function roadTrajectory(config, camera) {
  const points = config.points;
  if (!Array.isArray(points) || points.length !== 2 || !(config.stepMeters > 0))
    throw Error("Road trajectory requires two endpoints and positive metre step");
  const length = Math.hypot(...points[1].map((v, i) => v - points[0][i]));
  const travel = Math.ceil(length / config.stepMeters),
    hold = 32;
  const cycle = 2 * travel + 2 * hold;
  return (step) => {
    const t = step % cycle;
    let phase, distance;
    if (t < travel) {
      phase = "outbound";
      distance = t * config.stepMeters;
    } else if (t < travel + hold) {
      phase = "stop-end";
      distance = length;
    } else if (t < 2 * travel + hold) {
      phase = "return";
      distance = length - (t - travel - hold) * config.stepMeters;
    } else {
      phase = "stop-start";
      distance = 0;
    }
    distance = Math.max(0, Math.min(length, distance));
    const position = points[0].map((v, i) => v + ((points[1][i] - v) * distance) / length);
    return {
      position,
      target: [config.lookAt[0], position[1], config.lookAt[2]],
      step,
      phase,
      distance,
      cycle: Math.floor(step / cycle)
    };
  };
}
