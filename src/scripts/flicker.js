export function update({ object, time, state }) {
    const { color } = object.components.light;
    const baseColor = state.baseColor ??= [...color];
    const seconds = time / 1000;
    const intensity = 0.86 + 0.12 * Math.sin(seconds * 17) +
        0.08 * Math.sin(seconds * 31 + 0.7) + 0.05 * Math.sin(seconds * 47 + 1.3);

    for (let channel = 0; channel < color.length; channel++) {
        color[channel] = baseColor[channel] * intensity;
    }
}
