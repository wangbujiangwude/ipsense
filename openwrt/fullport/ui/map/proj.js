/* ============================================================================
 * ipsense · 地图模块 · 投影与弧线几何
 * ----------------------------------------------------------------------------
 * 两条投影路径：
 *   ① 无 KEY 的 Canvas 降级路径：等距圆柱投影（proj），窗口以本机经度为中心；
 *   ② 有 KEY 的 SDK 合规底图：坐标交给引擎原生投影（engine.project）。
 * 弧线几何（贝塞尔控制点、跨日期变更线裁剪）两条路径共用同一批采样点，
 * 这是「光点必须落在弧线上」的唯一保证。
 * ========================================================================== */
(function (root) {
  'use strict';

  var NS = root.IPSENSE_MAP = root.IPSENSE_MAP || {};

  /* ---- 视图窗口 ---- */
  NS.WORLD_BOUNDS = { latMin: -58, latMax: 80, lngMin: -180, lngMax: 180 };
  NS.CN_BOUNDS = { latMin: 17, latMax: 54, lngMin: 73, lngMax: 136 };

  /**
   * 以本机经度为中心的 360° 窗口。
   * 旧窗口固定 [-180,180]，跨国际日期变更线的长弧被切成两半、分别落在画布最左/最右，
   * 看起来就是线画到一半断了。改成中心窗口后，每条弧按最短经度差展开到同一个
   * 连续区间，被切开的两段在窗口内自然首尾相接。
   */
  NS.worldCenteredBounds = function (home) {
    var c = Number(home && home.lng) || 114.06;
    return {
      latMin: NS.WORLD_BOUNDS.latMin, latMax: NS.WORLD_BOUNDS.latMax,
      lngMin: c - 180, lngMax: c + 180
    };
  };

  /** 等距圆柱投影：经纬度 → 画布像素 */
  NS.proj = function (lat, lng, b, w, h) {
    return [((lng - b.lngMin) / (b.lngMax - b.lngMin)) * w,
            ((b.latMax - lat) / (b.latMax - b.latMin)) * h];
  };

  /** 把经度归一化到以 center 为中心的 [-180,180] 窗口 */
  NS.unwrapTo = function (lng, center) {
    var x = Number(lng) || 0, c = Number(center) || 0;
    while (x - c > 180) x -= 360;
    while (x - c < -180) x += 360;
    return x;
  };

  /* ---- 弧线控制点 ---- */
  function geoDist(a, b) {
    var dLng = b.lng - a.lng;
    if (dLng > 180) dLng -= 360;
    else if (dLng < -180) dLng += 360;
    var dLat = b.lat - a.lat;
    var k = Math.max(0.35, Math.cos((a.lat + b.lat) / 2 * Math.PI / 180));
    var vx = dLng * k;
    return {
      dLng: dLng, dLat: dLat, k: k, vx: vx, vy: dLat,
      dist: Math.max(0.001, Math.sqrt(vx * vx + dLat * dLat))
    };
  }
  NS.geoDist = geoDist;

  /**
   * 三次贝塞尔控制点。
   * 弯曲高度严格与距离成比例、无下限、按视图封顶 —— 近距离几乎是直线，
   * 远距离才是优雅长弧；统一取连线左法向，从四周呈放射状汇聚到本机。
   * 偏移取 2h/3，使 t=0.5 处顶点偏离仍为 0.5h，视觉弯曲幅度不变。
   */
  NS.arcControl = function (from, to, scope, bend) {
    var d = geoDist(from, to);
    bend = Math.max(0.04, Math.min(0.28, bend == null ? 0.16 : bend));
    var cap = scope === 'overseas' ? 20 : 3.5;
    var h = Math.min(cap, d.dist * bend * (scope === 'overseas' ? 1.35 : 1));
    // 同省 / 同城短弧给一个很小的可见弧度，但不设硬下限
    //（1.0.4 的 1.2° 下限会让短线鼓出比自身还大的回环）
    if (d.dist > 0.6 && h < 0.12) h = 0.12;
    var nx = -d.vy / d.dist, ny = d.vx / d.dist;
    var off = 2 * h / 3, dLat = to.lat - from.lat, dLng = d.dLng;
    return {
      from: { lat: from.lat, lng: from.lng },
      to: { lat: to.lat, lng: from.lng + dLng },
      c1: { lat: from.lat + dLat / 3 + ny * off, lng: from.lng + dLng / 3 + nx * off / d.k },
      c2: { lat: from.lat + dLat * 2 / 3 + ny * off, lng: from.lng + dLng * 2 / 3 + nx * off / d.k },
      // 采样点按距离自适应：长弧最多 64 段；跨 ±180° 的长弧加密到 96
      n: Math.max(24, Math.min(d.dist > 90 ? 96 : 64, Math.round(d.dist * 1.5) + 24))
    };
  };

  NS.bezierAt = function (g, t) {
    var u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
    return {
      lat: a * g.from.lat + b * g.c1.lat + c * g.c2.lat + d * g.to.lat,
      lng: a * g.from.lng + b * g.c1.lng + c * g.c2.lng + d * g.to.lng
    };
  };

  /* ---- 跨日期变更线处理 ---- */
  /** Canvas 主窗口：把点归一化到 [base-180, base+180]，跨缝处切断 */
  NS.wrapSegs = function (pts, base) {
    base = base || 0;
    var segs = [], cur = [], i, p, lng, q, prev, edge;
    for (i = 0; i < pts.length; i++) {
      p = pts[i]; lng = p.lng;
      while (lng - base > 180) lng -= 360;
      while (lng - base < -180) lng += 360;
      q = { lat: p.lat, lng: lng };
      if (cur.length && Math.abs(q.lng - cur[cur.length - 1].lng) > 180) {
        prev = cur[cur.length - 1];
        edge = prev.lng > base ? base + 180 : base - 180;
        cur.push({ lat: (prev.lat + q.lat) / 2, lng: edge });
        segs.push(cur);
        cur = [{ lat: (prev.lat + q.lat) / 2, lng: (edge > base ? base - 180 : base + 180) }, q];
      } else cur.push(q);
    }
    if (cur.length > 1) segs.push(cur);
    return segs;
  };

  var SEAM_EPS = 0.001;
  function seamPoint(a, b, bound, lo, hi) {
    var d = b.lng - a.lng;
    var f = Math.abs(d) < 1e-9 ? 0 : (bound - a.lng) / d;
    f = Math.max(0, Math.min(1, f));
    return {
      lat: a.lat + (b.lat - a.lat) * f,
      lng: Math.max(lo + SEAM_EPS, Math.min(hi - SEAM_EPS, bound))
    };
  }
  function clipToWindow(pts, lo, hi) {
    var out = [], cur = [], i, a, b, inA, inB, edge, p1, p2;
    function inside(x) { return x >= lo && x <= hi; }
    for (i = 1; i < pts.length; i++) {
      a = pts[i - 1]; b = pts[i];
      inA = inside(a.lng); inB = inside(b.lng);
      if (inA && !cur.length) cur.push({ lat: a.lat, lng: a.lng });
      if (inA && inB) {
        cur.push({ lat: b.lat, lng: b.lng });
      } else if (inA && !inB) {
        edge = b.lng > hi ? hi : lo;
        cur.push(seamPoint(a, b, edge, lo, hi));
        if (cur.length > 1) out.push(cur);
        cur = [];
      } else if (!inA && inB) {
        edge = a.lng < lo ? lo : hi;
        cur = [seamPoint(a, b, edge, lo, hi), { lat: b.lat, lng: b.lng }];
      } else if ((a.lng < lo && b.lng > hi) || (a.lng > hi && b.lng < lo)) {
        p1 = seamPoint(a, b, a.lng < lo ? lo : hi, lo, hi);
        p2 = seamPoint(a, b, a.lng < lo ? hi : lo, lo, hi);
        out.push([p1, p2]);
      }
    }
    if (cur.length > 1) out.push(cur);
    return out;
  }

  /**
   * SDK 合规底图：对 -360 / 0 / +360 三个世界副本各裁剪一次到合法窗口，
   * 跨边界处按线性插值补真实交点，端点收进 (180 - ε)。
   * 两段首尾严格对齐，且所有点都落在 SDK 接受的 [-180,180] 内。
   */
  NS.worldSegs = function (pts) {
    var out = [];
    [-360, 0, 360].forEach(function (off) {
      var shifted = pts.map(function (p) {
        return { lat: p.lat, lng: (Number(p.lng) || 0) + off };
      });
      clipToWindow(shifted, -180, 180).forEach(function (seg) { out.push(seg); });
    });
    if (!out.length) {
      return [pts.map(function (p) {
        var x = ((Number(p.lng) || 0) + 180) % 360;
        if (x < 0) x += 360;
        return { lat: p.lat, lng: x - 180 + SEAM_EPS };
      })];
    }
    return out;
  };

  /** 生成一条弧线的全部采样点，并同时备好两条路径各自的分段 */
  NS.arcPaths = function (from, to, scope, bend) {
    var g = NS.arcControl(from, to, scope, bend), full = [], i;
    for (i = 0; i <= g.n; i++) full.push(NS.bezierAt(g, i / g.n));
    g.full = full;                        // 原始连续采样点（动效沿它插值）
    g.segs = NS.wrapSegs(full);           // Canvas 主窗口
    g.sdkSegs = NS.worldSegs(full);       // SDK 合规底图
    g.cross = g.sdkSegs.length > 1 ? 1 : 0;
    return g;
  };

  /**
   * 沿弧线取参数 t 处的经纬度。
   * 直接复用提交给 SDK geometry 的同一批采样点做线性插值，
   * 经纬度与折线顶点完全一致 → 动效光点必然落在弧线上，不会甩到线外。
   */
  NS.pointAt = function (g, t) {
    var pts = (g && g.full && g.full.length) ? g.full : null;
    if (!pts) return null;
    if (pts.length === 1) return { lat: pts[0].lat, lng: pts[0].lng };
    var f = Math.max(0, Math.min(1, t)) * (pts.length - 1);
    var lo = Math.floor(f), hi = Math.min(pts.length - 1, lo + 1), u = f - lo;
    // seam 两侧经度差 360° 的相邻点不插值，直接取端点，避免光点横穿整幅地图
    if (Math.abs(pts[hi].lng - pts[lo].lng) > 180) u = 0;
    return {
      lat: pts[lo].lat + (pts[hi].lat - pts[lo].lat) * u,
      lng: pts[lo].lng + (pts[hi].lng - pts[lo].lng) * u
    };
  };

})(window);
