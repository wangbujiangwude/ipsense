/* ============================================================================
 * ipsense · 地图模块 · core
 * ----------------------------------------------------------------------------
 * 地图相关的代码从 app.js 抽出来独立成文件，统一挂在 window.IPSENSE_MAP 上。
 *
 * 为什么不是 ES Module：
 *   gateway.py 的 render_index() 把 CSS / JS 全部内联进单个 HTML 下发，
 *   <script type="module"> 无法在 inline 脚本里 import。所以用
 *   「独立文件 + 全局命名空间」的方式拆分，gateway 按 MAP_FILES 顺序内联。
 *   好处：模块边界清晰、可单独测试、不引入构建步骤、不破坏单文件离线预览。
 *
 * 加载顺序见 map/index.js 的 MAP_FILES。
 * ========================================================================== */
(function (root) {
  'use strict';

  var NS = root.IPSENSE_MAP = root.IPSENSE_MAP || {};

  NS.VERSION = '3.0.0';

  /* ---- 数值工具 ---- */
  NS.clamp = function (v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); };
  NS.lerp = function (a, b, t) { return a + (b - a) * t; };
  NS.smooth = function (t) { t = NS.clamp(t, 0, 1); return t * t * (3 - 2 * t); };
  NS.easeOut = function (t) { t = NS.clamp(t, 0, 1); return 1 - (1 - t) * (1 - t) * (1 - t); };
  NS.easeIn = function (t) { t = NS.clamp(t, 0, 1); return t * t * t; };

  /** 数字千分位。与 app.js 的 num() 保持一致，避免两处格式化不一致。 */
  NS.num = function (n) {
    n = Number(n) || 0;
    return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  };

  /* ---- 颜色 ---- */
  /** '#rrggbb' → 'rgba(r,g,b,a)' */
  NS.rgba = function (hex, a) {
    var h = String(hex || '#ffffff').replace('#', '');
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var n = parseInt(h, 16);
    if (!isFinite(n)) return 'rgba(255,255,255,' + a + ')';
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
  };

  /** 两个 '#rrggbb' 之间线性插值，返回 'rgb(r,g,b)' */
  NS.mix = function (c1, c2, t) {
    function p(h) {
      h = String(h || '#ffffff').replace('#', '');
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      var n = parseInt(h, 16);
      return isFinite(n) ? [(n >> 16) & 255, (n >> 8) & 255, n & 255] : [255, 255, 255];
    }
    var a = p(c1), b = p(c2);
    t = NS.clamp(t, 0, 1);
    return 'rgb(' + Math.round(a[0] + (b[0] - a[0]) * t) + ',' +
                    Math.round(a[1] + (b[1] - a[1]) * t) + ',' +
                    Math.round(a[2] + (b[2] - a[2]) * t) + ')';
  };

  /* ---- Canvas ---- */
  /**
   * 取得 canvas 的 2D 上下文并按 devicePixelRatio 设置变换。
   * 只有尺寸真的变了才重置画布（重置会清空并触发一次昂贵的全量重绘）。
   */
  NS.canvas2d = function (el) {
    if (!el) return null;
    var dpr = root.devicePixelRatio || 1;
    var w = el.clientWidth || 600, h = el.clientHeight || 340;
    var pw = Math.round(w * dpr), ph = Math.round(h * dpr);
    if (el.width !== pw || el.height !== ph) { el.width = pw; el.height = ph; }
    var ctx = el.getContext('2d');
    if (!ctx) return null;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { el: el, ctx: ctx, w: w, h: h, dpr: dpr };
  };

  /** 离屏 canvas 缓存：key 不变就复用同一张图，避免每次刷新都重画。 */
  NS.offscreen = function (key, w, h, dpr, paint) {
    var off = document.createElement('canvas');
    off.width = Math.max(1, Math.round(w * dpr));
    off.height = Math.max(1, Math.round(h * dpr));
    var c = off.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    paint(c, w, h);
    return { key: key, img: off };
  };

  /* ---- 确定性伪随机（固定种子，保证每帧复用同一张离屏图、不闪烁） ---- */
  NS.rng = function (seed) {
    var s = (seed >>> 0) || 1;
    return function () {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
  };

  /* ---- 极简事件总线：模块之间不直接互相引用 ---- */
  function Emitter() { this._h = {}; }
  Emitter.prototype.on = function (name, fn) {
    (this._h[name] = this._h[name] || []).push(fn);
    return this;
  };
  Emitter.prototype.emit = function (name, a, b, c) {
    var list = this._h[name];
    if (!list) return;
    for (var i = 0; i < list.length; i++) {
      try { list[i](a, b, c); } catch (e) { /* 单个订阅者出错不影响其它 */ }
    }
  };
  NS.Emitter = Emitter;

  /* ---- 频率色阶：全站唯一数据源（弧线 / 气泡 / 图例共用，改色只改这里） ---- */
  NS.ARC_LEVELS = 5;
  NS.ARC_HEAT = ['#22d3ee', '#38bdf8', '#818cf8', '#f59e0b', '#ef4444'];
  NS.ARC_TIER_IDS = [1, 2, 3, 4, 5];
  /** 每档的线宽 cw 与不透明度 a */
  NS.ARC_TIER = {
    1: { cw: 1.0, a: 0.42 },
    2: { cw: 1.3, a: 0.54 },
    3: { cw: 1.7, a: 0.68 },
    4: { cw: 2.1, a: 0.82 },
    5: { cw: 2.6, a: 0.95 }
  };

  /**
   * 按「本图内相对连接频率」分 5 档：对 log1p(n) 做 min/max 归一化。
   * 相对归一保证任意时间范围下颜色都能拉开：最高频必为红、最低频必为青；
   * 全部来源频率相同时统一落中档，避免整张图全红或全青。
   */
  NS.assignTier = function (list, key) {
    if (!list || !list.length) return list;
    key = key || 'n';
    var logs = list.map(function (b) {
      return Math.log1p(Math.max(0, Number(b[key]) || 0));
    });
    var lo = Math.min.apply(null, logs), hi = Math.max.apply(null, logs);
    var span = hi - lo;
    list.forEach(function (b, i) {
      var r = span > 1e-6 ? (logs[i] - lo) / span : 0.5;
      b.heat = r;
      b.tier = Math.max(1, Math.min(NS.ARC_LEVELS, 1 + Math.floor(r * NS.ARC_LEVELS)));
    });
    return list;
  };

})(window);
