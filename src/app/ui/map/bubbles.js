/* ============================================================================
 * ipsense · 地图模块 · 世界气泡地图（全球分布图层）
 * ----------------------------------------------------------------------------
 * 呈现方式按用户 2026-12-10 提供的参考图「方案A · 世界气泡地图」：
 *   · 陆地轮廓做底，气泡大小 = 访问量；
 *   · 单色气泡、无连线、无雷达、不堆标签 —— 画面干净，热点自己会跳出来；
 *   · 悬停时才浮出「地区名 + 次数」，点击下钻该地区的来源 IP 明细。
 *
 * 合规红线：陆地只表达「该经纬格是否在陆地上」，
 *   ⛔ 不含也不绘制任何国界 / 省界 / 国名 / 国家码；边界一律以官方地图为准。
 *   数据源 @svg-maps/world（CC-BY-4.0，源自 MapSVG），署名见 #geoNote。
 *
 * 有 KEY 时本图层不接 SDK 底图 —— 气泡图的价值就在「干净的陆地剪影 + 气泡」，
 * 底图越花越读不出数量。所以这里始终用自绘陆地掩膜，坐标走注入的 projector。
 * ========================================================================== */
(function (root) {
  'use strict';

  var NS = root.IPSENSE_MAP = root.IPSENSE_MAP || {};

  /* 配色：跟随软件主色（style.css 的 --blue:#3b82f6 / --cyan:#22d3ee）。
   * 12-10 用户拍板「世界分布的地图颜色改成我的颜色风格」→ 由原来的深靛蓝+紫
   * 改成与整站一致的蓝青系。这里是地图配色唯一的定义处，改色只改这里。
   * 气泡在蓝色陆地上要跳得出来，所以主体走「中心亮青 → 边缘主蓝」的径向渐变，
   * 描边用更亮的冰蓝，而不是靠纯色对比。 */
  var COL = {
    bgTop: '#0a1830',
    bgBot: '#060d1c',
    land: 'rgba(52,84,140,.55)',
    coast: 'rgba(120,170,235,.40)',
    grid: 'rgba(110,150,220,.07)',
    bubble: '#3b82f6',
    bubbleCore: '#7dd3fc',
    bubbleStroke: '#7dd3fc',
    bubbleHi: '#bae6fd',
    tipBg: 'rgba(8,16,34,.90)',
    tipStroke: 'rgba(125,211,252,.55)',
    tipText: '#e0f2fe'
  };
  var R_MIN = 2.4, R_MAX = 13;

  /* 视图缩放上限。气泡半径是**固定屏幕像素**、不随缩放变化（否则放大后气泡会糊成一片），
   * 缩放只改变「地图点落在画布哪里」—— 放大就是让密集的点散开，好点中、看准位置。 */
  var MAX_ZOOM = 14;

  function cloneBounds(b) {
    return { latMin: b.latMin, latMax: b.latMax, lngMin: b.lngMin, lngMax: b.lngMax };
  }

  /** 把窗口夹回全图范围内，且不改变它的经纬跨度（跨度由缩放决定，位置由平移决定） */
  function clampView(v, b) {
    var fullLng = b.lngMax - b.lngMin, fullLat = b.latMax - b.latMin;
    var sLng = Math.min(fullLng, v.lngMax - v.lngMin);
    var sLat = Math.min(fullLat, v.latMax - v.latMin);
    var lngMin = Math.max(b.lngMin, Math.min(b.lngMax - sLng, v.lngMin));
    var latMin = Math.max(b.latMin, Math.min(b.latMax - sLat, v.latMin));
    return { latMin: latMin, latMax: latMin + sLat, lngMin: lngMin, lngMax: lngMin + sLng };
  }

  /**
   * @param {Object} opts
   *   canvas     HTMLCanvasElement
   *   projector  function (lat, lng) -> [x, y] | null   （缺省用等距圆柱）
   *   bounds     {latMin,latMax,lngMin,lngMax}         （缺省用全球窗口）
   */
  function BubbleMap(opts) {
    this.canvas = opts.canvas;
    this.projector = opts.projector || null;
    this.bounds = opts.bounds || NS.WORLD_BOUNDS;
    this.view = cloneBounds(this.bounds);   // 当前可见窗口（缩放 / 平移改的是它）
    this.zoom = 1;
    this.regions = [];
    this.max = 1;
    this.hits = [];
    this.hover = null;
    this._bg = null;
    this.stats = { bubbles: 0, total: 0 };
  }

  BubbleMap.prototype.setProjector = function (fn) { this.projector = fn; };

  /* ---- 视图：缩放 / 平移 / 复位 ----
   * 全部只改 this.view（经纬窗口），投影、陆地掩膜、气泡位置都从这个窗口算，
   * 所以三者永远对齐 —— 不需要额外的 canvas 变换，气泡半径也就天然保持屏幕像素不变。 */

  /** 以画布像素 (x, y) 为锚点缩放：缩放前后该点对应的经纬度不变 */
  BubbleMap.prototype.zoomAt = function (x, y, factor) {
    var s = this._size;
    if (!s || !(factor > 0)) return false;
    var v = this.view, b = this.bounds;
    var fullLng = b.lngMax - b.lngMin, fullLat = b.latMax - b.latMin;
    var curLng = v.lngMax - v.lngMin, curLat = v.latMax - v.latMin;
    var z = Math.max(1, Math.min(MAX_ZOOM, (fullLng / curLng) * factor));
    if (Math.abs(z - fullLng / curLng) < 1e-6) return false;   // 已到极限
    var nLng = fullLng / z, nLat = fullLat / z;
    var fx = Math.max(0, Math.min(1, x / s.w)), fy = Math.max(0, Math.min(1, y / s.h));
    var aLng = v.lngMin + fx * curLng, aLat = v.latMax - fy * curLat;
    this.view = clampView({
      lngMin: aLng - fx * nLng, lngMax: aLng - fx * nLng + nLng,
      latMax: aLat + fy * nLat, latMin: aLat + fy * nLat - nLat
    }, b);
    this.zoom = fullLng / (this.view.lngMax - this.view.lngMin);
    return true;
  };

  /** 按画布像素位移平移（拖拽用） */
  BubbleMap.prototype.panBy = function (dx, dy) {
    var s = this._size;
    if (!s) return false;
    var v = this.view;
    var dLng = -dx / s.w * (v.lngMax - v.lngMin);
    var dLat = dy / s.h * (v.latMax - v.latMin);
    if (!dLng && !dLat) return false;
    this.view = clampView({
      lngMin: v.lngMin + dLng, lngMax: v.lngMax + dLng,
      latMin: v.latMin + dLat, latMax: v.latMax + dLat
    }, this.bounds);
    return true;
  };

  BubbleMap.prototype.resetView = function () {
    this.view = cloneBounds(this.bounds);
    this.zoom = 1;
  };

  BubbleMap.prototype.isDefaultView = function () {
    var v = this.view, b = this.bounds;
    return Math.abs(v.lngMin - b.lngMin) < 1e-6 && Math.abs(v.latMin - b.latMin) < 1e-6 &&
           Math.abs(v.lngMax - b.lngMax) < 1e-6 && Math.abs(v.latMax - b.latMax) < 1e-6;
  };

  /** regions: [{ lat, lng, count, name, scope }] */
  BubbleMap.prototype.setData = function (regions) {
    this.regions = (regions || []).filter(function (r) {
      return r && r.lat != null && r.lng != null;
    });
    // 后端按 count 倒序返回，但不做这个假设
    this.max = this.regions.reduce(function (a, r) {
      return Math.max(a, Number(r.count) || 0);
    }, 1);
    this.stats.bubbles = this.regions.length;
    this.stats.total = this.regions.reduce(function (a, r) {
      return a + (Number(r.count) || 0);
    }, 0);
  };

  BubbleMap.prototype.project = function (lat, lng) {
    if (this.projector) {
      var p;
      try { p = this.projector(lat, lng); } catch (e) { p = null; }
      if (p && isFinite(p[0]) && isFinite(p[1])) return p;
    }
    var s = this._size;
    if (!s) return null;
    return NS.proj(lat, lng, this.view, s.w, s.h);
  };

  /** 半径：sqrt 映射 —— 面积与访问量成正比，这是气泡图该有的比例 */
  BubbleMap.prototype.radiusOf = function (count) {
    var v = Math.sqrt(Math.max(0, Number(count) || 0) / Math.max(1, this.max));
    return R_MIN + (R_MAX - R_MIN) * v;
  };

  /** 陆地底图：离屏缓存，尺寸与视图窗口都不变就复用，避免每次刷新都重画 6 万格 */
  BubbleMap.prototype._landLayer = function (w, h, dpr) {
    var b = this.view;
    var key = w + 'x' + h + '@' + dpr + '#' +
      b.lngMin + ',' + b.lngMax + ',' + b.latMin + ',' + b.latMax;
    if (this._bg && this._bg.key === key) return this._bg.img;
    var G = NS.GEO_LAND;
    this._bg = NS.offscreen(key, w, h, dpr, function (c) {
      var bg = c.createLinearGradient(0, 0, 0, h);
      bg.addColorStop(0, COL.bgTop); bg.addColorStop(1, COL.bgBot);
      c.fillStyle = bg; c.fillRect(0, 0, w, h);
      // 线性映射直接算，避免每格都让 NS.proj 建一个数组（放大后可见格数不变，但调用量仍大）
      var kx = w / (b.lngMax - b.lngMin), ox = -b.lngMin * kx;
      var ky = h / (b.latMax - b.latMin), oy = b.latMax * ky;
      function X(lng) { return lng * kx + ox; }
      function Y(lat) { return oy - lat * ky; }
      // 只画极淡的经纬网，不绘制任何国界 / 省界
      c.strokeStyle = COL.grid; c.lineWidth = 1;
      c.beginPath();
      var step = 30, lng, lat, x, y;
      for (lng = Math.ceil(b.lngMin / step) * step; lng <= b.lngMax; lng += step) {
        x = X(lng); c.moveTo(x, 0); c.lineTo(x, h);
      }
      for (lat = Math.ceil(b.latMin / step) * step; lat <= b.latMax; lat += step) {
        y = Y(lat); c.moveTo(0, y); c.lineTo(w, y);
      }
      c.stroke();
      var g = G.grid;
      if (!g) return;   // 掩膜缺失 → 只有底色，不画陆地
      var st = G.step, j, i, run, x0, x1, y0, y1, la, lo, xa, xb, ya, yb, row, il, ir;
      // 只处理可见行：放大后可见行数变少，重画反而更快
      var jTop = Math.max(0, Math.floor((G.latTop - b.latMax) / st) - 1);
      var jBot = Math.min(G.nlat - 1, Math.ceil((G.latTop - b.latMin) / st) + 1);
      // 陆地色块：按行合并连续陆地格，减少 fillRect 次数
      c.fillStyle = COL.land;
      for (j = jTop; j <= jBot; j++) {
        la = G.latTop - (j + 0.5) * st;
        row = g[j];
        y0 = Y(la + st / 2);
        y1 = Y(la - st / 2);
        i = 0;
        while (i < G.nlon) {
          if (!row[i]) { i++; continue; }
          run = i;
          while (i < G.nlon && row[i]) i++;
          x0 = X(-180 + run * st);
          x1 = X(-180 + i * st);
          if (x1 < 0 || x0 > w) continue;   // 整段都在可见区外
          c.fillRect(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0));
        }
      }
      // 海岸轮廓高光：陆地格的四邻若是海洋 / 越界，沿该边画一条亮线
      c.strokeStyle = COL.coast; c.lineWidth = 1; c.beginPath();
      for (j = jTop; j <= jBot; j++) {
        row = g[j];
        la = G.latTop - (j + 0.5) * st;
        ya = Y(la + st / 2);
        yb = Y(la - st / 2);
        for (i = 0; i < G.nlon; i++) {
          if (!row[i]) continue;
          lo = -180 + (i + 0.5) * st;
          xa = X(lo - st / 2);
          xb = X(lo + st / 2);
          if (xb < 0 || xa > w) continue;   // 整格都在可见区外
          if (j === 0 || !g[j - 1][i]) { c.moveTo(xa, ya); c.lineTo(xb, ya); }
          if (j === G.nlat - 1 || !g[j + 1][i]) { c.moveTo(xa, yb); c.lineTo(xb, yb); }
          il = i === 0 ? G.nlon - 1 : i - 1;
          ir = i === G.nlon - 1 ? 0 : i + 1;
          if (!row[il]) { c.moveTo(xa, ya); c.lineTo(xa, yb); }
          if (!row[ir]) { c.moveTo(xb, ya); c.lineTo(xb, yb); }
        }
      }
      c.stroke();
    });
    return this._bg.img;
  };

  BubbleMap.prototype.draw = function () {
    var s = NS.canvas2d(this.canvas);
    if (!s) return;
    this._size = s;
    var ctx = s.ctx, w = s.w, h = s.h, self = this;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(this._landLayer(w, h, s.dpr), 0, 0, w, h);
    this.hits.length = 0;

    // 大气泡先画、小气泡后画：省中心点本就集中，小的压在上面才点得到
    var order = this.regions.slice().sort(function (a, b) {
      return (Number(b.count) || 0) - (Number(a.count) || 0);
    });
    order.forEach(function (r) {
      var p = self.project(r.lat, r.lng);
      if (!p) return;
      var rad = self.radiusOf(r.count);
      // 落在可见区外的气泡不画也不参与命中（放大后尤其重要）
      if (p[0] < -rad - 8 || p[0] > w + rad + 8 || p[1] < -rad - 8 || p[1] > h + rad + 8) return;
      var isHover = self.hover === r;
      // 外圈柔光
      ctx.globalAlpha = isHover ? 0.30 : 0.14;
      ctx.fillStyle = COL.bubble;
      ctx.beginPath(); ctx.arc(p[0], p[1], rad + 3, 0, Math.PI * 2); ctx.fill();
      // 主体：中心亮青 → 边缘主蓝的径向渐变（比纯色更立体，也更容易从蓝色陆地上跳出来）
      var grad = ctx.createRadialGradient(
        p[0] - rad * 0.32, p[1] - rad * 0.32, rad * 0.08,
        p[0], p[1], rad
      );
      grad.addColorStop(0, COL.bubbleCore);
      grad.addColorStop(1, COL.bubble);
      ctx.globalAlpha = isHover ? 0.92 : 0.72;
      ctx.fillStyle = grad;
      ctx.beginPath(); ctx.arc(p[0], p[1], rad, 0, Math.PI * 2); ctx.fill();
      // 描边
      ctx.globalAlpha = isHover ? 1 : 0.85;
      ctx.strokeStyle = isHover ? COL.bubbleHi : COL.bubbleStroke;
      ctx.lineWidth = isHover ? 1.8 : 1.2;
      ctx.beginPath(); ctx.arc(p[0], p[1], rad, 0, Math.PI * 2); ctx.stroke();
      ctx.globalAlpha = 1;
      self.hits.push({ x: p[0], y: p[1], r: rad, data: r });
    });

    // 悬停浮层：地区名 + 次数。平常不画，保持画面干净
    if (this.hover) {
      var hp = this.project(this.hover.lat, this.hover.lng);
      if (hp) {
        var txt = this.hover.name + '  ' + NS.num(this.hover.count);
        ctx.font = '11px sans-serif';
        var tw = ctx.measureText(txt).width + 14;
        var bx = Math.min(w - tw - 6, Math.max(6, hp[0] + 12));
        var by = Math.max(22, hp[1] - 10);
        ctx.fillStyle = COL.tipBg;
        ctx.strokeStyle = COL.tipStroke; ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.rect(bx, by - 15, tw, 21);
        ctx.fill(); ctx.stroke();
        ctx.fillStyle = COL.tipText;
        ctx.fillText(txt, bx + 7, by);
      }
    }
  };

  /** 命中测试：优先命中半径更小的（避免大气泡吃掉旁边的小气泡） */
  BubbleMap.prototype.hitTest = function (x, y) {
    var best = null, bd = 1e9;
    for (var i = 0; i < this.hits.length; i++) {
      var p = this.hits[i];
      var d = Math.sqrt((x - p.x) * (x - p.x) + (y - p.y) * (y - p.y));
      // 命中圈不小于 9px：小气泡缩小后仍然好点
      var reach = Math.max(p.r + 4, 9);
      if (d <= reach && d - p.r < bd) { bd = d - p.r; best = p; }
    }
    return best;
  };

  BubbleMap.prototype.setHover = function (x, y) {
    var hit = (x == null) ? null : this.hitTest(x, y);
    var next = hit ? hit.data : null;
    if (next !== this.hover) { this.hover = next; return true; }
    return false;
  };

  NS.BubbleMap = BubbleMap;
  NS.BUBBLE_COLORS = COL;

})(window);
