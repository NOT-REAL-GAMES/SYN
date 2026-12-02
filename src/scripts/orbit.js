export function update({ object, time, properties }) {
    const { center, radius, phaseOffset } = properties;
    const phase = time / 1400 + phaseOffset;
    const { position } = object.transform;

    position[0] = center[0] + Math.sin(phase) * radius[0];
    position[2] = center[1] + Math.cos(phase) * radius[1];
}
