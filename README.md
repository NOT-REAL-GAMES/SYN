# SYN

> The all-purpose, all-Javascript 3D engine

---

## Scene lights

Add a point light to an object's `components` inside `gameObjects`. Its position follows the object's world transform, including any parent. `radius` defaults to `100` scene units. RGB values above `1` make the light brighter, and `enabled: false` turns it off.

`size` is the emitter radius in world units. Larger emitters soften shadow edges, especially as a shadow travels farther from what casts it. A size of `0`, the default, uses the small fixed shadow filter. Scripts can animate `size` like any other light property.

```json
{
    "testLight": {
        "transform": {
            "parent": "seconds",
            "position": [-24, 0.65, -10],
            "rotation": [0, 0, 0],
            "scale": [1, 1, 1]
        },
        "components": {
            "light": { "type": "point", "color": [2.2, 0.88, 0.35], "radius": 16, "size": 0.35 },
            "script": { "source": "./src/scripts/flicker.js" }
        }
    }
}
```

Point lights cast shadows up to the device's shadow-map layer limit. The first three scene point lights also cast shadows within parallax materials.

## Scene scripts

Set `components.script.source` to a JavaScript module path relative to the project root. The module exports a synchronous `update` function that runs before SYN evaluates transforms and packs the light data for that frame.

```js
export function update({ object, time }) {
    object.components.light.color[0] = 2 + Math.sin(time / 90);
}
```

`object` is the attached scene object and `scene.gameObjects` gives access to the other objects. `time` is the frame's wall-clock timestamp and `deltaTime` is the elapsed time since the previous update, both in milliseconds. `properties` contains the optional `components.script.properties` object, and `state` starts as an empty object for each attachment and persists between updates.

Scripts can edit transforms, camera field of view, and light values for the current frame. Meshes, materials, and script attachments load with the scene.

