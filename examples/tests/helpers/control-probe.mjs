import { control } from "../../shared/example-control-definitions.ts";

/** Headless semantic UI port for owner tests. Browser tests exercise the real
 * Tweakpane binder; this probe deliberately has no DOM or frame loop. */
export class ControlProbe {
  values = new Map();
  owners = new Map();
  callbacks = new Map();
  actions = new Map();
  disabled = new Map();
  outputs = new Map();
  panel = { invalidate() {} };
  statuses = new Map();
  watches = [];
  definitions = new Map();
  status(key, control, read) {
    this.statuses.set(key, read);
  }
  watch(control, read) {
    this.watches.push(read);
  }
  refresh() {
    for (const watch of this.watches) watch();
  }
  constructor(sections = []) {
    for (const section of sections)
      for (const field of section.controls) {
        this.values.set(field.key, field.value ?? "");
        this.definitions.set(field.key, field);
      }
  }
  has() {
    return true;
  }
  keys() {
    return this.values.keys();
  }
  draft(key) {
    return this.values.get(key) ?? "";
  }
  read(key) {
    return this.owners.get(key)?.read() ?? this.draft(key);
  }
  value(key) {
    return String(this.read(key));
  }
  number(key) {
    return Number(this.read(key));
  }
  flag(key) {
    return Boolean(this.read(key));
  }
  set(key, value) {
    this.values.set(key, value);
    const owner = this.owners.get(key);
    if (owner && owner.read() !== value) owner.write(value);
    return value;
  }
  connect(key, owner) {
    this.owners.set(key, owner);
  }
  onChange(key, action) {
    const list = this.callbacks.get(key) ?? new Set();
    list.add(action);
    this.callbacks.set(key, list);
  }
  onAction(key, action) {
    this.actions.set(key, action);
  }
  run(key) {
    return this.actions.get(key)?.();
  }
  disable(key, disabled) {
    this.disabled.set(key, disabled);
  }
  isDisabled(key) {
    return this.disabled.get(key) ?? false;
  }
  text(key, value) {
    if (value !== undefined) this.outputs.set(key, value);
    return this.statuses.get(key)?.() ?? this.outputs.get(key) ?? "";
  }
  validate(key) {
    const value = Number(this.draft(key));
    let definition;
    try {
      definition = control(key);
    } catch {}
    return (
      Number.isFinite(value) &&
      this.draft(key) !== "" &&
      (definition?.min === undefined || value >= definition.min) &&
      (definition?.max === undefined || value <= definition.max)
    );
  }
  edit(key, value) {
    const definition = this.definitions.get(key) ?? control(key);
    if (definition.kind === "number") {
      const numeric = Number(value);
      if (
        value === "" ||
        !Number.isFinite(numeric) ||
        (definition.min !== undefined && numeric < definition.min) ||
        (definition.max !== undefined && numeric > definition.max)
      )
        return false;
    }
    if (this.owners.has(key))
      this.owners.get(key).write(definition.kind === "number" ? Number(value) : value);
    else {
      this.values.set(key, value);
      for (const callback of this.callbacks.get(key) ?? []) callback();
    }
    return true;
  }
}
