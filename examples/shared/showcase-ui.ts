/** Small DOM helpers; existing ExampleDebugPanel and DevTools own their UI. */
export function downloadJson(value: unknown, filename: string) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function photograph(canvas: HTMLCanvasElement, filename: string) {
  canvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob),
      link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
}
export function presetButtons<T extends string>(values: Record<T, string>, select: (id: T) => void) {
  const parent = document.querySelector<HTMLElement>("#presets")!;
  for (const [id, title] of Object.entries(values)) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.preset = id;
    button.textContent = String(title);
    button.onclick = () => select(id as T);
    parent.append(button);
  }
  return (id: T, title: string, description: string) => {
    for (const button of parent.querySelectorAll<HTMLButtonElement>("button")) {
      const active = button.dataset.preset === id;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    }
    document.querySelector("#current-preset")!.textContent = title;
    document.querySelector("#preset-description")!.textContent = description;
  };
}
