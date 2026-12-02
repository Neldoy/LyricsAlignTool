/* deps.js — 经典脚本桥接层：从 window 取 api.js / wave.js 暴露的构造器与接口。
 * api.js / wave.js 在主题 1B 中仍是经典脚本（由 index.html 先加载）；
 * 主题 2 会把它们改成真正的 ES 模块，届时这里换成 import 即可。 */
'use strict';

export const Api = window.Api;
export const WaveView = window.WaveView;
export const WordBar = window.WordBar;
