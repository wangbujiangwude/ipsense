/* ============================================================================
 * ipsense · 地图模块 · 能量涌入动效层
 * ----------------------------------------------------------------------------
 * 设计目标（用户 2026-12-10 要求）：连线的线段用「一股一股能量涌入」来表达。
 *
 * 做法：
 *   · 弧线本体只留一条很暗的底线，表达「这里有连接」；
 *   · 每条弧线上跑着若干个离散的「能量包」，从来源端出发、沿弧线涌向本机；
 *   · 每个能量包 = 一段渐变拖尾（越靠头部越亮越粗）+ 带辉光的头部亮点；
 *   · 能量包之间有间隔 —— 这就是「一股一股」，而不是一条连续流动的线；
 *   · 越靠近本机跑得越快（ease-in），像被吸进去；
 *   · 能量包抵达时本机核心亮度瞬间增强（吸收闪光），⛔ 不是雷达波纹。
 *
 * 合规：这一层只画应用自有数据（IP 来源点 / 连线 / 本机标记），
 *   不绘制任何国界、海岸线或行政区划边界，边界一律以官方底图为准。
 *
 * 坐标来源由外部注入 projector：
 *   · 有 KEY：各引擎原生投影（随 SDK 缩放 / 平移一起移动）；
 *   · 无 KEY：等距圆柱投影（与 Canvas 降级底图同一坐标系）。
 * 两条路径共用 NS.pointAt() 取同一批弧线采样点，光点必然落在弧线上。
 * ========================================================================== */
(function (root) {
  'use strict';

  var NS = root.IPSENSE_MAP = root.IPSENSE_MAP || {};

  /* 能量包参数：按频率档区分，档位越高能量越密、越长、越快 */
  var PULSE = {
    1: { count: 2, len: 0.10, period: 5200, w: 1.5 },
    2: { count: 2, len: 0.13, period: 4400, w: 1.9 },
    3: { count: 3, len: 0.16, period: 3700, w: 2.3 },
    4: { count: 3, len: 0.19, period: 3100, w: 2.8 },
    5: { count: 4, len: 0.22, period: 2600, w: 3.3 }
  };
  var SEG = 9;              // 每个能量包的拖尾段数
  var MAX_PULSES = 520;     // 单帧能量包上限，控制每帧成本
  var BASE_ALPHA = 0.16;    // 弧线底线的亮度（压暗，让能量包成为主角）

  /**
   * @param {Object} opts
   *   canvas     HTMLCanvasElement
   *   projector  function (lat, lng) -> [x, y] | null
   */
  function EnergyLayer(opts) {
    this.canvas = opts.canvas;
    this.projector = opts.projector || null;
    this.arcs = [];
    // 与本机坐标完全重合的来源：只画点、不画弧（见 app.js buildArcs 的 nearPts）
    this.near = [];
    this.home = { lat: 22.54, lng: 114.06, label: '本机' };
    this.hits = [];
    this.enabled = true;
    this.stats = { arcs: 0, pulses: 0, segs: 0 };
  }

  EnergyLayer.prototype.setProjector = function (fn) { this.projector = fn; };

  /** list: [{ lat, lng, n, tier, g, data }] —— g 来自 NS.arcPaths() */
  EnergyLayer.prototype.setArcs = function (list) {
    this.arcs = (list || []).filter(function (p) { return p && p.g; });
    this.stats.arcs = this.arcs.length;
  };

  /** 与本机重合、只画点的来源。结构与 arcs 相同，但没有 g。 */
  EnergyLayer.prototype.setNear = function (list) {
    this.near = (list || []).filter(function (p) { return p && p.lat != null; });
  };

  EnergyLayer.prototype.setHome = function (h) {
    if (!h) return;
    this.home = {
      lat: Number(h.lat) || 22.54,
      lng: Number(h.lng) || 114.06,
      label: h.label || '本机'
    };
  };

  EnergyLayer.prototype.project = function (lat, lng) {
    if (!this.projector) return null;
    var p;
    try { p = this.projector(lat, lng); } catch (e) { return null; }
    return (p && isFinite(p[0]) && isFinite(p[1])) ? p : null;
  };

  /** 画一帧。now 为毫秒时间戳。 */
  EnergyLayer.prototype.draw = function (now) {
    var s = NS.canvas2d(this.canvas);
    if (!s) return;
    var ctx = s.ctx, w = s.w, h = s.h, self = this;
    ctx.clearRect(0, 0, w, h);
    this.hits.length = 0;
    if (!this.enabled || (!this.arcs.length && !this.near.length)) return;

    var home = this.home;
    var hp = this.project(home.lat, home.lng);
    var nSeg = 0, nPulse = 0;
    // 相邻两个采样点在屏幕上隔得比这还远 → 它们一定落在「不同的世界副本」两侧
    // （经度归一化到 [-180,180] 后会从地图最右跳到最左）。这种点对之间不能连线，
    // 否则会画出一条横穿整幅地图的假线 —— 12-10 真机「折返 / 鬼畜」的直接原因。
    var BREAK = Math.max(160, w * 0.55);

    /* ---------- ① 弧线底线：很暗，只表达「这里有连接」 ---------- */
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    NS.ARC_TIER_IDS.forEach(function (tier) {
      var group = self.arcs.filter(function (p) { return p.tier === tier; });
      if (!group.length) return;
      ctx.beginPath();
      group.forEach(function (p) {
        var started = false, prev = null;
        for (var i = 0; i < p.g.full.length; i++) {
          var q = p.g.full[i];
          var xy = self.project(q.lat, NS.unwrapTo(q.lng, home.lng));
          if (!xy) { started = false; prev = null; continue; }
          if (started && prev &&
              (Math.abs(xy[0] - prev[0]) > BREAK || Math.abs(xy[1] - prev[1]) > BREAK)) {
            started = false;                      // 跨世界副本 → 断开重起
          }
          if (!started) { ctx.moveTo(xy[0], xy[1]); started = true; }
          else ctx.lineTo(xy[0], xy[1]);
          prev = xy;
        }
      });
      var T = NS.ARC_TIER[tier], col = NS.ARC_HEAT[tier - 1];
      // 宽辉光
      ctx.globalAlpha = BASE_ALPHA * 0.55;
      ctx.strokeStyle = col; ctx.lineWidth = T.cw * 4.2; ctx.stroke();
      // 主线
      ctx.globalAlpha = BASE_ALPHA * T.a * 1.6;
      ctx.lineWidth = T.cw; ctx.stroke();
    });
    ctx.globalAlpha = 1;

    /* ---------- ② 能量包：沿弧线从来源涌向本机 ---------- */
    var arrive = 0;   // 本机吸收强度：所有能量包中「最接近抵达」的那个
    var pulses = [];
    for (var ai = 0; ai < this.arcs.length; ai++) {
      var p = this.arcs[ai], P = PULSE[p.tier] || PULSE[3];
      for (var c = 0; c < P.count; c++) {
        if (nPulse >= MAX_PULSES) break;
        // 每条弧的每个能量包相位错开，避免全图同步
        var raw = (now / P.period) + c / P.count + (ai * 0.6180339887) % 1;
        var ph = raw - Math.floor(raw);
        pulses.push({ g: p.g, tier: p.tier, ph: ph, len: P.len, w: P.w, col: NS.ARC_HEAT[p.tier - 1] });
        nPulse++;
        // 接近终点（ph→1）时本机变亮
        if (ph > 0.86) arrive = Math.max(arrive, (ph - 0.86) / 0.14);
      }
    }

    // 拖尾：按档分组，每档再从最尾段到最头段逐档加亮加粗。
    // 分组是必须的 —— 一次 stroke 只能用一个 lineWidth，
    // 混在一起画会让低频弧线借用高频弧线的粗细。
    NS.ARC_TIER_IDS.forEach(function (tier) {
      var group = pulses.filter(function (x) { return x.tier === tier; });
      if (!group.length) return;
      var col = NS.ARC_HEAT[tier - 1], wmax = (PULSE[tier] || PULSE[3]).w;
      for (var seg = SEG; seg >= 1; seg--) {
        var u = 1 - seg / (SEG + 1);
        ctx.beginPath();
        for (var k = 0; k < group.length; k++) {
          var pu = group[k];
          // ease-in：越靠近本机越快，像被吸进去
          var head = NS.easeIn(pu.ph);
          var t0 = head - (seg / SEG) * pu.len, t1 = head - ((seg - 1) / SEG) * pu.len;
          if (t1 <= 0 || t0 >= 1) continue;
          t0 = Math.max(0, t0); t1 = Math.min(1, t1);
          var a = NS.pointAt(pu.g, t0), b = NS.pointAt(pu.g, t1);
          if (!a || !b) continue;
          var pa = self.project(a.lat, NS.unwrapTo(a.lng, home.lng));
          var pb = self.project(b.lat, NS.unwrapTo(b.lng, home.lng));
          if (!pa || !pb) continue;
          if (Math.abs(pb[0] - pa[0]) > BREAK || Math.abs(pb[1] - pa[1]) > BREAK) continue;
          ctx.moveTo(pa[0], pa[1]); ctx.lineTo(pb[0], pb[1]);
          nSeg++;
        }
        ctx.globalAlpha = 0.72 * u * u;
        ctx.strokeStyle = seg <= 2 ? '#ffffff' : col;
        ctx.lineWidth = 0.7 + wmax * u;
        ctx.stroke();
      }
    });
    // 头部亮点：带辉光，一次 fill 画完
    ctx.beginPath();
    for (var m = 0; m < pulses.length; m++) {
      var q2 = pulses[m];
      var hd = NS.easeIn(q2.ph);
      if (hd <= 0 || hd >= 1) continue;
      var pt = NS.pointAt(q2.g, hd);
      if (!pt) continue;
      var xy = this.project(pt.lat, NS.unwrapTo(pt.lng, home.lng));
      if (!xy) continue;
      var r = 1.4 + q2.w * 0.42;
      ctx.moveTo(xy[0] + r, xy[1]);
      ctx.arc(xy[0], xy[1], r, 0, Math.PI * 2);
    }
    ctx.shadowColor = '#9fd8ff'; ctx.shadowBlur = 12;
    ctx.globalAlpha = 0.96; ctx.fillStyle = '#ffffff'; ctx.fill();
    ctx.shadowBlur = 0; ctx.globalAlpha = 1;

    /* ---------- ③ 来源点：光晕 + 实心点（弧线端点 + 与本机重合的近距点） ---------- */
    NS.ARC_TIER_IDS.forEach(function (tier) {
      var group = self.arcs.concat(self.near).filter(function (p) { return p.tier === tier; });
      if (!group.length) return;
      var col = NS.ARC_HEAT[tier - 1];
      function dots(extra, mul, alpha) {
        ctx.beginPath();
        group.forEach(function (p) {
          var sp = self.project(p.lat, NS.unwrapTo(p.lng, home.lng));
          if (!sp) return;
          var r = Math.min(7, 2.5 + Math.log(1 + p.n) * 1.4) * mul + extra;
          ctx.moveTo(sp[0] + r, sp[1]);
          ctx.arc(sp[0], sp[1], r, 0, Math.PI * 2);
        });
        ctx.globalAlpha = alpha; ctx.fillStyle = col; ctx.fill(); ctx.globalAlpha = 1;
      }
      dots(4, 1, 0.22);
      dots(0, 0.55, 1);
      group.forEach(function (p) {
        var sp = self.project(p.lat, NS.unwrapTo(p.lng, home.lng));
        if (!sp) return;
        self.hits.push({
          x: sp[0], y: sp[1],
          r: Math.min(11, 4 + Math.log(1 + p.n) * 1.4),
          kind: 'src', data: p
        });
      });
    });

    /* ---------- ④ 本机核心：呼吸光晕 + 吸收闪光 + 对向旋转弧 ---------- */
    if (hp) {
      var ra = (now / 1000) * 0.9;
      var hb = Math.sin(ra * 2.1);
      // 吸收闪光：能量包抵达时核心瞬间变亮（不是雷达，没有向外扩散的环）
      var boost = 1 + 0.9 * arrive;
      ctx.fillStyle = '#3b82f6';
      ctx.globalAlpha = Math.min(0.6, (0.10 + 0.05 * hb) * boost);
      ctx.beginPath(); ctx.arc(hp[0], hp[1], 21 + 3 * hb, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = Math.min(0.7, 0.16 * boost);
      ctx.beginPath(); ctx.arc(hp[0], hp[1], 15, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = Math.min(0.9, 0.32 * boost);
      ctx.beginPath(); ctx.arc(hp[0], hp[1], 8, 0, Math.PI * 2); ctx.fill();
      // 两圈对向旋转弧：用 arc 起止角表达旋转，⛔ 不用 ctx.rotate
      ctx.globalAlpha = 0.85; ctx.strokeStyle = '#9fd8ff'; ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.arc(hp[0], hp[1], 12, ra, ra + 1.9); ctx.stroke();
      ctx.beginPath(); ctx.arc(hp[0], hp[1], 12, ra + Math.PI, ra + Math.PI + 1.9); ctx.stroke();
      ctx.globalAlpha = 0.55; ctx.strokeStyle = '#5db8ff'; ctx.lineWidth = 1.1;
      ctx.beginPath(); ctx.arc(hp[0], hp[1], 17, -ra * 0.7, -ra * 0.7 + 1.1); ctx.stroke();
      ctx.beginPath(); ctx.arc(hp[0], hp[1], 17, -ra * 0.7 + Math.PI, -ra * 0.7 + Math.PI + 1.1); ctx.stroke();
      ctx.globalAlpha = 1; ctx.fillStyle = '#60a5fa';
      ctx.beginPath(); ctx.arc(hp[0], hp[1], 4, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.beginPath(); ctx.arc(hp[0], hp[1], 1.6, 0, Math.PI * 2); ctx.fill();
      ctx.font = '11px sans-serif'; ctx.fillStyle = '#cfe2ff';
      // 标签避让：默认画在右上，但贴右边界 / 上边界时翻到另一侧，
      // 否则「本机 · 中国安徽合肥联通（出口 IP）」这类长标签会被图层边缘裁掉
      // （12-10 真机验收发现：world 视图本机在右缘，标签只剩半个字）。
      var lw = 0;
      try { lw = ctx.measureText(home.label).width; } catch (e) { lw = home.label.length * 7; }
      var lx = hp[0] + 9, ly = hp[1] - 7;
      if (lx + lw > w - 6) lx = hp[0] - 9 - lw;      // 右侧放不下 → 翻到左侧
      if (lx < 6) lx = 6;                             // 左侧也放不下 → 贴左边
      if (ly < 12) ly = hp[1] + 16;                   // 上方放不下 → 翻到下方
      if (ly > h - 6) ly = hp[1] - 7;                 // 下方也放不下 → 回到上方
      ctx.fillText(home.label, lx, ly);
      this.hits.push({ x: hp[0], y: hp[1], r: 14, kind: 'home', data: home });
    }

    this.stats.pulses = nPulse;
    this.stats.segs = nSeg;
  };

  /** 命中测试：返回离点击点最近且在半径内的命中项 */
  EnergyLayer.prototype.hitTest = function (x, y) {
    var best = null, bd = 1e9;
    for (var i = 0; i < this.hits.length; i++) {
      var p = this.hits[i];
      var d = Math.sqrt((x - p.x) * (x - p.x) + (y - p.y) * (y - p.y));
      if (d <= p.r + 7 && d < bd) { bd = d; best = p; }
    }
    return best;
  };

  NS.EnergyLayer = EnergyLayer;
  NS.PULSE = PULSE;

})(window);
