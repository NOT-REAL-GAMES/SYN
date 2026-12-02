import * as ren from './renderer.js'
import * as io from './io.js'
import * as utils from './utils.js'
import * as math from './math.js'
import * as scenes from './scenes.js'

export {ren, io, utils, math, scenes};

export function update(time = Date.now()) {
    scenes.updateScripts(time);
}
