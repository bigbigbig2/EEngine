import type { Renderer } from "../../engine/src/index.ts";

type FrameControl = { paused: boolean; stepFrom: number | null; awaiting: boolean };
const controls = new WeakMap<Renderer, FrameControl>();

export function panelFrameControl(renderer: Renderer): FrameControl {
  let state = controls.get(renderer);
  if (!state) {
    state = { paused: false, stepFrom: null, awaiting: false };
    controls.set(renderer, state);
  }
  return state;
}

/** Admission retries remain on the ordinary host path. A step is consumed by
 * an actual submission, not by an RAF or an admission-deferred render call. */
export function allowPanelFrame(renderer: Renderer): boolean {
  const state = controls.get(renderer);
  if (!state?.paused) return true;
  if (state.stepFrom === null) return false;
  if (renderer.frame_count > state.stepFrom) {
    state.stepFrom = null;
    state.awaiting = false;
    return false;
  }
  if (state.awaiting) return false;
  state.awaiting = true;
  return true;
}

export function connectPanelFrameControl(renderer: Renderer): () => void {
  const state = panelFrameControl(renderer);
  const submitted = () => {
    if (state.stepFrom !== null && renderer.frame_count > state.stepFrom) state.stepFrom = null;
    state.awaiting = false;
  };
  const available = () => {
    state.awaiting = false;
  };
  renderer.onFrameFinished.add(submitted);
  renderer.onFrameAvailable.add(available);
  return () => {
    renderer.onFrameFinished.remove(submitted);
    renderer.onFrameAvailable.remove(available);
    controls.delete(renderer);
  };
}
