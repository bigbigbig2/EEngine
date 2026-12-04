/** Zero-dependency pub-sub bridge between example DevTools host and ExampleDebugPanel. */
export interface DevToolsToggleController {
  isVisible(): boolean;
  setVisible(visible: boolean): void | Promise<void>;
}

let activeController: DevToolsToggleController | null = null;
const listeners = new Set<() => void>();

export function registerDevToolsController(controller: DevToolsToggleController): () => void {
  activeController = controller;
  notifyDevToolsChange();
  return () => {
    if (activeController === controller) {
      activeController = null;
      notifyDevToolsChange();
    }
  };
}

export function getDevToolsController(): DevToolsToggleController | null {
  return activeController;
}

export function notifyDevToolsChange(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Never break sibling subscribers.
    }
  }
}

export function onDevToolsControllerChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
