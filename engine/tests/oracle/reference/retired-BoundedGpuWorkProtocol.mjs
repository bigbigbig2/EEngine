// Independent historical reference, originally engine/src/gpu/BoundedGpuWorkProtocol.ts at 08495d88d.
// Exact ES2022 output of the former source; only module/asset paths relocated.
/** Preflight the physical allocation while retaining the stream's own counters and layout. */
export function planBoundedGpuWorkStream(input) {
    for (const [name, value] of [
        ["name", input.name],
        ["producer", input.producer],
        ["gpuConsumer", input.gpuConsumer],
        ["elementAbi", input.elementAbi],
    ]) {
        if (value.trim().length === 0)
            throw new RangeError(`GPU work ${name} is required`);
    }
    for (const [name, value] of [
        ["capacity", input.capacity],
        ["elementBytes", input.elementBytes],
        ["prefixBytes", input.prefixBytes],
        ["maxBufferBytes", input.maxBufferBytes],
        ["maxStorageBindingBytes", input.maxStorageBindingBytes],
    ]) {
        if (!Number.isSafeInteger(value) || value < 0) {
            throw new RangeError(`${input.name} ${name} must be a non-negative safe integer`);
        }
    }
    if (input.elementBytes === 0 || input.maxBufferBytes === 0 || input.maxStorageBindingBytes === 0) {
        throw new RangeError(`${input.name} requires nonzero element size and negotiated limits`);
    }
    if (input.capacity > 0xffffffff) {
        throw new RangeError(`${input.name} capacity exceeds the u32 counter range`);
    }
    if (input.overflow !== "suppress-indirect-output" ||
        (input.execution !== "draw-indirect" && input.execution !== "dispatch-indirect")) {
        throw new RangeError(`${input.name} has unsupported GPU work execution semantics`);
    }
    for (const required of ["attempted", "written", "overflow"]) {
        if (!input.counters.includes(required)) {
            throw new RangeError(`${input.name} is missing the ${required} counter`);
        }
    }
    if (new Set(input.counters).size !== input.counters.length) {
        throw new RangeError(`${input.name} has duplicate counter semantics`);
    }
    const bufferBytes = input.prefixBytes + input.capacity * input.elementBytes;
    if (!Number.isSafeInteger(bufferBytes)) {
        throw new RangeError(`${input.name} work buffer byte length is unsafe`);
    }
    if (bufferBytes > input.maxBufferBytes) {
        throw new RangeError(`${input.name} work buffer exceeds maxBufferSize`);
    }
    if (bufferBytes > input.maxStorageBindingBytes) {
        throw new RangeError(`${input.name} work buffer exceeds maxStorageBufferBindingSize`);
    }
    return Object.freeze({
        name: input.name,
        producer: input.producer,
        gpuConsumer: input.gpuConsumer,
        elementAbi: input.elementAbi,
        capacity: input.capacity,
        elementBytes: input.elementBytes,
        prefixBytes: input.prefixBytes,
        counters: Object.freeze([...input.counters]),
        overflow: input.overflow,
        execution: input.execution,
        bufferBytes,
    });
}
