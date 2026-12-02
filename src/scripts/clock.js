export function update({ scene, time, state }) {
    const { seconds, minutes, hours } = scene.gameObjects;
    const clockTime = state.clockTime ??= new Date();
    clockTime.setTime(time);

    const second = clockTime.getSeconds();
    const minute = clockTime.getMinutes() + second / 60;
    const hour = clockTime.getHours() % 12 + minute / 60;
    seconds.transform.rotation[0] = second * 6;
    minutes.transform.rotation[0] = minute * 6;
    hours.transform.rotation[0] = hour * 30;
}
