import { getJSON } from './io.js';

export let mainScene = {};
export const gameObjects = [];

const projectRoot = new URL('../', import.meta.url);
let scripts = [];
let lastTime;

export async function init(scene) {
    const nextScene = await getJSON(`./src/scenes/${scene}.scene`);
    const nextScripts = await loadScripts(nextScene);

    mainScene = nextScene;
    scripts = nextScripts;
    lastTime = undefined;
    gameObjects.push(mainScene.gameObjects);
}

async function loadScripts(scene) {
    const modules = new Map();
    const attachments = [];
    for (const [name, object] of Object.entries(scene.gameObjects)) {
        const script = object.components?.script;
        if (script == null) continue;
        attachments.push(loadAttachment(name, object, scene, script, modules));
    }
    return Promise.all(attachments);
}

async function loadAttachment(name, object, scene, script, modules) {
    const { source, properties = {} } = script;
    if (typeof source !== 'string' || !source.trim()) {
        throw new TypeError(`Script on "${name}" needs a non-empty source path.`);
    }
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
        throw new TypeError(`Script properties on "${name}" must be an object.`);
    }

    try {
        const url = new URL(source, projectRoot).href;
        if (!modules.has(url)) modules.set(url, import(url));
        const { update } = await modules.get(url);
        if (typeof update !== 'function') {
            throw new TypeError('Expected an exported update(context) function.');
        }
        return { name, update, context: { object, scene, time: 0, deltaTime: 0, properties, state: {} } };
    } catch (error) {
        throw new Error(`Could not load script "${source}" on "${name}": ${error.message}`, { cause: error });
    }
}

export function updateScripts(time) {
    const deltaTime = lastTime === undefined ? 0 : Math.max(0, time - lastTime);
    lastTime = time;

    for (const { name, update, context } of scripts) {
        context.time = time;
        context.deltaTime = deltaTime;
        const result = update(context);
        if (result && typeof result.then === 'function') {
            Promise.resolve(result).catch(() => {});
            throw new TypeError(`Script on "${name}" must update synchronously.`);
        }
    }
}
