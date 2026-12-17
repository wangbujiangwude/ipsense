/* IP 动态感知 · 前端（内联注入首页，避免网关对静态资源的票据校验） */
(function () {
  'use strict';

  // ---- 基础工具 ----
  var BASE = location.pathname;
  if (!BASE.endsWith('/')) BASE = BASE.slice(0, BASE.lastIndexOf('/') + 1);
  var TICKET = location.search ? location.search.slice(1) + '&' : '';
  function url(path) {
    var sep = path.indexOf('?') >= 0 ? '&' : '?';
    return BASE + path.replace(/^\//, '') + sep + TICKET + '_=' + Date.now();
  }
  // ---- 1.1.17：前端运行时报错采集 ----
  // 旧版只把底图错误显示在页面上，JS 异常 / SDK 加载失败 / 接口失败一关页面就没了，
  // 用户没法把「软件运行时到底报了什么错」交给别人定位。这里做三件事：
  //   ① 全局捕获 error / unhandledrejection / 资源加载失败 / 接口失败；
  //   ② 内存环形缓冲 + 同因合并，避免轮询失败把日志刷爆；
  //   ③ 批量 POST /api/runtime/errors 落盘，失败静默退避，绝不产生新的异常。
  // 只记录错误本身与环境上下文，不记录请求体、票据、Cookie 或原始事件行。
  var RT = { buf: [], pending: [], timer: null, seen: {}, max: 200,
             blocked: 0, fails: 0, sent: 0, dropped: 0 };
  var RT_HOST = { tencent: 'map.qq.com', amap: 'webapi.amap.com',
                  bmapgl: 'api.map.baidu.com', tianditu: 'api.tianditu.gov.cn' };
  function rtSafeUrl(u) {
    try {
      var s = String(u || ''), i = s.indexOf('?');
      if (i < 0) return s.slice(0, 300);
      // 参数名保留（能看出 URL 带了 key / callback），参数值一律不落盘
      var q = s.slice(i + 1).split('&')
        .map(function (p) { return p.split('=')[0]; })
        .filter(Boolean).join(',');
      return (s.slice(0, i) + (q ? '?<参数名:' + q + '>' : '')).slice(0, 300);
    } catch (e) { return String(u || '').slice(0, 300); }
  }
  function rtCtx() {
    var c = { ver: '', provider: '', mapState: '', mapError: '', pill: '',
              ua: navigator.userAgent, page: location.pathname };
    try {
      c.ver = (S && S.version) || '';
      c.provider = (S && S.mapProvider) || '';
      c.mapState = (S && S.tmapState) || '';
      c.mapError = (S && S.tmapError) || '';
      var pill = document.querySelector('#statusPill span');
      c.pill = pill ? pill.textContent : '';
    } catch (e) {}
    return c;
  }
  function rtDupWindow(kind) { return kind === 'api' ? 60000 : 5000; }
  function rtPush(o) {
    try {
      var now = Date.now();
      o = o || {};
      var e = {
        ts: now / 1000,
        kind: String(o.kind || 'js').slice(0, 40),
        level: String(o.level || 'error').slice(0, 16),
        msg: String(o.msg || '').slice(0, 500),
        src: rtSafeUrl(o.src || ''), url: rtSafeUrl(o.url || ''),
        stack: String(o.stack || '').slice(0, 1500),
        line: Number(o.line) || 0, col: Number(o.col) || 0,
        status: Number(o.status) || 0, dur: Number(o.dur) || 0,
        count: 1, provider: String(o.provider || '').slice(0, 60),
        host: String(o.host || '').slice(0, 120),
        tag: String(o.tag || '').slice(0, 16)
      };
      var k = e.kind + '|' + e.msg.slice(0, 160) + '|' + e.src;
      var prev = RT.seen[k], at = prev ? RT.buf.indexOf(prev.ref) : -1;
      if (prev && now - prev.at < rtDupWindow(e.kind) && at >= 0) {
        prev.ref.count++; prev.at = now; prev.idx = at;
        return;
      }
      if (RT.buf.length >= RT.max) RT.buf.shift();
      RT.buf.push(e);
      RT.seen[k] = { at: now, idx: RT.buf.length - 1, ref: e };
      if (RT.pending.length >= RT.max) RT.dropped++;
      else RT.pending.push(e);
      rtSchedule();
    } catch (err) {}
  }
  function rtSchedule() {
    if (!RT.timer) RT.timer = setTimeout(rtFlush, 800);
  }
  function rtRetry(items) {
    RT.fails++;
    RT.blocked = Date.now() + Math.min(60000, 5000 * RT.fails);
    RT.pending = items.concat(RT.pending).slice(0, RT.max);
    if (!RT.timer) RT.timer = setTimeout(rtFlush, 5000);
  }
  function rtFlush() {
    RT.timer = null;
    if (!RT.pending.length) return;
    if (Date.now() < RT.blocked) {
      if (!RT.timer) RT.timer = setTimeout(rtFlush, 5000);
      return;
    }
    var items = RT.pending.splice(0, 20);   // 单批 <= 20 条，避免请求体过大
    try {
      var p = fetch(url('api/runtime/errors'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: items, ctx: rtCtx() }),
        cache: 'no-store'
      });
      if (p && p.then) {
        p.then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          RT.fails = 0; RT.sent += items.length;
        }, function () { rtRetry(items); });
      }
    } catch (e) { rtRetry(items); }
    if (RT.pending.length && Date.now() >= RT.blocked) rtSchedule();
  }
  // 捕获阶段才能拿到 <script>/<link>/<img> 的加载失败，SDK 挂掉就靠这一条
  window.addEventListener('error', function (e) {
    var t = e.target;
    if (t && t !== window && (t.src || t.href)) {
      rtPush({ kind: 'resource', msg: '资源加载失败：' + rtSafeUrl(t.src || t.href),
               src: t.src || t.href, tag: (t.tagName || '').toLowerCase() });
    } else {
      rtPush({ kind: 'js', msg: e.message || '未捕获异常', src: e.filename || '',
               line: e.lineno || 0, col: e.colno || 0,
               stack: (e.error && e.error.stack) || '' });
    }
  }, true);
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason || {};
    rtPush({ kind: 'rejection', msg: String(r.message || r || '未处理的 Promise 拒绝'),
             stack: r.stack || '' });
  });
  window.addEventListener('pagehide', function () { rtFlush(); });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') rtFlush();
  });

  function api(path, method, body) {
    // 1.1.1：给所有请求加超时兜底。以前一旦后端卡住，抽屉会永远停在
    // 「加载中…」且没有任何错误提示；现在超时/失败都会落到 catch 显示原因。
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timeout = method && method !== 'GET' ? 30000 : 15000;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, timeout) : null;
    return fetch(url(path), {
      method: method || 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      signal: ctl ? ctl.signal : undefined
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (v) {
      if (timer) clearTimeout(timer);
      return v;
    }, function (e) {
      if (timer) clearTimeout(timer);
      if (e && e.name === 'AbortError') throw new Error('请求超时，请稍后重试');
      throw e;
    });
  }
  // 1.1.7：把单个请求的失败收敛成 {ok:false}，同轮其它接口照常渲染。
  // 旧版 loadLight / loadHeavy 直接 Promise.all，9 个接口里任意一个超时就
  // 整轮结果全丢，还把状态标误打成「连接失败」；现在失败只影响自己那块数据。
  function settle(p, label) {
    return p.then(function (r) { return { ok: true, data: r }; },
                  function (e) {
                    console.warn('api ' + label + ' failed: ' + (e && e.message || e));
                    // 1.1.17：接口失败也要留痕；同一接口 60 秒内只记一条并累计次数
                    rtPush({ kind: 'api', msg: '接口失败 ' + label + '：' +
                             (e && e.message || e), url: label });
                    return { ok: false, err: e, label: label };
                  });
  }
  function badNames(rs, names) {
    var bad = [];
    for (var i = 0; i < rs.length; i++) if (!rs[i].ok) bad.push(names[i]);
    return bad;
  }
  function markLightResult(bad) {
    S.lightBad = bad;
    if (!bad.length) { S.lightFails = 0; S.lastLightOk = Date.now(); }
    else if (bad.length >= 3) S.lightFails++;
    updateLinkPill();
  }
  function markHeavyResult(bad) {
    S.heavyBad = bad;
    if (!bad.length) { S.heavyFails = 0; S.lastHeavyOk = Date.now(); }
    else if (bad.length >= 6) S.heavyFails++;
    updateLinkPill();
  }
  // 1.1.7：状态标统一由这里计算，不受数据指纹短路影响，任何一轮成功都能恢复。
  // 三级语义：全绿「运行中」/ 橙「部分数据异常」/ 红「连接失败」或「归属库异常」。
  function updateLinkPill() {
    var pill = $('statusPill'); if (!pill) return;
    var span = pill.querySelector('span');
    var bad = (S.lightBad || []).concat(S.heavyBad || []);
    var allBad = S.lightFails >= 2 || S.heavyFails >= 2;
    var cls = 'status-pill', txt, tip = '';
    if (allBad) { cls += ' bad'; txt = '连接失败'; tip = '连续两轮接口全部无响应'; }
    else if (bad.length) { cls += ' warn'; txt = '部分数据异常'; tip = '未响应：' + bad.join('、'); }
    else if (S.geoReady === false) { cls += ' bad'; txt = '归属库异常'; tip = 'IP 归属库未就绪'; }
    else txt = '运行中 · ' + countSources(S.sources) + ' 路数据源';
    pill.className = cls;
    span.textContent = txt;
    pill.title = tip || ('最近刷新 ' + new Date(
      Math.max(S.lastLightOk, S.lastHeavyOk) || Date.now()).toLocaleTimeString());
  }
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function num(n) { return (Number(n) || 0).toLocaleString('zh-CN'); }
  function tm(ts) {
    if (!ts) return '—';
    var d = new Date(ts * 1000);
    return ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2) + ' ' +
      ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' +
      ('0' + d.getSeconds()).slice(-2);
  }
  function toast(msg) {
    var t = $('toast'); t.textContent = msg; t.classList.add('on');
    clearTimeout(t._timer); t._timer = setTimeout(function () { t.classList.remove('on'); }, 2600);
  }
  var SRC_NAME = {
    local_auth: '本机 SSH', local_web: '本机 Web', local_kern: '内核日志',
    router_syslog: '路由器 syslog', router_file: '路由器文件', knock: '端口敲门',
    knock_app: '敲门网关',
    fnos_audit: 'fnOS 审计',
    lucky_web: 'Lucky 反代', lucky_sys: 'Lucky 系统'
  };
  var VERDICT_NAME = { normal: '正常访问', scan: '扫描探测', attack: '认证攻击', knock: '端口敲门' };
  var SCOPE_NAME = { cn: '境内', overseas: '境外', private: '内网', lan: '局域网设备', unknown: '未知' };
  var CONF_NAME = { high: '高', medium: '中', low: '低', offline: '离线' };
  // 1.1.0：协议与「判定」是两个独立维度。proto 表达访问通道，verdict 表达行为性质。
  // web = combined 日志不含 scheme 且无可靠推断信号，明确标「未识别」而不是硬猜。
  var PROTO_NAME = {
    https: 'HTTPS', http: 'HTTP', web: 'Web 未识别', ssh: 'SSH',
    tcp: 'TCP', udp: 'UDP', icmp: 'ICMP', unknown: '未识别'
  };
  var SCHEME_CONF = { manual: '设置页手动指定', medium: '同站来路推断',
    port: '已知端口推断', none: '未识别' };
  var PORT_SRC_NAME = {
    log_tail: '目标端口：日志行尾 $server_port（显式记录，最可信）',
    log_field: '目标端口：日志内结构化端口字段',
    request_url: '目标端口：请求行绝对 URL 中写明',
    log_cfg: '目标端口：设置页「Web 日志端口映射」按日志文件指定',
    referer: '目标端口：由同站来路推断（低置信度，可在设置里关闭）',
    '': '未记录：Nginx / Docker combined 日志不含目标端口，可在设置里配置端口映射'
  };
  function portHint(src) { return PORT_SRC_NAME[src || ''] || PORT_SRC_NAME['']; }
  function protoChip(p) {
    var k = String(p || 'unknown');
    if (!PROTO_NAME[k]) k = 'unknown';
    return '<span class="proto-chip ' + k + '">' + esc(PROTO_NAME[k]) + '</span>';
  }

  // ---- 全局状态 ----
  function emptyArcs() {
    return { list: [], merged: 0, skipped: 0, near: 0, nearPts: [], cross: 0 };
  }
  var S = {
    range: '24h', page: 1, size: 50, trendKey: 'all', liveScope: '',
    lastId: 0, hotspots: [], home: { lat: 22.5431, lng: 114.0579, label: '本机' },
    mapConfigured: false, cfg: {}, mapProvider: 'tencent', tmapReady: false, tmapTried: false,
    mapKeysDraft: null, mapCustom: null, selProvider: 'tencent',
    tmapState: 'off', tmapError: '', tmapKey: '',
    world: null, cn: null, anim: 0, live: [],
    // 弧线渲染状态：数据指纹、缓存、统计（避免每次轮询全量重建 GPU 缓冲）
    arcLimit: 16, arcBend: 0.12, arcAnimate: true,
    arcData: { sig: '', world: emptyArcs(), cn: emptyArcs() },
    mapRaf: 0, mapForce: false, geoCache: {}, redraws: 0, lastDrawMs: 0,
    // 圆点交互：TMap geometry id → 聚合点；canvas 每帧的命中点缓存
    markIndex: { world: {}, cn: {} }, hit: { world: [], cn: [] },
    arcDrawn: 0, arcMerged: 0, arcSkipped: 0, arcNear: 0, arcCross: 0, bg: {},
    heavySig: '', lightSig: '', geoVerify: null, mapScroll: true,
    // 1.1.7：逐接口健康状态。bad 记本轮失败的接口名，fails 记「整轮全失败」的
    // 连续次数，只有连续两轮全失败才允许标红「连接失败」，避免一次抖动误报。
    lightBad: [], heavyBad: [], lightFails: 0, heavyFails: 0,
    sources: null, geoReady: true, lastLightOk: 0, lastHeavyOk: 0, heavyBadKey: '',
    // 1.1.2：全球 IP 分布 / Web 访问分析
    // 1.1.2：地域图固定全球，scope=all 一次返回境内 + 境外全部来源
    geoScope: 'all', geoData: null, webData: null,
    // 1.1.21：三图合一后当前显示的地图模式（world / cn / geo）
    mapMode: 'world',
    // 1.1.22：提交单（后端 orders.json）与画像证据快照
    // 1.1.24：独立写标注窗口当前编辑的 IP
    orders: null, currentEvidence: {}, noteIp: '',
    // 1.1.25：提交单四区看板当前 tab 与「已完成」总结展开态
    ordersTab: 'pending', ordersOpen: {},
    // 2.0.0 B2：主界面平级 tab / 布局模式 / 设置卡片内部分组 tab
    mainView: 'overview', layout: 'tabs', settingsTab: 'data',
    bubbles: null, geoHits: [],
    // 1.1.3：五卡放大面板状态（来源矩形用于关闭时无缝收回）
    zoomOn: false, zoomDim: '', zoomName: '', zoomFrom: null,
    // 1.1.9：软件汇总日志状态（/api/summary/status 与 /api/config 下发）
    summary: null,
    // 2.0.0 B3：预警通知 state（独立 /api/notify/state，不进主配置）
    notify: null,
    // 2.0.0 B4：地图动效覆盖层（透明 canvas，不刷新底图、不碰数据）
    fx: { on: true, scan: true, revealOn: true, reveal: [], revealAt: 0,
          cursor: 0, loading: true },
    // 2.0.0 返工：默认卫星影像（官方 features:['base'] 不带国界标注），
    // 仅作为有 KEY 路径的视觉选项；无 KEY 降级为纯抽象卫星质感背景。
    mapBase: 'satellite',
    // 2.0.0 返工：设置抽屉「未保存修改」标记（只做视觉提示，不弹阻塞确认）
    settingsDirty: false,
    // 2.0.0：记录表「折叠同类」开关与已展开的折叠组（按本页下标，刷新后失效）
    recFold: true, recOpen: {}
  };
  // 细线：频率靠色相（冷→热）而不是粗度区分，避免压盖浅色合规底图上的地名。
  // 1.0.11 起整条弧线统一单色：颜色只表达连接频率，不再沿线做明度渐隐，
  // 境内外两张图共用同一套色阶，方向感交给汇聚端点而非分段拼接。
  //
  // 2.0：色阶的**唯一数据源**在 map/core.js（NS.ARC_HEAT / NS.ARC_TIER /
  // NS.ARC_TIER_IDS / NS.ARC_LEVELS）。弧线由 map/energy.js 画、图例在这里画，
  // 两边必须读同一份 —— 12-10 重构时这里留了一份旧色值，导致图例标的颜色
  // 和实际画出来的弧线对不上。现在只做转发，模块缺失时才用兜底值。
  var _M0 = window.IPSENSE_MAP || {};
  var ARC_LEVELS = _M0.ARC_LEVELS || 5;
  var ARC_TIER_IDS = _M0.ARC_TIER_IDS || [1, 2, 3, 4, 5];
  var ARC_TIER = _M0.ARC_TIER || { 1: { cw: 1.0, a: 0.42 }, 2: { cw: 1.3, a: 0.54 },
                                   3: { cw: 1.7, a: 0.68 }, 4: { cw: 2.1, a: 0.82 },
                                   5: { cw: 2.6, a: 0.95 } };
  // 频率热力色阶：低频冷（青 / 蓝）→ 中频靛 → 中高琥珀 → 高频红。
  // 连线、来源圆点、图例、协议配色共用这 5 个颜色。
  var ARC_HEAT = _M0.ARC_HEAT || ['#22d3ee', '#38bdf8', '#818cf8', '#f59e0b', '#ef4444'];
  var HEAT_NAME = ['低频', '中低', '中频', '中高', '高频'];
  // 视图窗口同样只在 map/proj.js 定义（NS.WORLD_BOUNDS / NS.CN_BOUNDS）；
  // 这里保留同名变量只是为了旧代码路径不再意外引用到 undefined。
  var WORLD_BOUNDS = _M0.WORLD_BOUNDS || { latMin: -58, latMax: 80, lngMin: -180, lngMax: 180 };
  var CN_BOUNDS = _M0.CN_BOUNDS || { latMin: 17, latMax: 54, lngMin: 73, lngMax: 136 };

  // ---- 指标 / 提示条 ----
  function renderStatus(d, sources) {
    $('mTotal').textContent = num(d.total);
    $('mCn').textContent = num(d.cn);
    $('mOs').textContent = num(d.overseas);
    var scan = (d.scan || 0) + (d.attack || 0) + (d.knock || 0);
    $('mScan').textContent = num(scan);
    $('mRate').textContent = '每分钟 ' + num(d.per_minute) + ' 次 · 数据源在线 ' +
      countSources(sources) + ' 路';
    $('mCnSub').textContent = '占比 ' + pct(d.cn, d.total) + '% · 独立 IP ' + num(d.unique_ip) + ' 个';
    $('mOsSub').textContent = '占比 ' + pct(d.overseas, d.total) + '%';
    var inner = (d.private || 0) + (d.lan || 0);
    $('mScanSub').textContent = '正常访问 ' + num(d.normal) + ' 次 · 内网 ' + num(inner) + ' 次' +
      (S.geoVerify && S.geoVerify.enabled
        ? ' · 已核验 ' + num(S.geoVerify.cached) + ' IP' : '');
    // 1.1.7：连接状态不再由这里独占，交给 updateLinkPill 综合所有接口健康度。
    S.sources = sources;
    S.geoReady = !sources || sources.geo_ready !== false;
    updateLinkPill();
    updateBanner();
  }
  function setMapState(state, msg) {
    S.tmapState = state;
    S.tmapError = msg || '';
    // 1.1.17：底图失败是用户最常反馈的问题，把服务商 / 域名 / 原始提示一起落盘。
    // 资源本身的加载失败由全局 capture error 另记一条 resource，两者互补。
    if (state === 'error' && S.tmapError) {
      rtPush({ kind: 'map_sdk', msg: '底图未显示：' + S.tmapError,
               provider: S.mapProvider || '', host: RT_HOST[S.mapProvider] || '',
               src: RT_HOST[S.mapProvider] || '' });
    }
    // 供自动化验收读取，不影响界面
    try {
      document.body.dataset.mapState = state;
      document.body.dataset.mapError = S.tmapError;
      var w = $('worldMap').getBoundingClientRect();
      document.body.dataset.mapSize = Math.round(w.width) + 'x' + Math.round(w.height);
    } catch (e) {}
    updateBanner();
    updateFooterMap();
    if ($('mapDiagBox') && $('settingsDrawer').classList.contains('on')) renderMapDiag();
  }
  function updateBanner() {
    var b = $('complianceBanner'), t = $('bannerText'), a = $('bannerAction');
    if (!b) return;
    var txt, act = '', warn = true;
    if (!mapIsConfigured()) {
      txt = '地图密钥未配置：当前使用「坐标散点示意」（不绘制国界）。到「设置 → 地图服务」选服务商并填 KEY 后可查看合规底图。';
      act = '去设置'; a.setAttribute('data-act', 'settings');
    } else if (S.tmapState === 'ready') {
      warn = false;
      txt = '底图由 ' + mapProviderName() + ' 提供，国界与行政区划以官方底图为准；中国香港 / 中国澳门 / 中国台湾均计入境内。';
      a.setAttribute('data-act', 'none');
    } else if (S.tmapState === 'error') {
      txt = '底图未显示：' + (S.tmapError || '未知原因') + '。已回退为坐标散点示意，数据功能不受影响。';
      act = '重试底图'; a.setAttribute('data-act', 'retry');
    } else if (S.tmapState === 'loading') {
      txt = '正在加载 ' + mapProviderName() + ' 底图…（长时间无响应多为网络或密钥白名单限制）';
      act = '重试底图'; a.setAttribute('data-act', 'retry');
    } else {
      txt = '地图密钥已配置，正在准备底图…';
      act = '重试底图'; a.setAttribute('data-act', 'retry');
    }
    b.className = 'banner' + (warn ? ' warn' : '');
    t.textContent = txt;
    a.textContent = act;
    a.style.display = act ? '' : 'none';
  }
  function pct(a, b) { return b ? Math.round((a / b) * 1000) / 10 : 0; }
  function countSources(s) {
    if (!s || !s.tailers) return 0;
    var n = s.tailers.filter(function (t) { return t.exists && !t.error; }).length;
    if (s.syslog_ok) n++;
    return n;
  }

  // ---- 实时事件 ----
  function renderLive(list) {
    S.live = list || [];
    var box = $('liveList');
    // 1.1.15：监控范围筛选只作用于这块实时列表，不影响记录表与地图。
    // 后端事件流仍全量推送，按 e.scope 在前端过滤，切换范围无需重新请求。
    var rowsData = S.live.filter(function (e) {
      return !S.liveScope || e.scope === S.liveScope;
    });
    var tag = $('liveTag');
    if (tag) tag.textContent = (S.liveScope ? SCOPE_NAME[S.liveScope] + ' · ' : '实时 · ') +
      num(rowsData.length) + ' 条';
    if (!rowsData.length) {
      box.innerHTML = '<div class="empty">' +
        (S.live.length ? '当前监控范围内暂无实时事件' : '暂无实时事件') + '</div>';
      return;
    }
    var rows = rowsData.slice(-30).reverse().map(function (e) {
      var loc = [e.country, e.province, e.city, e.district]
        .filter(function (x) { return x && x !== '0'; }).join(' · ') || '未知归属';
      return '<div class="live-item">' +
        '<span class="badge ' + esc(e.scope) + '">' + esc(SCOPE_NAME[e.scope] || '未知') + '</span>' +
        '<span class="ip">' + esc(e.ip) + '</span>' +
        '<span class="loc">' + esc(loc) + '</span>' +
        protoChip(e.proto) +
        '<span class="badge ' + esc(e.verdict) + '">' + esc(VERDICT_NAME[e.verdict] || '记录') + '</span>' +
        '<span class="act" title="' + esc(e.action) + '">' + esc(e.action) + '</span>' +
        '<span class="tm">' + tm(e.ts) + '</span></div>';
    });
    box.innerHTML = rows.join('');
  }

  // ---- 趋势图 ----
  function renderTrend(data) {
    var pts = (data && data.points) || [];
    $('trendSub').textContent = '时间桶 ' + bucketName(data && data.bucket) + ' · 共 ' + pts.length + ' 个数据点';
    var W = 720, H = 240, pl = 46, pr = 14, pt = 14, pb = 28;
    var iw = W - pl - pr, ih = H - pt - pb;
    var key = S.trendKey;
    var vals = pts.map(function (p) { return p[key] || 0; });
    var max = Math.max.apply(null, vals.concat([1]));
    max = Math.ceil(max / Math.pow(10, Math.max(0, String(Math.floor(max)).length - 2))) * Math.pow(10, Math.max(0, String(Math.floor(max)).length - 2));
    var allVals = pts.map(function (p) { return p.all || 0; });
    var svg = [];
    for (var g = 0; g <= 4; g++) {
      var y = pt + ih * g / 4;
      svg.push('<line class="grid-line" x1="' + pl + '" y1="' + y + '" x2="' + (W - pr) + '" y2="' + y + '"/>');
      svg.push('<text class="axis-text" x="' + (pl - 8) + '" y="' + (y + 3) + '" text-anchor="end">' + num(Math.round(max * (4 - g) / 4)) + '</text>');
    }
    function xy(i, v) {
      var x = pl + (pts.length <= 1 ? iw / 2 : iw * i / (pts.length - 1));
      var y = pt + ih - ih * (v / max);
      return [x, y];
    }
    function pathOf(arr) {
      return arr.map(function (v, i) {
        var p = xy(i, v); return (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1);
      }).join(' ');
    }
    var color = { all: '#3b82f6', cn: '#34d399', overseas: '#ff4d6d', scan: '#fbbf24' }[key];
    var d = pathOf(vals);
    svg.push('<path class="chart-area" d="' + d + ' L' + (pl + iw) + ' ' + (pt + ih) + ' L' + pl + ' ' + (pt + ih) + ' Z" fill="' + color + '"/>');
    if (key !== 'all') svg.push('<path class="chart-line" d="' + pathOf(allVals) + '" stroke="#4b6a94" stroke-dasharray="4 4" stroke-width="1.4"/>');
    svg.push('<path class="chart-line" d="' + d + '" stroke="' + color + '"/>');
    for (var k = 0; k < pts.length; k += Math.max(1, Math.ceil(pts.length / 6))) {
      var p = xy(k, vals[k]);
      svg.push('<circle cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r="2.4" fill="' + color + '"/>');
    }
    var labels = [0, Math.floor(pts.length / 4), Math.floor(pts.length / 2), Math.floor(pts.length * 3 / 4), pts.length - 1];
    labels.forEach(function (i) {
      if (i < 0 || !pts[i]) return;
      var x = xy(i, vals[i])[0];
      var d2 = new Date(pts[i].t * 1000);
      var lab = data.bucket >= 21600
        ? (d2.getMonth() + 1) + '/' + d2.getDate()
        : ('0' + d2.getHours()).slice(-2) + ':' + ('0' + d2.getMinutes()).slice(-2);
      svg.push('<text class="axis-text" x="' + x + '" y="' + (H - 8) + '" text-anchor="middle">' + lab + '</text>');
    });
    $('trendSvg').innerHTML = svg.join('');
    $('trendSvg')._pts = pts; $('trendSvg')._max = max; $('trendSvg')._key = key;
  }
  function bucketName(b) {
    if (!b) return '—';
    if (b < 3600) return '1 分钟'; if (b < 21600) return '5 分钟';
    if (b < 172800) return '1 小时'; return '6 小时';
  }

  // ---- 排名 ----
  // 1.1.2：图4 双榜界面保留，叠加图3 的「点击条目下钻来源 IP」功能。
  function renderRank(elId, list, cls, scope) {
    var el = $(elId);
    if (!list || !list.length) { el.innerHTML = '<div class="empty">该时间范围内暂无数据</div>'; return; }
    var max = list[0].count || 1;
    var h = ['<div class="rank-head"><span>地区</span><span>访问次数 / 独立 IP</span></div>'];
    list.forEach(function (r, i) {
      // 12-11：名次越靠前，地区名字号越大（第 1 名 17px，逐名 -0.65px，11.5px 封底），
      // 前 3 名同步加粗，榜单第一眼就能看出头部地区。字号走 inline style，
      // 不动 .rank-row 的历史 grid 定义。
      var fs = Math.max(11.5, 17 - i * 0.65).toFixed(2);
      var fw = i === 0 ? 700 : (i < 3 ? 620 : 500);
      h.push('<div class="rank-row ' + cls + '" data-region="' + esc(r.name) +
        '" data-scope="' + (scope || '') + '" title="点击查看该地区来源 IP 明细">' +
        '<span class="idx">' + (i + 1) + '</span>' +
        '<span class="nm" style="font-size:' + fs + 'px;font-weight:' + fw + '" title="' +
        esc(r.name) + '">' + esc(r.name) + '</span>' +
        '<span class="bar"><i style="width:' + Math.max(3, (r.count / max) * 100).toFixed(1) + '%"></i></span>' +
        '<span class="num">' + num(r.count) + ' <small>/' + num(r.ips) + '</small></span></div>');
    });
    el.innerHTML = h.join('');
  }

  // ---- 1.1.0：协议构成 / 来路 / 受访页 / 入口页 / 终端设备 ----
  function renderMiniList(elId, list, opt) {
    var el = $(elId);
    if (!el) return;
    opt = opt || {};
    if (!list || !list.length) {
      el.innerHTML = '<div class="empty">该时间范围内暂无数据</div>';
      return;
    }
    var max = list[0].count || 1;
    el.innerHTML = list.map(function (r, i) {
      var label = opt.label ? opt.label(r) : r.name;
      var color = opt.color ? opt.color(r, i) : 'var(--blue)';
      return '<div class="mini-row" data-dim="' + esc(opt.dim || '') + '"' +
        ' data-name="' + esc(r.name) + '"' +
        ' title="点击查看「' + esc(r.name) + '」的详细信息与来源 IP">' +
        (opt.chip ? opt.chip(r) : '') +
        '<span class="mn">' + esc(label) + '</span>' +
        '<span class="mb"><i style="width:' + Math.max(4, (r.count / max) * 100).toFixed(1) +
        '%;background:' + color + '"></i></span>' +
        '<span class="mv">' + num(r.count) + '</span></div>';
    }).join('');
  }

  function renderWebCards(ov) {
    if (!ov) return;
    S.webData = ov;
    var p = ov.protocols || [], pv = ov.protocol_verdict || [], s = ov.summary || {};
    // 1.1.3：首屏取 30 条，卡片只显示前 8 条保持紧凑；完整列表留在 S.webData，
    // 放大面板直接复用，不需要再发一次请求（口径与卡片完全一致）。
    renderMiniList('protoList', (p || []).slice(0, 8), {
      dim: 'proto',
      chip: function (r) { return protoChip(r.name); },
      label: function (r) { return PROTO_NAME[r.name] || r.name; },
      color: function (r, i) { return ARC_HEAT[Math.min(4, i % 5)]; }
    });
    var manual = 0, inferred = 0, unknown = 0, abnormal = 0;
    p.forEach(function (r) {
      manual += r.manual || 0;
      inferred += r.inferred || 0;
      if (r.name === 'web' || r.name === 'unknown') unknown += r.count;
    });
    (pv || []).forEach(function (x) {
      if (x.verdict !== 'normal') abnormal += x.count;
    });
    var hint = '共 ' + num(s.requests || 0) + ' 次 Web 请求 · ' +
      num(s.ips || 0) + ' 个来源 IP · ' + num(s.sessions || 0) + ' 个会话。';
    if (inferred) hint += ' <span class="conf">' + num(inferred) + ' 次由同站来路推断 scheme</span>；';
    if (manual) hint += ' <span class="conf">' + num(manual) + ' 次来自设置页手动指定</span>；';
    if (unknown) hint += ' ' + num(unknown) + ' 次标「Web 未识别」：combined 日志不含 scheme，' +
      '可在设置里指定 http / https 或按端口补协议（点卡片放大看完整成因）。';
    if (abnormal) hint += ' 其中 ' + num(abnormal) + ' 次被判为扫描或攻击。';
    $('protoHint').innerHTML = hint;
    renderMiniList('refList', (ov.referrers || []).slice(0, 8), { dim: 'referer' });
    renderMiniList('pageList', (ov.pages || []).slice(0, 8), { dim: 'page' });
    renderMiniList('entryList', (ov.entries || []).slice(0, 8), { dim: 'entry' });
    renderMiniList('deviceList', (ov.devices || []).slice(0, 8), { dim: 'device' });
  }

  // ---- 1.1.3：五卡「无缝放大」+ 条目下钻 --------------------------------
  // 放大不新建列表接口：完整列表直接复用 S.webData（loadHeavy 取 30 条），
  // 条目详情走 /api/web/breakdown。关闭时按来源矩形反向动画收回，视觉上就是卡片缩回去。
  var ZOOM_DIM = {
    proto:   { title: '访问协议构成', tag: '协议', field: 'protocols',
               sub: '按访问协议通道聚合，「Web 未识别」= combined 日志不含 scheme，点条目看成因' },
    referer: { title: '来路', tag: '来源', field: 'referrers',
               sub: '按 referer 归一化：直接输入 / 站内路径 / 外站域名' },
    page:    { title: '受访页', tag: '页面', field: 'pages',
               sub: '按去掉查询串的路径聚合，静态资源已从榜单剔除' },
    entry:   { title: '入口页', tag: '会话', field: 'entries',
               sub: '每个会话（IP + UA + 30 分钟桶）首次访问的页面' },
    device:  { title: '终端设备', tag: 'UA', field: 'devices',
               sub: '按 User-Agent 粗略归一为「浏览器 · 系统」' }
  };
  var ZOOM_TAG_CLS = {
    proto: 'tag-blue', referer: 'tag-green', page: 'tag-blue',
    entry: 'tag-amber', device: 'tag-gray'
  };

  function zoomLabel(dim, name) {
    return dim === 'proto' ? (PROTO_NAME[name] || name) : name;
  }

  function openCardZoom(dim, card, name) {
    var meta = ZOOM_DIM[dim];
    if (!meta || !card) return;
    var from = card.getBoundingClientRect();
    S.zoomFrom = { left: from.left, top: from.top, width: from.width, height: from.height };
    S.zoomDim = dim;
    S.zoomName = name || '';
    S.zoomOn = true;

    $('zoomTitle').textContent = meta.title;
    $('zoomSub').textContent = meta.sub + ' · 点条目查看详细信息与来源 IP';
    $('zoomTag').textContent = meta.tag;
    $('zoomTag').className = 'tag ' + (ZOOM_TAG_CLS[dim] || 'tag-blue');

    var vw = window.innerWidth, vh = window.innerHeight;
    var w = Math.min(1080, vw - 32), h = Math.min(660, vh - 56);
    var left = Math.max(12, (vw - w) / 2), top = Math.max(12, (vh - h) / 2);
    var z = $('cardZoom');
    // 先无动画摆到卡片原位，再过渡到目标尺寸：内容不会被 transform 拉伸变形
    z.className = 'card zoom-card on';
    z.setAttribute('aria-hidden', 'false');   // 1.1.3：视觉打开的同时同步无障碍语义
    z.style.transition = 'none';
    z.style.left = from.left + 'px';
    z.style.top = from.top + 'px';
    z.style.width = from.width + 'px';
    z.style.height = from.height + 'px';
    z.style.opacity = '1';
    void z.offsetWidth;                 // 强制 reflow，让下一帧 transition 生效
    z.style.transition = '';
    z.style.left = left + 'px';
    z.style.top = top + 'px';
    z.style.width = w + 'px';
    z.style.height = h + 'px';
    $('zoomMask').classList.add('on');
    setMapScroll(false);
    setTimeout(function () { if (S.zoomOn) z.classList.add('ready'); }, 150);

    renderZoomList(dim, S.zoomName);
    if (S.zoomName) openZoomItem(dim, S.zoomName);
    else $('zoomDetail').innerHTML =
      '<div class="empty">点击左侧任意条目，查看该条目的详细信息与来源 IP</div>';
  }

  function closeCardZoom(instant, cb) {
    if (!S.zoomOn) { if (cb) cb(); return; }
    var z = $('cardZoom'), f = S.zoomFrom || {};
    S.zoomOn = false;
    $('zoomMask').classList.remove('on');
    z.classList.remove('ready');
    var finish = function () {
      z.className = 'card zoom-card';
      z.setAttribute('aria-hidden', 'true');  // 1.1.3：收回后重新对辅助技术隐藏
      z.style.transition = 'none';
      z.style.opacity = '0';
      if (!drawerOpen()) setMapScroll(true);
      if (cb) cb();
    };
    if (instant) { finish(); return; }
    z.style.transition = '';
    z.style.left = (f.left != null ? f.left : 0) + 'px';
    z.style.top = (f.top != null ? f.top : 0) + 'px';
    z.style.width = (f.width != null ? f.width : 0) + 'px';
    z.style.height = (f.height != null ? f.height : 0) + 'px';
    setTimeout(finish, 310);
  }

  function renderZoomList(dim, activeName) {
    var meta = ZOOM_DIM[dim], list = (S.webData || {})[meta.field] || [];
    $('zoomCount').textContent = list.length + ' 项';
    if (!list.length) {
      $('zoomList').innerHTML = '<div class="empty">该时间范围内暂无数据</div>';
      return;
    }
    var max = list[0].count || 1;
    $('zoomList').innerHTML = list.map(function (r) {
      return '<div class="zoom-row' + (r.name === activeName ? ' on' : '') + '"' +
        ' data-name="' + esc(r.name) + '" title="点击查看详细信息">' +
        (dim === 'proto' ? protoChip(r.name) : '') +
        '<span class="zr-n">' + esc(zoomLabel(dim, r.name)) + '</span>' +
        '<span class="zr-b"><i style="width:' +
          Math.max(4, (r.count / max) * 100).toFixed(1) + '%"></i></span>' +
        '<span class="zr-v">' + num(r.count) + ' <small>/' + num(r.ips) + '</small></span>' +
        '<span class="zr-go">›</span></div>';
    }).join('');
  }

  function openZoomItem(dim, name) {
    S.zoomName = name;
    renderZoomList(dim, name);
    var label = zoomLabel(dim, name);
    $('zoomDetail').innerHTML = '<div class="empty">正在读取「' + esc(label) + '」的详细信息…</div>';
    api('api/web/breakdown?dim=' + dim +
        '&name=' + encodeURIComponent(name) +
        '&rng=' + encodeURIComponent(S.range) + '&limit=50')
      .then(function (r) {
        if (!r.ok) throw new Error(r.msg || '读取失败');
        // 用户可能已切到别的条目或已关闭面板，丢弃过期响应
        if (!S.zoomOn || S.zoomDim !== dim || S.zoomName !== name) return;
        renderZoomDetail(dim, name, r.data || {});
      })
      .catch(function (e) {
        if (S.zoomOn && S.zoomName === name)
          $('zoomDetail').innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
      });
  }

  function renderZoomDetail(dim, name, d) {
    var label = zoomLabel(dim, name);
    var ips = d.ip_list || [], rec = d.recent || [];
    var h = '<div class="zd-head"><h3>' + esc(label) + '</h3>' +
      '<span class="tag tag-blue">' + esc(ZOOM_DIM[dim].tag) + '</span></div>';
    h += '<div class="zoom-stat">' +
      '<div><b>' + num(d.requests || 0) + '</b><span>访问次数</span></div>' +
      '<div><b>' + num(d.ips || 0) + '</b><span>独立 IP</span></div>' +
      '<div><b>' + tm(d.first_ts) + '</b><span>首次</span></div>' +
      '<div><b>' + tm(d.last_ts) + '</b><span>末次</span></div></div>';
    if (d.note) h += '<p class="zoom-hint">' + esc(d.note) + '</p>';
    if (dim === 'proto' && (name === 'web' || name === 'unknown')) {
      h += '<div class="verify-box"><p class="hint" style="margin:0">' +
        '<b>为什么会有「Web 未识别」：</b>Nginx / Docker 的 combined 日志只记录 ' +
        '<code>GET /path HTTP/1.1</code>，不含 scheme（http / https），也没有 ' +
        'X-Forwarded-Proto；只有带「同站内网来路」的请求能从 Referer 读出协议。' +
        '其余请求（直接访问、API 轮询、健康检查、无 Referer、外部来路）没有可信信号，' +
        '按「不伪造」原则统一归入此类，<b>这不是故障</b>。' +
        '想让协议可识别：在设置里把整站协议指定为 http / https，或开启「按已知端口补协议」；' +
        '日志里出现显式 $server_port 时会自动据此判定。' +
        '另外，本明细的「来源 IP」是该 IP 的全部访问记录，不只统计这一协议下的次数。</p></div>';
    }
    h += '<h3 class="zd-h">来源 IP 明细（' + ips.length +
      ' 个 · 点击任意一行查看该 IP 的完整来源画像）</h3>';
    h += ips.length ? '<div class="zoom-ips">' + ips.map(function (x) {
      var loc = [x.country, x.province, x.city, x.district].filter(function (v) {
        return v && v !== '0';
      }).join(' · ') || '—';
      return '<div class="zoom-ip" data-ip="' + esc(x.ip) + '"' +
        ' title="点击查看该 IP 的完整来源画像">' +
        '<span class="ip">' + esc(x.ip) + '</span>' +
        '<span class="zl">' + esc(loc) + '</span>' +
        '<span class="badge ' + esc(x.scope || '') + '">' +
        esc(SCOPE_NAME[x.scope] || '未知') + '</span>' +
        '<span class="zv">' + num(x.n) + ' 次</span>' +
        '<span class="zt">' + tm(x.last_ts) + '</span></div>';
    }).join('') + '</div>' : '<div class="empty">该条目下没有来源 IP</div>';
    h += '<h3 class="zd-h">最近 20 条动作</h3>';
    h += rec.length ? rec.map(function (x) {
      return '<div class="src-line"><span>' + tm(x.ts) + ' · ' +
        protoChip(x.proto) + ' · ' + esc(x.ip) + ' · ' +
        esc(VERDICT_NAME[x.verdict] || x.verdict || '记录') + ' · ' +
        esc(x.path || x.action || '连接') +
        (x.status ? ' <small style="color:var(--dim)">' + esc(x.status) + '</small>' : '') +
        '</span><span>' + portLabel(x.port, x.source) + '</span></div>';
    }).join('') : '<div class="empty">暂无连接记录</div>';
    $('zoomDetail').innerHTML = h;
  }

  // ---- 1.1.21 · 三图合一：右上角的三种地图模式 ----
  // 三张地图的容器、SDK 实例与绘制逻辑全部保留，只是叠在同一块 .map-stage 里。
  // 关键约束：TMap SDK 初始化时容器必须有真实宽高，display:none 会抛异常白屏，
  // 所以非活动层只降透明度 + 关指针事件，绝不隐藏、绝不重建实例。
  var MAP_MODE_LAYERS = { world: 'worldWrap', cn: 'cnWrap', geo: 'geoWrap', globe: 'globeWrap' };
  function setMapMode(mode, save) {
    if (!MAP_MODE_LAYERS[mode]) mode = 'world';
    S.mapMode = mode;
    var btn = null;
    Array.prototype.forEach.call($('mapModeSeg').querySelectorAll('button[data-mode]'), function (b) {
      var on = b.getAttribute('data-mode') === mode;
      if (on) b.classList.add('on'); else b.classList.remove('on');
      if (on) btn = b;
    });
    if (btn) {
      $('mapModeTitle').textContent = btn.getAttribute('data-title') || '';
      $('mapModeDesc').textContent = btn.getAttribute('data-desc') || '';
      var tag = $('mapModeTag');
      tag.textContent = btn.getAttribute('data-tag') || '';
      tag.className = 'tag ' + (btn.getAttribute('data-tagcls') || 'tag-blue');
      var lg = $('mapModeLegend'), line = $('mapModeLegendLine');
      lg.style.display = (mode === 'geo' || mode === 'globe') ? 'none' : '';
      line.className = mode === 'cn' ? 'lg-green' : 'lg-red';
    }
    Object.keys(MAP_MODE_LAYERS).forEach(function (k) {
      var el = $(MAP_MODE_LAYERS[k]);
      if (!el) return;
      if (k === mode) el.classList.add('active'); else el.classList.remove('active');
    });
    // 供自动化验收读取当前模式
    try { document.body.dataset.mapMode = mode; } catch (e) {}
    // 2.0.1：离开 3D 地球时必须停掉它的 rAF 循环，否则后台空转吃 CPU。
    // globe 相关调用一律包 try/catch：自检会把 setMapMode 单独抽出来喂 mock DOM，
    // 未注入的标识符不能影响 world / cn / geo 三条既有路径。
    if (mode !== 'globe') { try { stopGlobe(); } catch (e) {} }
    // 切过去之后补一次重绘 / resize：部分浏览器会暂停透明层的渲染帧
    if (mode === 'geo') {
      drawGeo();
    } else if (mode === 'globe') {
      try { startGlobe(); } catch (e) {}
    } else {
      try {
        var m = mode === 'cn' ? S.cn : S.world;
        if (S.tmapReady && m && m.resize) m.resize();
      } catch (e) {}
      requestMapDraw(true);
    }
    if (save !== false) writeUiPref({ mapMode: mode });
  }
  function bindMapMode() {
    var seg = $('mapModeSeg');
    if (!seg) return;
    // 1.1.5 起不依赖 Element.closest：部分内嵌 WebView 不支持，改用父链遍历
    seg.onclick = function (e) {
      var t = e.target, b = null;
      while (t && t !== seg) {
        if (t.getAttribute && t.getAttribute('data-mode')) { b = t; break; }
        t = t.parentNode;
      }
      if (!b) return;
      setMapMode(b.getAttribute('data-mode'), true);
    };
    setMapMode(S.mapMode, false);
  }

  // ---- 2.0.1 · 3D 地球：自绘点阵球面 ----
  // 合规红线：这一层不接任何底图 SDK、不 fetch 任何外部资源（无 GeoJSON / 瓦片 / 边界文件）。
  // 球面点阵由 Fibonacci 采样纯数学生成；陆地只以「点阵中哪些点落在陆地上」的一串二值位表达，
  // 标记本身不携带也不绘制国界 / 省界 / 国名，边界一律以官方地图为准。
  // 陆地标记由开源 SVG 地图包 @svg-maps/world（CC-BY-4.0）离线栅格化后按点阵索引量化而来，
  // 共 20000 位，内联为 base64 常量；解码失败时退化为纯数学点阵（不画陆地）。
  // 数据只来自应用自身的访问来源（按城市聚合），光点大小表示访问频次，
  // 弧线为境外来源回连本机；内网 / 局域网来源不落在地球上，沿用既有「内网单独归类」口径。
  // 陆地标记位串已抽到 map/landmask.js（NS.globeLandFlags）。
  // 这里只负责把它铺到 Fibonacci 点阵的第 4 位上。
  var GLOBE = {
    dots: [], n: 3200, on: false, raf: 0, lastTs: 0, collectAt: 0, bound: false,
    yaw: -1.99, pitch: 0.35, zoom: 1, vYaw: 0, vPitch: 0,
    // 2.0.1：放大后可拖拽平移；panX/panY 为球心相对可用带中心的屏幕偏移
    panX: 0, panY: 0, cx0: 0, cy0: 0, R0: 1,
    drag: null, hits: [], zoomTimer: 0,
    insetKey: '', insetAt: 0, insets: { l: 0, r: 0 },
    points: [], top: [], cnIps: 0, osIps: 0, total: 0
  };
  (function () {
    var M = window.IPSENSE_MAP;
    var ga = Math.PI * (3 - Math.sqrt(5)), i, y, r, th;
    // 掩膜缺失时 flags 为 null → 一律按海洋处理，退化为上一版均匀点阵
    var flags = (M && M.globeLandFlags) ? M.globeLandFlags(GLOBE.n) : null;
    for (i = 0; i < GLOBE.n; i++) {
      y = 1 - (2 * (i + 0.5)) / GLOBE.n;
      r = Math.sqrt(Math.max(0, 1 - y * y));
      th = ga * i;
      // 第 4 位 = 是否陆地。海洋点保留（很暗很小），陆地点头像更亮更大
      // → 稀疏点阵里也能读出大陆轮廓。
      var ld = (flags && flags[i]) ? 1 : 0;
      GLOBE.dots.push([Math.cos(th) * r, y, Math.sin(th) * r, ld]);
    }
  })();
  // 经纬度 → 单位向量；yaw 取 -lng 时该经度正对观察者
  function globeVec(lat, lng) {
    var la = (Number(lat) || 0) * Math.PI / 180, lo = (Number(lng) || 0) * Math.PI / 180;
    var cl = Math.cos(la);
    return [cl * Math.sin(lo), Math.sin(la), cl * Math.cos(lo)];
  }
  // 正交投影：绕 Y 轴 yaw、绕 X 轴 pitch，返回 [屏幕 x, 屏幕 y, 深度 z]（z>0 为正面）
  function globeProj(v, cx, cy, R) {
    var x = v[0], y = v[1], z = v[2];
    var cy1 = Math.cos(GLOBE.yaw), sy1 = Math.sin(GLOBE.yaw);
    var x1 = x * cy1 + z * sy1, z1 = -x * sy1 + z * cy1;
    var cp = Math.cos(GLOBE.pitch), sp = Math.sin(GLOBE.pitch);
    var y2 = y * cp - z1 * sp, z2 = y * sp + z1 * cp;
    return [cx + R * x1, cy - R * y2, z2];
  }
  // 大圆插值 + 沿法向抬升，抬升幅度随角距收敛，短弧不会鼓成回环
  function globeArc(a, b, seg) {
    var dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    dot = Math.max(-1, Math.min(1, dot));
    var om = Math.acos(dot), so = Math.sin(om), out = [], i, t, k1, k2, lift;
    if (so < 1e-6) return [a, b];
    for (i = 0; i <= seg; i++) {
      t = i / seg;
      k1 = Math.sin((1 - t) * om) / so;
      k2 = Math.sin(t * om) / so;
      lift = 1 + 0.2 * Math.sin(Math.PI * t) * Math.min(1, om / 1.4);
      out.push([(a[0] * k1 + b[0] * k2) * lift,
                (a[1] * k1 + b[1] * k2) * lift,
                (a[2] * k1 + b[2] * k2) * lift]);
    }
    return out;
  }
  // 沿已采样的弧线取参数 t∈[0,1] 处的三维点（线性插值）。
  // 能量包与弧线本体共用同一批采样点 → 能量包必然落在弧线上，不会飞出去。
  function globeArcAt(v, t) {
    var n = v.length - 1;
    if (n < 1) return v[0];
    var f = (t < 0 ? 0 : (t > 1 ? 1 : t)) * n;
    var i = Math.min(n - 1, Math.floor(f)), k = f - i;
    var a = v[i], b = v[i + 1];
    return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
  }
  // 能量包参数（与 map/energy.js 的 PULSE 同一套思路，按频率档区分）。
  // count = 每条弧同时在跑的能量包数；len = 拖尾占弧长比例；period = 跑完一趟的毫秒数；
  // w = 头部线宽。档位越高能量越密、越长、越快。
  var GPULSE = {
    1: { count: 2, len: 0.20, period: 5000, w: 1.6 },
    2: { count: 2, len: 0.24, period: 4300, w: 1.9 },
    3: { count: 3, len: 0.28, period: 3600, w: 2.2 },
    4: { count: 3, len: 0.32, period: 3000, w: 2.6 },
    5: { count: 4, len: 0.36, period: 2500, w: 3.0 }
  };
  var GSEG = 10;           // 每个能量包的拖尾段数
  var GMAX_PULSES = 240;   // 单帧能量包上限，控制每帧成本
  // ease-in：越靠近本机越快（像被吸进去）。
  // 不用纯 t³ —— 地球弧线在屏幕上很短，t³ 会让能量包大半时间卡在起点附近看不出流动；
  // 用「线性 + t³ 混合」保留加速感，又保证起点段也在动。
  function gEaseIn(t) {
    t = t < 0 ? 0 : (t > 1 ? 1 : t);
    return 0.38 * t + 0.62 * t * t * t;
  }
  // 按「本图内相对连接频率」分 5 档（与 NS.assignTier 同一口径：log1p 归一），
  // 保证任意时间范围下档位都能拉开；全部相同则统一落中档。
  function globeTiers(list) {
    var logs = list.map(function (b) { return Math.log1p(Math.max(0, Number(b.n) || 0)); });
    var lo = Math.min.apply(null, logs), hi = Math.max.apply(null, logs);
    var span = hi - lo;
    list.forEach(function (b, i) {
      var r = span > 1e-6 ? (logs[i] - lo) / span : 0.5;
      b.tier = Math.max(1, Math.min(5, 1 + Math.floor(r * 5)));
    });
    return list;
  }
  // 按「范围 + 城市」聚合：城市缺失时退化到省（境内）/ 国家或地区（境外）。
  // 坐标取组内按次数加权平均，避免离线库按 IP 做 MD5 抖动产生的假散点。
  function globeCollect() {
    var hs = S.hotspots || [], bins = {}, keys = [], i, h, b, key, n;
    var cn = 0, os = 0, total = 0;
    for (i = 0; i < hs.length; i++) {
      h = hs[i];
      if (h.lat == null || h.lng == null) continue;
      if (h.scope !== 'cn' && h.scope !== 'overseas') continue;
      n = Number(h.n) || 1;
      total += n;
      if (h.scope === 'cn') cn++; else os++;
      var city = String(h.city || '').trim();
      var prov = String(h.province || '').trim();
      var ctry = String(h.country || '').trim();
      var name = city || (h.scope === 'cn' ? prov : ctry);
      if (!name) continue;
      key = h.scope + '|' + name;
      b = bins[key];
      if (!b) {
        b = bins[key] = { name: name, scope: h.scope, lat: 0, lng: 0, w: 0,
                          n: 0, prov: '', ctry: '' };
        keys.push(key);
      }
      b.lat += Number(h.lat) * n; b.lng += Number(h.lng) * n; b.w += n; b.n += n;
      if (!b.prov && prov) b.prov = prov;
      if (!b.ctry && ctry) b.ctry = ctry;
    }
    var pts = keys.map(function (k) {
      b = bins[k];
      return { name: b.name, scope: b.scope, lat: b.lat / b.w, lng: b.lng / b.w,
               n: b.n, prov: b.prov, ctry: b.ctry };
    });
    pts.sort(function (x, y) { return y.n - x.n; });
    globeTiers(pts);
    GLOBE.points = pts;
    GLOBE.top = pts.slice(0, 5);
    GLOBE.cnIps = cn; GLOBE.osIps = os; GLOBE.total = total;
  }
  // 图例 / TOP5 / 底部统计只在数据变化时写 DOM，不进每帧循环
  function globeChrome() {
    var lg = $('globeLegend'), tp = $('globeTop'), ft = $('globeFoot'), st = $('globeStat');
    if (lg) {
      lg.innerHTML =
        '<span><i class="gl-cn"></i>境内 <b>' + num(GLOBE.cnIps) + '</b></span>' +
        '<span><i class="gl-os"></i>境外 <b>' + num(GLOBE.osIps) + '</b></span>' +
        '<span><i class="gl-home"></i>本机</span>';
    }
    if (tp) {
      tp.innerHTML = '<h4>来源 TOP 5</h4>' + (GLOBE.top.length
        ? '<ol>' + GLOBE.top.map(function (p) {
            return '<li>' + esc(p.name) + '<b>' + num(p.n) + '</b></li>';
          }).join('') + '</ol>'
        : '<div class="empty">暂无来源</div>');
    }
    if (ft) {
      ft.innerHTML = '<b>' + num(GLOBE.total) + '</b><span>24h 访问次数</span>' +
                     '<em>' + num(GLOBE.points.length) + '</em><span>来源点位</span>';
    }
    if (st) {
      // 2.0.1：这条提示原先在右上角，会压住图例；改到左下角（原 #globeNote 腾出的位置），
      // 文案同步补上「双指捏合」与屏幕缩放按钮。
      st.textContent = '滚轮 / 双指捏合 / ＋－ 按钮缩放 · 放大后拖拽平移 · 点击光点下钻 · 双击复位';
    }
  }
  // 量出左右浮层占位，让球体只在中间可用带内居中（窄屏不与 TOP5 / 统计互相压盖）。
  // 浮层用 CSS 固定在左上 / 右下，这里按其固定宽度 + 间距取保守值，不依赖布局测量，
  // 避免每帧 getBoundingClientRect 触发重排。
  function globeInsets(c) {
    var w = c.clientWidth || 600;
    var narrow = w < 900;
    var top = $('globeTop'), foot = $('globeFoot');
    var tw = top ? (narrow ? 118 : 150) : 0;
    var fw = foot ? (narrow ? 96 : 132) : 0;
    return { l: tw ? tw + 34 : 0, r: fw ? fw + 34 : 0 };
  }
  // 实时量出球体几何：draw 与滚轮缩放共用，避免缓存值与实时布局不同步导致锚点漂移
  function globeGeom() {
    var c = $('globeCanvas');
    var w = (c && c.clientWidth) || 600, h = (c && c.clientHeight) || 420;
    var ins = globeInsets(c);
    var bandW = Math.max(140, w - ins.l - ins.r);
    var narrow = w < 900;
    // 2.0.1：底部左下角现在放操作提示（#globeStat）与缩放按钮，底部安全带加高
    var padT = narrow ? 42 : 13, padB = narrow ? 52 : 34;
    var availH = Math.max(120, h - padT - padB);
    return { cx0: ins.l + bandW / 2, cy0: padT + availH / 2,
             R0: Math.min(bandW * 0.5, availH * 0.5), w: w, h: h };
  }
  function globeDraw() {
    var c = $('globeCanvas');
    if (!c) return;
    var dpr = window.devicePixelRatio || 1;
    var w = c.clientWidth || 600, h = c.clientHeight || 420;
    var pw = Math.round(w * dpr), ph = Math.round(h * dpr);
    if (c.width !== pw || c.height !== ph) { c.width = pw; c.height = ph; }
    var ctx = c.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    // 球体只在左侧 TOP5 与右下统计之间的可用带内居中，窄屏不再互相压盖；
    // 窄屏另留上下安全带，避开右上提示条与左下合规说明
    var gm = globeGeom();
    GLOBE.cx0 = gm.cx0; GLOBE.cy0 = gm.cy0; GLOBE.R0 = gm.R0;
    var cx = GLOBE.cx0 + GLOBE.panX, cy = GLOBE.cy0 + GLOBE.panY;
    var R = GLOBE.R0 * GLOBE.zoom;
    var pts = GLOBE.points, i, j, p, a, g, rad, col, maxN;

    // 球体：底色渐变 + 边缘描线
    g = ctx.createRadialGradient(cx - R * 0.32, cy - R * 0.36, R * 0.08, cx, cy, R * 1.02);
    g.addColorStop(0, 'rgba(40,92,150,.42)');
    g.addColorStop(0.72, 'rgba(12,36,70,.50)');
    g.addColorStop(1, 'rgba(6,16,34,.18)');
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = 'rgba(96,165,250,.30)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.stroke();

    // 稀疏点阵（3200 点，与上一版一致）：陆地点头像更亮更大，海洋点很暗很小，
    // 背面剔除 + 按深度衰减亮度。缩放后点径不再无限变大（clamp），保证点不糊成一片。
    var ds = Math.max(2.2, Math.min(6.5, R * 0.016));
    var dm = Math.max(1.3, Math.min(3.2, ds * 0.5));
    for (i = 0; i < GLOBE.dots.length; i++) {
      p = globeProj(GLOBE.dots[i], cx, cy, R);
      if (p[2] <= 0.03) continue;
      if (GLOBE.dots[i][3]) {
        a = 0.40 + 0.58 * Math.pow(p[2], 1.3);
        ctx.fillStyle = 'rgba(96,165,250,' + a.toFixed(3) + ')';
        ctx.fillRect(p[0] - ds / 2, p[1] - ds / 2, ds, ds);
      } else {
        a = 0.10 + 0.16 * p[2];
        ctx.fillStyle = 'rgba(96,165,250,' + a.toFixed(3) + ')';
        ctx.fillRect(p[0] - dm / 2, p[1] - dm / 2, dm, dm);
      }
    }

    var home = S.home || { lat: 22.54, lng: 114.06 };
    var hv = globeVec(home.lat, home.lng);

    // 弧线：每个来源点都回连本机（境内 / 境外都画）。
    // ★ 以前写死 `if (pts[i].scope === 'cn') continue;` —— 境内来源只画点不画弧，
    //   用户看到「有的点没有连线」（12-10 真机反馈）。境内用蓝色细线区分。
    // 底线压得很暗（只表达「这里有连接」），主角是下面沿弧线涌向本机的能量包。
    var M = window.IPSENSE_MAP || {};
    var now = Date.now();
    var arcs = [];
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    ctx.lineWidth = 1.1;
    for (i = 0; i < pts.length; i++) {
      var isCn = pts[i].scope === 'cn';
      var av = globeArc(globeVec(pts[i].lat, pts[i].lng), hv, 28), started = false;
      arcs.push({ v: av, tier: pts[i].tier || 3 });
      ctx.strokeStyle = isCn ? 'rgba(74,159,224,.26)' : 'rgba(239,68,68,.20)';
      ctx.beginPath();
      for (j = 0; j < av.length; j++) {
        p = globeProj(av[j], cx, cy, R);
        if (p[2] <= 0.02) { started = false; continue; }
        if (!started) { ctx.moveTo(p[0], p[1]); started = true; }
        else ctx.lineTo(p[0], p[1]);
      }
      ctx.stroke();
    }

    // 能量包：沿弧线从来源涌向本机，ease-in 越近越快（像被吸进去）。
    // 背面（z<=0.02）的段不画 —— 与底线同一套剔除规则，不会穿球而出。
    var arrive = 0, pulses = [], ai, ci, P, raw, ph;
    for (ai = 0; ai < arcs.length; ai++) {
      P = GPULSE[arcs[ai].tier] || GPULSE[3];
      for (ci = 0; ci < P.count; ci++) {
        if (pulses.length >= GMAX_PULSES) break;
        // 每条弧的每个能量包相位错开，避免全图同步
        raw = (now / P.period) + ci / P.count + (ai * 0.6180339887) % 1;
        ph = raw - Math.floor(raw);
        pulses.push({ v: arcs[ai].v, tier: arcs[ai].tier, ph: ph, len: P.len, w: P.w });
        // 接近终点时本机核心变亮（吸收闪光）
        if (ph > 0.86) arrive = Math.max(arrive, (ph - 0.86) / 0.14);
      }
    }
    // 拖尾：按档分组，每档再从最尾段到最头段逐档加亮加粗。
    // 分组是必须的 —— 一次 stroke 只能用一个 lineWidth。
    for (var tier = 1; tier <= 5; tier++) {
      var grp = pulses.filter(function (x) { return x.tier === tier; });
      if (!grp.length) continue;
      var heat = (M.ARC_HEAT && M.ARC_HEAT[tier - 1]) || '#ef4444';
      var wmax = (GPULSE[tier] || GPULSE[3]).w;
      for (var seg = GSEG; seg >= 1; seg--) {
        var u = 1 - seg / (GSEG + 1);
        ctx.beginPath();
        for (var k = 0; k < grp.length; k++) {
          var pu = grp[k];
          var head = gEaseIn(pu.ph);
          var t0 = head - (seg / GSEG) * pu.len, t1 = head - ((seg - 1) / GSEG) * pu.len;
          if (t1 <= 0 || t0 >= 1) continue;
          t0 = Math.max(0, t0); t1 = Math.min(1, t1);
          var pa = globeProj(globeArcAt(pu.v, t0), cx, cy, R);
          var pb = globeProj(globeArcAt(pu.v, t1), cx, cy, R);
          if (pa[2] <= 0.02 || pb[2] <= 0.02) continue;
          ctx.moveTo(pa[0], pa[1]); ctx.lineTo(pb[0], pb[1]);
        }
        ctx.globalAlpha = 0.85 * u * u;
        ctx.strokeStyle = seg <= 2 ? '#ffffff' : heat;
        ctx.lineWidth = 0.8 + wmax * u;
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
    // 头部亮点：带辉光，一次 fill 画完
    ctx.beginPath();
    for (var m2 = 0; m2 < pulses.length; m2++) {
      var q2 = pulses[m2], hd = gEaseIn(q2.ph);
      if (hd <= 0 || hd >= 1) continue;
      var xy = globeProj(globeArcAt(q2.v, hd), cx, cy, R);
      if (xy[2] <= 0.02) continue;
      var hr = 1.4 + q2.w * 0.42;
      ctx.moveTo(xy[0] + hr, xy[1]);
      ctx.arc(xy[0], xy[1], hr, 0, Math.PI * 2);
    }
    ctx.shadowColor = '#9fd8ff'; ctx.shadowBlur = 12;
    ctx.globalAlpha = 0.96; ctx.fillStyle = '#ffffff'; ctx.fill();
    ctx.shadowBlur = 0; ctx.globalAlpha = 1;

    // 来源光点：大小 = 访问频次（sqrt 归一），颜色区分境内 / 境外
    // 第一遍只画光点并收集标签候选，标签放到本机点之后统一绘制，
    // 否则后画的大光晕会盖住先画的标签文字。
    maxN = pts.length ? pts[0].n : 1;
    var hits = [], cands = [];
    ctx.font = '11px sans-serif';
    for (i = 0; i < pts.length; i++) {
      p = globeProj(globeVec(pts[i].lat, pts[i].lng), cx, cy, R);
      if (p[2] <= 0.03) continue;
      rad = 2.6 + 7.5 * Math.sqrt(pts[i].n / Math.max(1, maxN));
      col = pts[i].scope === 'cn' ? '74,159,224' : '239,68,68';
      ctx.fillStyle = 'rgba(' + col + ',' + (0.20 + 0.45 * p[2]).toFixed(3) + ')';
      ctx.beginPath(); ctx.arc(p[0], p[1], rad + 3.5, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = 'rgba(' + col + ',' + (0.55 + 0.45 * p[2]).toFixed(3) + ')';
      ctx.beginPath(); ctx.arc(p[0], p[1], rad, 0, Math.PI * 2); ctx.fill();
      hits.push({ x: p[0], y: p[1], r: rad + 5, p: pts[i] });
      if (i < 5) {
        cands.push({ x: p[0], y: p[1], rad: rad,
                     text: pts[i].name + ' ' + num(pts[i].n) });
      }
    }
    GLOBE.hits = hits;

    // 本机：绿色点 + 白环描边 + 吸收闪光（能量包抵达时核心瞬间变亮，⛔ 不是向外扩散的雷达环）
    p = globeProj(hv, cx, cy, R);
    if (p[2] > 0.03) {
      var boost = 1 + 0.9 * arrive;
      ctx.fillStyle = 'rgba(52,211,153,' + Math.min(0.62, 0.16 * boost).toFixed(3) + ')';
      ctx.beginPath(); ctx.arc(p[0], p[1], 15, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = 'rgba(52,211,153,' + Math.min(0.8, 0.26 * boost).toFixed(3) + ')';
      ctx.beginPath(); ctx.arc(p[0], p[1], 8.5, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#34d399';
      ctx.beginPath(); ctx.arc(p[0], p[1], 4.6, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.92)';
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(p[0], p[1], 4.6, 0, Math.PI * 2); ctx.stroke();
      cands.unshift({ x: p[0], y: p[1], rad: 5, text: '本机', home: true });
    }

    // 第二遍：标签最后画，四向候选位依次避让已占矩形与画布边界
    var placed = [];
    for (i = 0; i < cands.length; i++) {
      var cd = cands[i];
      var tw = ctx.measureText(cd.text).width + 10;
      var th = 15, gap = cd.rad + 5;
      var slots = [
        [cd.x + gap, cd.y - th / 2],            // 右
        [cd.x - gap - tw, cd.y - th / 2],       // 左
        [cd.x - tw / 2, cd.y - gap - th],       // 上
        [cd.x - tw / 2, cd.y + gap]             // 下
      ];
      var rect = null;
      for (j = 0; j < slots.length; j++) {
        var s = slots[j];
        var q = { x: s[0], y: s[1], w: tw, h: th };
        if (q.x < 2 || q.y < 2 || q.x + q.w > w - 2 || q.y + q.h > h - 2) continue;
        var clash = placed.some(function (o) {
          return !(q.x + q.w < o.x || o.x + o.w < q.x ||
                   q.y + q.h < o.y || o.y + o.h < q.y);
        });
        if (!clash) { rect = q; break; }
      }
      if (!rect) continue;
      placed.push(rect);
      ctx.fillStyle = 'rgba(7,17,34,.82)';
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
      ctx.fillStyle = cd.home ? '#6ee7b7' : '#e8f0fb';
      ctx.textBaseline = 'middle';
      ctx.fillText(cd.text, rect.x + 5, rect.y + rect.h / 2 + 0.5);
      ctx.textBaseline = 'alphabetic';
    }
  }
  function globeTick(ts) {
    if (!GLOBE.on) return;
    var dt = Math.min(48, ts - (GLOBE.lastTs || ts));
    GLOBE.lastTs = ts;
    if (!GLOBE.drag) {
      GLOBE.yaw += GLOBE.vYaw * dt / 16;
      GLOBE.pitch = Math.max(-1.15, Math.min(1.15, GLOBE.pitch + GLOBE.vPitch * dt / 16));
      GLOBE.vYaw *= 0.93; GLOBE.vPitch *= 0.93;
      // 惯性耗尽后缓慢自转，避免画面死住
      if (Math.abs(GLOBE.vYaw) < 0.0004 && Math.abs(GLOBE.vPitch) < 0.0004) {
        GLOBE.yaw += 0.0018 * dt / 16;
      }
    }
    if (ts - GLOBE.collectAt > 2000) {
      GLOBE.collectAt = ts; globeCollect(); globeChrome();
    }
    globeDraw();
    GLOBE.raf = requestAnimationFrame(globeTick);
  }
  function globeBind() {
    if (GLOBE.bound) return;
    var c = $('globeCanvas');
    if (!c) return;
    GLOBE.bound = true;
    function chip() {
      var el = $('globeZoom');
      if (!el) {
        el = document.createElement('div');
        el.className = 'globe-zoom';
        el.id = 'globeZoom';
        var wrap = $('globeWrap');
        if (wrap) wrap.appendChild(el);
      }
      return el;
    }
    function showZoom() {
      var el = chip();
      if (!el) return;
      el.textContent = Math.round(GLOBE.zoom * 100) + '%';
      el.className = 'globe-zoom show';
      clearTimeout(GLOBE.zoomTimer);
      GLOBE.zoomTimer = setTimeout(function () {
        var e2 = $('globeZoom');
        if (e2) e2.className = 'globe-zoom';
      }, 900);
    }
    function pos(e) {
      var t = (e.touches && e.touches[0]) ? e.touches[0] : e;
      var r = c.getBoundingClientRect();
      return [t.clientX - r.left, t.clientY - r.top];
    }
    // 放大到 115% 以上时左键拖拽改为平移画布（跟手），否则仍是旋转；
    // 按住 Shift 或用右键拖拽则始终旋转，方便放大后继续换面。
    function isPan(e) {
      if (e.shiftKey || e.button === 2) return false;
      return GLOBE.zoom > 1.15;
    }
    // 平移限幅：球心不能被拖出画布（至少留 40px 可见）
    function clampPan() {
      var lim = Math.max(0, globeGeom().R0 * GLOBE.zoom - 40);
      GLOBE.panX = Math.max(-lim, Math.min(lim, GLOBE.panX));
      GLOBE.panY = Math.max(-lim, Math.min(lim, GLOBE.panY));
    }
    function down(e) {
      var p = pos(e);
      GLOBE.drag = { x: p[0], y: p[1], moved: 0, pan: isPan(e) };
      GLOBE.vYaw = 0; GLOBE.vPitch = 0;
      c.className = 'globe-canvas dragging';
      if (e.cancelable) e.preventDefault();
    }
    function move(e) {
      if (!GLOBE.drag) return;
      var p = pos(e);
      var dx = p[0] - GLOBE.drag.x, dy = p[1] - GLOBE.drag.y;
      GLOBE.drag.x = p[0]; GLOBE.drag.y = p[1];
      GLOBE.drag.moved += Math.abs(dx) + Math.abs(dy);
      if (GLOBE.drag.pan) {
        GLOBE.panX += dx; GLOBE.panY += dy; clampPan();
        GLOBE.vYaw = 0; GLOBE.vPitch = 0;
      } else {
        GLOBE.yaw += dx * 0.0055;
        GLOBE.pitch = Math.max(-1.15, Math.min(1.15, GLOBE.pitch + dy * 0.0055));
        GLOBE.vYaw = dx * 0.0055; GLOBE.vPitch = dy * 0.0055;
      }
      if (e.cancelable) e.preventDefault();
    }
    function up() {
      if (!GLOBE.drag) return;
      var moved = GLOBE.drag.moved, px = GLOBE.drag.x, py = GLOBE.drag.y;
      GLOBE.drag = null;
      c.className = 'globe-canvas';
      if (moved >= 4) return;
      // 位移极小视为点击：命中最靠近的光点后复用既有地区下钻抽屉
      var hit = null, best = 1e9;
      GLOBE.hits.forEach(function (q) {
        var d = Math.sqrt((q.x - px) * (q.x - px) + (q.y - py) * (q.y - py));
        if (d <= q.r && d < best) { best = d; hit = q; }
      });
      if (!hit) return;
      var pt = hit.p, isCn = pt.scope === 'cn';
      var region = isCn ? (pt.prov || pt.name) : (pt.ctry || pt.name);
      try { openRegionProfile(region, isCn ? 'cn' : 'overseas'); } catch (err) {}
    }
    c.addEventListener('mousedown', down);
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    c.addEventListener('touchstart', down, { passive: false });
    window.addEventListener('touchmove', move, { passive: false });
    window.addEventListener('touchend', up);
    // 2.0.1：双指捏合缩放。手机浏览器没有滚轮，很多内嵌 WebView 也不给页面级
    // 捏合手势（viewport meta 已锁 user-scalable），所以这里在 canvas 上自己算。
    // 锚点取两指中点，与滚轮同一条锚定公式，放大时中点下的球面点保持不动。
    var pinch = null;
    function tdist(t) {
      var dx = t[0].clientX - t[1].clientX, dy = t[0].clientY - t[1].clientY;
      return Math.sqrt(dx * dx + dy * dy);
    }
    function tmid(t) {
      var r = c.getBoundingClientRect();
      return [(t[0].clientX + t[1].clientX) / 2 - r.left,
              (t[0].clientY + t[1].clientY) / 2 - r.top];
    }
    // 以画布坐标 p 为锚，把 zoom 从 oz 乘到 nz（滚轮 / 捏合 / 按钮共用）
    function zoomAt(p, nz) {
      var gm = globeGeom();
      var oz = GLOBE.zoom;
      nz = Math.max(0.6, Math.min(8, nz));
      if (nz === oz) return;
      var k = nz / oz;
      var c0x = gm.cx0 + GLOBE.panX, c0y = gm.cy0 + GLOBE.panY;
      GLOBE.panX = p[0] - (p[0] - c0x) * k - gm.cx0;
      GLOBE.panY = p[1] - (p[1] - c0y) * k - gm.cy0;
      GLOBE.zoom = nz;
      // 缩放路径不夹 pan：锚点必须严格不动，夹紧会把锚点下的点推走
    }
    c.addEventListener('touchstart', function (e) {
      if (!e.touches || e.touches.length < 2) return;
      GLOBE.drag = null;                       // 两指期间不做单指旋转 / 平移
      pinch = { d: tdist(e.touches) || 1, z: GLOBE.zoom };
      if (e.cancelable) e.preventDefault();
    }, { passive: false });
    c.addEventListener('touchmove', function (e) {
      if (!pinch || !e.touches || e.touches.length < 2) return;
      var d = tdist(e.touches) || 1;
      zoomAt(tmid(e.touches), pinch.z * (d / pinch.d));
      showZoom();
      if (e.cancelable) e.preventDefault();
    }, { passive: false });
    function pinchEnd(e) {
      if (!pinch) return;
      if (e && e.touches && e.touches.length >= 2) return;
      pinch = null;
    }
    c.addEventListener('touchend', pinchEnd);
    c.addEventListener('touchcancel', pinchEnd);
    // 2.0.1：屏幕缩放按钮（＋ / － / 复位）。锚点取球心，方便手机上直接放大看点位。
    var ctrl = $('globeCtrl');
    if (ctrl) {
      ctrl.onclick = function (e) {
        var b = e.target;
        while (b && b !== ctrl) {
          if (b.getAttribute && b.getAttribute('data-gz')) break;
          b = b.parentNode;
        }
        if (!b || !b.getAttribute || !b.getAttribute('data-gz')) return;
        var act = b.getAttribute('data-gz');
        var gm = globeGeom();
        if (act === 'reset') {
          GLOBE.zoom = 1; GLOBE.panX = 0; GLOBE.panY = 0;
        } else {
          zoomAt([gm.cx0, gm.cy0], GLOBE.zoom * (act === 'in' ? 1.35 : 0.74));
          clampPan();
        }
        showZoom();
      };
    }
    // 滚轮缩放以光标位置为锚：光标下的球面点保持不动，放大后不会「点跑掉」。
    // 上限从 240% 提到 800%，来源点位足够分开，可精准点击。
    c.addEventListener('wheel', function (e) {
      var p = pos(e);
      var oz = GLOBE.zoom;
      var nz = Math.max(0.6, Math.min(8, oz * (e.deltaY < 0 ? 1.08 : 0.925)));
      if (nz !== oz) {
        var gm = globeGeom();
        var k = nz / oz;
        var c0x = gm.cx0 + GLOBE.panX, c0y = gm.cy0 + GLOBE.panY;
        GLOBE.panX = p[0] - (p[0] - c0x) * k - gm.cx0;
        GLOBE.panY = p[1] - (p[1] - c0y) * k - gm.cy0;
        GLOBE.zoom = nz;
        // 缩放路径不夹 pan：锚点必须严格不动，夹紧会把光标下的点推走
      }
      showZoom();
      if (e.cancelable) e.preventDefault();
    }, { passive: false });
    // 右键拖拽用于旋转，屏蔽浏览器右键菜单
    c.addEventListener('contextmenu', function (e) { if (e.cancelable) e.preventDefault(); });
    // 双击复位：回到 100% 并把球心放回可用带中心
    c.addEventListener('dblclick', function () {
      GLOBE.zoom = 1; GLOBE.panX = 0; GLOBE.panY = 0;
      showZoom();
    });
  }
  function startGlobe() {
    if (GLOBE.on) return;
    GLOBE.on = true; GLOBE.lastTs = 0; GLOBE.collectAt = 0;
    globeBind();
    globeCollect();
    globeChrome();
    try { globeDraw(); } catch (e) {}
    GLOBE.raf = requestAnimationFrame(globeTick);
  }
  function stopGlobe() {
    if (!GLOBE.on) return;
    GLOBE.on = false;
    if (GLOBE.raf) { try { cancelAnimationFrame(GLOBE.raf); } catch (e) {} }
    GLOBE.raf = 0;
  }

  // ---- 1.1.2：全球 IP 来源分布（固定全球视图） ----
  // 合规：只搬运截图的信息结构（数量色阶、详情下钻），不自绘国界 / 省界轮廓。
  // 有密钥时复用合规底图 + 数量气泡；无密钥时降级为不绘任何边界的
  // canvas 坐标散点。境内 / 全球切换与右侧重复排名已移除，统计与排名合并到下方模块。
  function assignGeoTier(list) {
    if (!list || !list.length) return list;
    var logs = list.map(function (r) {
      return Math.log1p(Math.max(0, Number(r.count) || 0));
    });
    var lo = Math.min.apply(null, logs), hi = Math.max.apply(null, logs), span = hi - lo;
    list.forEach(function (r, i) {
      var v = span > 1e-6 ? (logs[i] - lo) / span : 0.5;
      r.heat = v;
      r.tier = Math.max(1, Math.min(5, 1 + Math.floor(v * 5)));
    });
    return list;
  }

  function renderGeoLegend() {
    var el = $('geoLegend');
    if (!el) return;
    // 气泡图用单色 + 大小编码，图例只说明「大小 = 访问量」
    el.innerHTML = '<i class="gl-dot"></i><span class="gl-txt">气泡大小 = 访问量</span>';
  }

  function renderGeoDist(data) {
    S.geoData = data || { regions: [] };
    var rs = S.geoData.regions || [];
    assignGeoTier(rs);
    var total = S.geoData.total || 0;
    var ips = rs.reduce(function (a, r) { return a + (r.ips || 0); }, 0);
    // 1.1.2：三个统计卡与双榜合并到地图下方，全页只有这一处排名
    $('rankSum').innerHTML =
      '<div><b>' + num(total) + '</b><span>访问次数</span></div>' +
      '<div><b>' + num(rs.length) + '</b><span>国家 / 地区 · 省份</span></div>' +
      '<div><b>' + num(ips) + '</b><span>独立 IP 合计</span></div>';
    $('geoStat').textContent = rs.length + ' 个国家 / 地区 · 省份 · ' + num(total) +
      ' 次访问 · 悬停看数量 · 点击气泡下钻 · 滚轮缩放 / 拖拽平移 / 双击复位';
    $('geoNote').innerHTML = '陆地轮廓为示意 · 不绘制国界与省界，边界以官方地图为准<br>' +
      '轮廓数据 © MapSVG / @svg-maps/world（CC-BY-4.0）';
    $('rankTip').textContent = '统计与地图同为当前时间范围的境内 + 境外全部来源；' +
      '1.1.15 起境内按省细分、境外按国家 / 地区细分，同省访问不再被合并成一个「中国」气泡；' +
      '气泡按内置中心点绘制，只表达数量，不代表行政边界，' +
      '中国香港 / 中国澳门 / 中国台湾均计入中国。点击排名条目或气泡可下钻该地区的来源 IP 明细。';
    renderGeoLegend();
    drawGeo();
  }

  // 陆地掩膜与渲染全部在 map/bubbles.js（NS.BubbleMap）里，
  // 这里只负责把数据喂进去、把点击 / 悬停接回来。
  // 「全球分布」= 世界气泡地图（map/bubbles.js）。
  // 呈现方式：陆地轮廓做底，单色气泡、大小 = 访问量，无连线 / 无雷达 / 不堆标签。
  // 始终用自绘陆地掩膜，不接 SDK 底图 —— 底图越花越读不出数量。
  function drawGeo() {
    var c = $('geoCanvas');
    if (!c || !window.IPSENSE_MAP) return;
    if (!S.bubbles) {
      S.bubbles = new window.IPSENSE_MAP.BubbleMap({
        canvas: c, bounds: window.IPSENSE_MAP.WORLD_BOUNDS
      });
      bindBubbleEvents(c);
    }
    S.bubbles.setData((S.geoData && S.geoData.regions) || []);
    S.bubbles.draw();
  }
  function bindBubbleEvents(c) {
    function pos(e) {
      var r = c.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    }
    // 缩放 / 平移会重画整张陆地掩膜，合并到下一帧，避免滚轮连续触发时掉帧
    var raf = 0;
    function redraw() {
      if (raf) return;
      raf = requestAnimationFrame(function () { raf = 0; S.bubbles.draw(); });
    }
    var drag = null;   // {x, y, moved}：按下后的拖拽状态

    c.style.cursor = 'grab';
    // 滚轮缩放：以光标为锚点。气泡半径是固定屏幕像素，缩放只把密集的点散开
    c.addEventListener('wheel', function (e) {
      e.preventDefault();
      var p = pos(e);
      var f = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      if (S.bubbles.zoomAt(p[0], p[1], f)) {
        S.bubbles.setHover(null, null);
        redraw();
      }
    }, { passive: false });

    c.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      drag = { x: e.clientX, y: e.clientY, moved: false };
      try { c.setPointerCapture(e.pointerId); } catch (err) { /* 老浏览器忽略 */ }
    });

    c.addEventListener('pointermove', function (e) {
      if (drag) {
        var dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        // 4px 阈值：手指 / 鼠标轻微抖动不算拖拽，否则会吃掉点击下钻
        if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
        drag.moved = true;
        drag.x = e.clientX; drag.y = e.clientY;
        c.style.cursor = 'grabbing';
        if (S.bubbles.panBy(dx, dy)) {
          S.bubbles.setHover(null, null);
          redraw();
        }
        return;
      }
      var p = pos(e);
      if (S.bubbles.setHover(p[0], p[1])) {
        c.style.cursor = S.bubbles.hover ? 'pointer' : 'grab';
        S.bubbles.draw();
      }
    });

    function endDrag(e) {
      if (!drag) return;
      var wasMoved = drag.moved;
      drag = null;
      try { c.releasePointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
      c.style.cursor = 'grab';
      if (!wasMoved && e.type === 'pointerup') {
        var p = pos(e), hit = S.bubbles.hitTest(p[0], p[1]);
        if (hit && hit.data) openRegionProfile(hit.data.name, hit.data.scope || 'all');
      }
    }
    c.addEventListener('pointerup', endDrag);
    c.addEventListener('pointercancel', endDrag);

    c.addEventListener('pointerleave', function () {
      if (drag) return;
      if (S.bubbles.setHover(null, null)) S.bubbles.draw();
      c.style.cursor = 'grab';
    });

    // 双击复位到全球视图
    c.addEventListener('dblclick', function (e) {
      e.preventDefault();
      S.bubbles.resetView();
      S.bubbles.setHover(null, null);
      S.bubbles.draw();
    });
  }

  // 地域下钻：复用 1.0.7 的「整组 IP 来源画像」抽屉，字段与地图圆点完全一致
  // 1.1.15：省份名短后缀归一（「安徽」≡「安徽省」），保证按省合并后的
  // 气泡下钻不会漏掉库里用短名保存的那些 IP。
  function canonRegion(s) {
    return String(s || '')
      .replace(/(省|市|自治区|特别行政区)$/, '')
      .replace(/(壮族|回族|维吾尔)$/, '');
  }
  function openRegionProfile(name, scope) {
    // 1.1.15：全球分布图境内按省、境外按国家细分，气泡自带 r.scope。
    // 旧逻辑把所有气泡都按 country 匹配，境内省份气泡永远匹配不到热点，
    // 点开就是「没有可展开的 IP」——这正是同省来源看起来不显示的一环。
    var hs = (S.hotspots || []).filter(function (h) {
      if (scope === 'cn') return canonRegion(h.province) === canonRegion(name);
      if (scope === 'overseas') return String(h.country || '') === name;
      return canonRegion(h.province) === canonRegion(name) ||
             String(h.country || '') === name;
    });
    if (!hs.length) {
      toast('该地区在当前热点列表中没有可展开的 IP');
      return;
    }
    var members = hs.map(function (h) {
      return { ip: h.ip, n: h.n, last_ts: h.last_ts, verdict: h.verdict,
               city: h.city || '', district: h.district || '', isp: h.isp || '',
               province: h.province || '', country: h.country || '',
               lat: h.lat, lng: h.lng, scope: scope };
    });
    if (members.length === 1) {
      openDetail(members[0].ip, {
        scope: scope,
        data: { region: name, members: members, n: members[0].n,
                lat: hs[0].lat, lng: hs[0].lng, verdict: hs[0].verdict }
      });
      return;
    }
    var lat = 0, lng = 0, wsum = 0;
    hs.forEach(function (h) { var w = h.n || 1; lat += h.lat * w; lng += h.lng * w; wsum += w; });
    openGroupProfile({
      scope: scope,
      data: { region: name, members: members,
              n: members.reduce(function (a, m) { return a + (m.n || 0); }, 0),
              lat: lat / wsum, lng: lng / wsum, verdict: hs[0].verdict }
    });
  }

  // ---- 记录表 ----
  // 1.1.20：打开一个应用（如 /fnzerror）会在同一秒并发发出一批
  // /fnzerror/api/... 请求，combined 日志逐条落库，于是表格里除路径外所有字段
  // 都相同，被同一 IP 刷屏。这里把「同秒 + 同 IP + 相同来源/归属/范围/协议/
  // 端口/判定/动作」的记录合并为一行，只记录动作，并标注合并条数与一级应用
  // 前缀；路径明细不再逐行铺开，统一到 IP 来源画像「路径明细 · 高频路径」看
  // —— 两处原本都在回答「这个 IP 访问过哪些路径」，功能重复。
  // 注意：只合并当前页可见记录，分页与总条数仍按原始事件数，导出 CSV 也仍是
  // 逐条原始明细，取证用途不受影响。
  function pathRoot(p) {
    var s = String(p || '').split('?')[0];
    var m = /^\/([^/]+)/.exec(s);
    return m ? '/' + m[1] : (s || '—');
  }
  function recGroupKey(r) {
    return [
      Math.floor(Number(r.ts) || 0), r.ip, r.source,
      r.country, r.province, r.city, r.district,
      r.scope, r.proto, r.status, r.port, r.port_src,
      r.verdict, r.action
    ].join('|');
  }
  function mergeRecords(rows) {
    var out = [], idx = {};
    (rows || []).forEach(function (r) {
      var k = recGroupKey(r);
      if (!Object.prototype.hasOwnProperty.call(idx, k)) {
        idx[k] = out.length;
        var g = {}, key;
        for (key in r) {
          if (Object.prototype.hasOwnProperty.call(r, key)) g[key] = r[key];
        }
        g._n = 1; g._paths = {}; g._roots = {};
        if (r.path) { g._paths[r.path] = 1; g._roots[pathRoot(r.path)] = 1; }
        out.push(g);
      } else {
        var cur = out[idx[k]];
        cur._n++;
        if (r.path) { cur._paths[r.path] = 1; cur._roots[pathRoot(r.path)] = 1; }
      }
    });
    out.forEach(function (g) {
      var roots = Object.keys(g._roots);
      g._root = roots.length === 1 ? roots[0] :
        (roots.length ? roots[0] + ' 等' : '—');
      g._pathN = Object.keys(g._paths).length;
    });
    return out;
  }
  // 2.0.0：第二级「折叠同类」。
  // 1.1.20 的 recGroupKey 含秒级时间戳，只合并同一秒的并发请求；真实浏览器
  // 打开一个页面会持续轮询接口，跨秒的同类请求照样把表格刷屏（截图里 09:23:40
  // ~ 09:23:47 六行除了时间之外完全相同）。
  // 这里在 mergeRecords 之后按「去掉时间」的键再聚一层：键相同的多行收成一行
  // 表头（时间显示最新一条 + 区间），点「展开」才铺开原始逐条行。
  // ⛔ 不改 recGroupKey / mergeRecords —— 历史合并口径与取证语义保持原样。
  function recFoldKey(r) {
    return [
      r.ip, r.source, r.country, r.province, r.city, r.district,
      r.scope, r.proto, r.status, r.port, r.port_src,
      r.verdict, r.action, r._root
    ].join('|');
  }
  function foldRecords(groups) {
    var out = [], idx = {};
    (groups || []).forEach(function (g) {
      var k = recFoldKey(g);
      if (!Object.prototype.hasOwnProperty.call(idx, k)) {
        idx[k] = out.length;
        var f = {}, key;
        for (key in g) {
          if (Object.prototype.hasOwnProperty.call(g, key)) f[key] = g[key];
        }
        f._rows = [g]; f._n = g._n;
        f._tsMin = g.ts; f._tsMax = g.ts;
        f._paths = {}; f._roots = {};
        Object.keys(g._paths || {}).forEach(function (p) { f._paths[p] = 1; });
        Object.keys(g._roots || {}).forEach(function (p) { f._roots[p] = 1; });
        out.push(f);
      } else {
        var cur = out[idx[k]];
        cur._rows.push(g);
        cur._n += g._n;
        if (g.ts < cur._tsMin) cur._tsMin = g.ts;
        if (g.ts > cur._tsMax) cur._tsMax = g.ts;
        Object.keys(g._paths || {}).forEach(function (p) { cur._paths[p] = 1; });
        Object.keys(g._roots || {}).forEach(function (p) { cur._roots[p] = 1; });
      }
    });
    out.forEach(function (f) {
      var roots = Object.keys(f._roots);
      f._root = roots.length === 1 ? roots[0] :
        (roots.length ? roots[0] + ' 等' : '—');
      f._pathN = Object.keys(f._paths).length;
    });
    return out;
  }
  function recRowHtml(r, cls, timeHtml, extraSub) {
    var loc = [r.country, r.province, r.city, r.district].filter(function (x) { return x && x !== '0'; }).join(' · ') || '—';
    var act = esc(r.action || VERDICT_NAME[r.verdict] || '记录');
    var sub = '<span class="act-sub">' + esc(r._root) + ' · ' +
      (r._n > 1 ? (r._n + ' 个请求已合并（' + r._pathN + ' 条路径）') :
        (r._pathN + ' 条路径')) +
      ' · 点行看路径明细</span>' + (extraSub || '');
    return '<tr class="' + (cls || '') + '" data-ip="' + esc(r.ip) + '">' +
      '<td>' + (timeHtml || tm(r.ts)) + '</td>' +
      '<td>' + esc(SRC_NAME[r.source] || r.source) + '</td>' +
      '<td><span class="ip">' + esc(r.ip) + '</span></td>' +
      '<td>' + esc(loc) + '</td>' +
      '<td><span class="badge ' + esc(r.scope) + '">' + esc(SCOPE_NAME[r.scope] || '未知') + '</span></td>' +
      '<td>' + protoChip(r.proto) + (r.status ? ' <small style="color:var(--dim)">' + r.status + '</small>' : '') + '</td>' +
      '<td title="' + esc(portHint(r.port_src)) + '">' + portLabel(r.port, r.source, r.port_src) + '</td>' +
      '<td><span class="badge ' + esc(r.verdict) + '">' + esc(VERDICT_NAME[r.verdict] || '记录') + '</span></td>' +
      '<td title="点击查看该 IP 的路径明细"><span class="act-main">' + act + '</span>' + sub + '</td></tr>';
  }
  function renderRecords(data) {
    var body = $('recBody');
    var groups = [];
    var folded = [];
    S.recData = data;  // 2.0.0：展开/收起与开关切换需要原地重渲染
    if (!data.rows || !data.rows.length) {
      body.innerHTML = '<tr><td colspan="9" class="empty">没有匹配的记录</td></tr>';
    } else {
      groups = mergeRecords(data.rows);
      // 2.0.0：默认开启「折叠同类」，把跨秒重复的同类记录收成一行表头。
      folded = S.recFold ? foldRecords(groups) : groups.map(function (g) {
        var f = {}, key;
        for (key in g) {
          if (Object.prototype.hasOwnProperty.call(g, key)) f[key] = g[key];
        }
        f._rows = [g]; f._tsMin = g.ts; f._tsMax = g.ts;
        return f;
      });
      var html = [];
      folded.forEach(function (f, i) {
        if (f._rows.length < 2) { html.push(recRowHtml(f._rows[0], '')); return; }
        var open = !!S.recOpen[i];
        // 表头时间：主行仍是最新一条，副行给区间。终点只留时分秒，避免和主行重复日期
        var tEnd = tm(f._tsMax);
        var timeHtml = tEnd + '<span class="fold-range">' + tm(f._tsMin) + ' → ' +
          tEnd.slice(-8) + '</span>';
        var extra = '<span class="act-sub">同类 ' + f._rows.length + ' 行已折叠 · 共 ' +
          num(f._n) + ' 个请求</span>' +
          '<button type="button" class="fold-btn" data-fold="' + i + '">' +
          (open ? '收起' : '展开 ' + f._rows.length + ' 行') + '</button>';
        html.push(recRowHtml(f, 'fold-head', timeHtml, extra));
        if (open) {
          f._rows.forEach(function (r) { html.push(recRowHtml(r, 'fold-sub')); });
        }
      });
      body.innerHTML = html.join('');
    }
    $('recTotal').textContent = '共 ' + num(data.total) + ' 条' +
      (groups.length ? ' · 本页合并为 ' + groups.length + ' 行' : '') +
      (S.recFold && folded.length && folded.length < groups.length
        ? ' · 折叠为 ' + folded.length + ' 行' : '');
    var pages = Math.max(1, Math.ceil(data.total / data.size));
    $('recPage').textContent = data.page + ' / ' + pages;
    $('btnPrev').disabled = data.page <= 1;
    $('btnNext').disabled = data.page >= pages;
  }

  // ==================================================================
  // 地图服务商与配置（引擎适配层在 map/engine.js）
  // ------------------------------------------------------------------
  // 合规：只内置腾讯 / 高德 / 百度 / 天地图四家，KEY 全部由用户自行申请，
  // 代码里不含任何有效密钥；国界与行政区划一律以官方底图为准。
  // 2.0 起底图 SDK 只负责「画底图 + 经纬度→像素」，弧线与动效在 canvas 叠加层。
  // ==================================================================
  var BUILTIN_PROVIDERS = (window.IPSENSE_MAP && window.IPSENSE_MAP.PROVIDERS) || [];
  function mapCustomList() { return S.mapCustom || S.cfg.map_custom || []; }
  function mapProviders() { return BUILTIN_PROVIDERS.concat(mapCustomList()); }
  function providerById(pid) {
    var l = mapProviders();
    for (var i = 0; i < l.length; i++) if (l[i].id === pid) return l[i];
    return l[0];
  }
  function providerKey(pid) {
    // 设置界面里未保存的输入优先，避免切换卡片 / 增删接口时丢失
    if (S.mapKeysDraft && Object.prototype.hasOwnProperty.call(S.mapKeysDraft, pid))
      return S.mapKeysDraft[pid];
    var keys = S.cfg.map_keys || {}, k = keys[pid];
    if (!k) {
      var l = mapCustomList();
      for (var i = 0; i < l.length; i++) if (l[i].id === pid) { k = l[i].key; break; }
    }
    if (!k && pid === 'tencent') k = S.cfg.map_key;
    return k || '';
  }
  function keyLooksReal(k) {
    return !!k && String(k).length >= 8 && String(k).indexOf('请') < 0 &&
      String(k).indexOf('替换此占位符') < 0 && String(k).indexOf('填写') !== 0;
  }
  function mapIsConfigured(pid) { return keyLooksReal(providerKey(pid || S.mapProvider)); }
  // 引擎适配层在 map/engine.js（NS.engineOf / NS.loadSdk / NS.projectorFor）
  function engLabel(id) {
    var M = window.IPSENSE_MAP;
    return (M && M.engineOf(id)) ? M.engineOf(id).label : '合规底图';
  }
  function mapProviderName() {
    var p = providerById(S.mapProvider);
    return p.name || '合规底图';
  }
  function updateFooterMap() {
    var el = $('footMap');
    if (el) el.textContent = 'IP 动态感知 · 离线归属库 ip2region · 底图服务：' +
      (mapIsConfigured() ? mapProviderName() : '未配置（坐标散点示意）');
  }
  function mapSdkUrl(p, key, cb) {
    var u = String(p.sdk || '');
    // 1.1.15：旧版本 / 手填配置里可能残留写错点号的高德域名，
    // 报出来就是「请确认能访问 webapiamap.com」这种并不存在的地址。
    // 这里统一纠正为官方域名，诊断里也会标注「已自动纠正旧域名」。
    u = u.replace(/webapiamap\.com/gi, 'webapi.amap.com')
         .replace(/webapi\.amap\.com\.cn/gi, 'webapi.amap.com');
    u = u.replace(/\{key\}/g, encodeURIComponent(key || ''))
         .replace(/\{callback\}/g, cb || '');
    return u.replace(/([?&])callback=&/, '$1').replace(/[?&]callback=$/, '');
  }
  function urlHost(u) {
    var m = /^https?:\/\/([^/:?#]+)/i.exec(u || '');
    return m ? m[1] : '地图服务';
  }

  // 坐标系转换与四家引擎的调用形状都在 map/engine.js。
  // ---- 弧线几何 ----
  // 1.0.4 的画法缺陷：弯曲高度设了 1.2° 硬下限，但境内来源是「省中心 + ±0.6° 抖动」，
  // 距本机常只有 0.1~1°，于是每条短线都鼓出比自身还大的回环并互相打结。
  // 1.0.5：弯曲高度严格与距离成比例、无下限、按视图封顶 —— 近距离几乎是直线，
  // 远距离才是优雅长弧；统一取连线左法向，从四周呈放射状汇聚到本机。
  // 按「本图内相对连接频率」分 5 档：对 log1p(n) 做 min/max 归一化。
  // 相对归一保证 1h / 30d 等任意时间范围下颜色都能拉开：最高频必为红、最低频必为青；
  // 全部来源频率相同时统一落中档，避免整张图全红或全青。
  function assignHeat(list) {
    var M = window.IPSENSE_MAP;
    // 2.0：分档逻辑的唯一实现在 map/core.js（NS.assignTier），这里只转发。
    if (M && M.assignTier) return M.assignTier(list, 'n');
    if (!list || !list.length) return list;
    var logs = list.map(function (b) {
      return Math.log1p(Math.max(0, Number(b.n) || 0));
    });
    var lo = Math.min.apply(null, logs), hi = Math.max.apply(null, logs);
    var span = hi - lo;
    list.forEach(function (b, i) {
      var r = span > 1e-6 ? (logs[i] - lo) / span : 0.5;
      b.heat = r;
      // r=1 时 floor(5)=5 会被钳到 5；最低频恒为 1
      b.tier = Math.max(1, Math.min(ARC_LEVELS, 1 + Math.floor(r * ARC_LEVELS)));
    });
    return list;
  }
  // 弧线几何已抽到 map/proj.js（NS.arcPaths / NS.pointAt）。
  // 2.0 起 app.js 不再自带 geoDist / arcControl / bezierAt / wrapSegs /
  // seamPoint / clipToWindow / worldSegs —— 两份实现一旦漂移，
  // EnergyLayer 读 g.full 就会静默拿不到采样点（12-10 踩过）。
  // 这里只补「弯曲度取设置值」这一层。
  function arcPaths(from, to, scope) {
    var M = window.IPSENSE_MAP;
    if (!M || !M.arcPaths) return { full: [], segs: [], sdkSegs: [], cross: 0 };
    return M.arcPaths(from, to, scope, S.arcBend);
  }

  // 按行政区聚合：境内按省、境外按国家。后端 hotspots 已带 province / country，
  // 坐标取组内加权平均，消除离线库按 IP 做的 MD5 抖动假散点。
  // 同省几十个 IP 只画一条，从根上避免本机周围挤满近距离乱线。
  function buildArcs(scope, home) {
    var bins = {}, keys = [], total = 0;
    S.hotspots.forEach(function (h) {
      if (h.scope !== scope || h.lat == null || h.lng == null) return;
      var lat = Number(h.lat), lng = Number(h.lng);
      total += 1;
      var region = String(scope === 'cn' ? (h.province || '') : (h.country || ''))
        .replace(/^\s*(中国|中华人民共和国)\s*/, '').trim();
      if (/^(0|-|未知|unknown|)$/i.test(region)) region = '';
      var key = region ? 'r:' + region
                       : 'g:' + Math.round(lat / 0.7) + ':' + Math.round(lng / 0.7);
      var b = bins[key];
      if (!b) {
        b = bins[key] = { lat: 0, lng: 0, w: 0, n: 0, ips: 0, region: region,
                          verdict: '', ip: '', last_ts: 0, members: [] };
        keys.push(key);
      }
      var wgt = Number(h.n) || 1;
      b.lat += lat * wgt; b.lng += lng * wgt; b.w += wgt;
      b.n += wgt; b.ips += 1;
      // 保留成员明细：点击圆点时无需请求即可先展示 IP 与最近连接时间
      b.members.push({
        ip: String(h.ip || ''), n: wgt, last_ts: Number(h.last_ts) || 0,
        verdict: h.verdict || '', city: h.city || '',
        district: h.district || '', isp: h.isp || '',
        province: h.province || '', country: h.country || '',
        lat: lat, lng: lng, scope: scope
      });
      if (h.verdict === 'attack' || (h.verdict === 'scan' && b.verdict !== 'attack')) b.verdict = h.verdict;
      if ((Number(h.last_ts) || 0) >= b.last_ts) { b.last_ts = Number(h.last_ts) || 0; b.ip = h.ip || ''; }
    });
    keys.sort(function (x, y) { return bins[y].n - bins[x].n; });
    // 1.1.15 修复「同省内 IP 在地图上不显示」：
    // 旧阈值 0.35° 太大，同省不同市（例 广州 113.26 / 深圳 114.06，差 0.8° 内）
    // 会被整组判成「与本机重合」，只留一个 2.6px 小点、不画任何线段。
    // 现在只有坐标真正重合（<0.02°，约 2km）才合并成点，其余一律画弧；
    // 短弧弯曲高度随距离收敛，不会鼓出回环（见 arcControl）。
    var near = 0, nearPts = [], kept = [];
    keys.forEach(function (k) {
      var b = bins[k];
      b.lat = b.lat / b.w; b.lng = b.lng / b.w;   // 加权平均 → 端点稳定不抖动
      if (Math.abs(b.lat - home.lat) + Math.abs(b.lng - home.lng) * 0.85 < 0.02) {
        near += b.ips;                            // 坐标完全重合：只画点，不画弧
        nearPts.push({ lat: b.lat, lng: b.lng, n: b.n, region: b.region,
                       members: b.members, verdict: b.verdict, last_ts: b.last_ts });
        return;
      }
      kept.push(b);
    });
    var limit = Math.max(5, Math.min(60, S.arcLimit));
    var list = kept.slice(0, limit).map(function (b) {
      b.g = arcPaths({ lat: b.lat, lng: b.lng }, home, scope);
      return b;
    });
    // 弧线与「近距只画点」的来源放进同一个池里比频率：本图最高频必为红、最低频必为青。
    // 按省合并后常只剩 1~2 条弧，只对 list 归一会让所有线退化成中档，颜色变化看不出来。
    var nearList = nearPts.slice(0, 12);
    assignHeat(list.concat(nearList));
    var cross = list.reduce(function (a, b) { return a + (b.g.cross || 0); }, 0);
    return { list: list, merged: Math.max(0, total - keys.length),
             skipped: Math.max(0, kept.length - limit), near: near,
             nearPts: nearList, cross: cross };
  }
  function mapSignature(home) {
    return [S.hotspots.length,
      S.hotspots.map(function (h) {
        return [h.ip, h.lat, h.lng, h.n, h.scope, h.verdict, h.province, h.country].join(',');
      }).join(';'),
      home.lat, home.lng, S.arcLimit, S.arcBend, S.tmapReady ? 1 : 0].join('|');
  }
  function refreshArcData(home, force) {
    var sig = mapSignature(home);
    if (!force && sig === S.arcData.sig) return false;
    S.arcData.sig = sig;
    S.arcData.world = buildArcs('overseas', home);
    S.arcData.cn = buildArcs('cn', home);
    S.arcDrawn = S.arcData.world.list.length + S.arcData.cn.list.length;
    S.arcMerged = S.arcData.world.merged + S.arcData.cn.merged;
    S.arcSkipped = S.arcData.world.skipped + S.arcData.cn.skipped;
    S.arcNear = S.arcData.world.near + S.arcData.cn.near;
    S.arcCross = (S.arcData.world.cross || 0) + (S.arcData.cn.cross || 0);
    return true;
  }
  function tileStat() {
    try {
      var _p = providerById(S.mapProvider);
      var _host = urlHost(mapSdkUrl(_p, providerKey(_p.id), 'x')).replace(/\./g, '\\.');
      var _re = new RegExp(_host +
        '|map\\.qq\\.com|gtimg\\.com|maptiles|mapapi\\.qq\\.com' +
        '|amap\\.com|autonavi\\.com|baidu\\.com|tianditu', 'i');
      var rs = (performance.getEntriesByType('resource') || []).filter(function (r) {
        return _re.test(r.name) && r.name.indexOf('/api/gljs') < 0 &&
               r.name.indexOf('/maps?') < 0 && r.name.indexOf('/api?type=webgl') < 0 &&
               r.name.indexOf('/api?v=4.0') < 0;
      });
      var bad = rs.filter(function (r) { return r.responseStatus && r.responseStatus >= 400; });
      return { n: rs.length, bad: bad.length, first: bad.length ? bad[0].name.split('?')[0].slice(-56) : '' };
    } catch (e) { return { n: -1, bad: 0, first: '' }; }
  }
  function mapDiag() {
    var w = $('worldMap').getBoundingClientRect(), c = $('cnMap').getBoundingClientRect();
    var t = tileStat();
    var tileText = t.n < 0 ? '浏览器不支持统计' :
      (t.n + ' 个' + (t.bad ? ' · ' + t.bad + ' 个被拒（白名单/配额）' : ' · 无 4xx'));
    var _M = window.IPSENSE_MAP;
    var _pd = providerById(S.mapProvider), _ed = _M.engineOf(_pd.engine);
    return [
      ['当前服务商', _pd.name + ( _pd.builtin ? '' : ' · 自定义')],
      ['引擎 / 坐标系', _ed.label + ' / ' + (_pd.coord || '—')],
      ['SDK 地址', _M.urlHost(_M.sdkUrl(_pd, providerKey(_pd.id), '__cb__')) +
        (/webapiamap\.com|webapi\.amap\.com\.cn/i.test(String(_pd.sdk || '')) ?
          ' · 已自动纠正旧域名' : '')],
      ['KEY 已配置', mapIsConfigured(_pd.id) ?
        '是（长度 ' + providerKey(_pd.id).length + '）' : '否'],
      ['SDK 已加载', _ed.ready() ? '是' : '否'],
      ['SDK.Map 可用', _ed.ready() ? '是' : '否'],
      ['底图状态', S.tmapState + (S.tmapError ? ' · ' + S.tmapError : '')],
      ['底图样式', mapBaseLabel() + (S.mapBase === 'satellite' ?
        '（腾讯 GL JS 官方卫星底图 · 边界以官方底图为准）' : '（默认）')],
      ['全球容器尺寸', Math.round(w.width) + ' × ' + Math.round(w.height)],
      ['中国容器尺寸', Math.round(c.width) + ' × ' + Math.round(c.height)],
      ['底图资源请求', tileText],
      ['弧线绘制', S.arcDrawn + ' 条 · 合并 ' + S.arcMerged + ' 个 · 近距 ' +
        S.arcNear + ' 个 · 省略 ' + S.arcSkipped + ' 个'],
      ['跨日期变更线', S.arcCross + ' 条 · 接缝两端按插值对齐，端点收进 ±180° 内不再回卷'],
      ['地图重绘', S.redraws + ' 次 · 最近 ' + S.lastDrawMs.toFixed(1) + ' ms（数据未变时跳过）'],
      ['刷新间隔', '事件 ' + (Number(S.cfg.map_refresh) || 3) + ' s / 地图 ' +
        (Number(S.cfg.map_heavy_refresh) || 12) + ' s'],
      ['当前地址', location.host || location.href.slice(0, 60)]
    ];
  }
  function failMap(msg) {
    // 失败必须回滚到散点示意，否则容器空白
    $('worldWrap').classList.remove('tmap-on');
    $('cnWrap').classList.remove('tmap-on');
    S.tmapReady = false;
    try { if (S.world && S.eng) S.eng.destroy(S.world); } catch (e) {}
    try { if (S.cn && S.eng) S.eng.destroy(S.cn); } catch (e) {}
    S.world = S.cn = null; S.eng = null;
    destroyGeoMap();
    setMapState('error', msg);
    $('worldNote').textContent = '底图未显示：' + msg;
    $('cnNote').textContent = '底图未显示：' + msg;
    startCanvasAnim();
    requestMapDraw(true);
    drawGeo();
  }
  function initTMap(key, force) {
    // 1.1.8：按「当前服务商」取它自己的 key 与 SDK 地址，不再写死腾讯。
    var p = providerById(S.mapProvider);
    S.mapProvider = p.id;
    var k = providerKey(p.id);
    if (!mapIsConfigured(p.id)) { startCanvasAnim(); requestMapDraw(true); return; }
    if (S.tmapReady) return;
    if (S.tmapTried && !force) return;
    S.tmapTried = true;
    S.tmapKey = k;
    var M = window.IPSENSE_MAP, eng = M.engineOf(p.engine);
    M.loadSdk(p, k, function () {
      if (!eng.ready()) { failMap('地图 SDK 未就绪：' + eng.label); return; }
      try { createTMaps(); }
      catch (e) { failMap('底图初始化失败：' + ((e && e.message) || '未知错误')); }
    }, function (msg) { failMap(msg); });
  }

  // ===== 2.0.0 B5 · 卫星底图（合规链路内，纯渲染层） =====
  // 只经腾讯地图 GL JS 官方 setBaseMap API 切换底图样式；不拉裸瓦片、
  // 不篡改底图、不自绘或改绘任何国界 / 海岸线 / 行政区划边界；
  // 边界一律以官方合规底图为准，版权与审图号由官方底图承载并保留。
  // 无 KEY 的 Canvas 降级路径继续只画散点、不绘任何边界，不受影响。
  function mapBaseLabel() { return S.mapBase === 'satellite' ? '卫星影像' : '矢量底图'; }
  function applyMapBase() {
    if (!S.tmapReady) return;
    var eng = window.IPSENSE_MAP.engineOf(providerById(S.mapProvider).engine);
    // 当前仅腾讯 GL JS 提供官方卫星底图；其它引擎保持合规矢量底图
    if (typeof eng.setBaseMap !== 'function') return;
    [S.world, S.cn].forEach(function (m) {
      if (!m) return;
      try { eng.setBaseMap(m, S.mapBase); }
      catch (e) { console.warn('satellite basemap fallback', e); }
    });
  }
  // ===== B5 卫星底图结束 =====

  function rebuildMap() {
    // 1.1.8：彻底销毁旧引擎实例与覆盖层，回退 Canvas，再按当前服务商重建
    [S.world, S.cn].forEach(function (m) {
      if (!m) return;
      try { if (S.eng) S.eng.destroy(m); } catch (e) {}
    });
    S.tmapReady = false; S.world = S.cn = null; S.eng = null;
    destroyGeoMap();
    S.geoCache = {}; S.tmapTried = false;
    $('worldWrap').classList.remove('tmap-on');
    $('cnWrap').classList.remove('tmap-on');
    setMapState('off');
    startCanvasAnim(); requestMapDraw(true); drawGeo();
    if (mapIsConfigured()) setTimeout(function () { initTMap('', true); }, 80);
  }
  // 2.0：底图 SDK 只负责「画底图」和「经纬度 → 容器像素」。
  // 弧线 / 来源点 / 本机标记 / 气泡全部由 canvas 叠加层绘制，
  // 于是这里不再创建任何折线图层与标记图层。
  function createTMaps() {
    var M = window.IPSENSE_MAP;
    if (!M) throw new Error('地图模块未加载');
    var p = providerById(S.mapProvider), eng = M.engineOf(p.engine);
    if (!eng.ready()) throw new Error('SDK 未就绪');
    // 关键：容器必须先有真实尺寸再 new Map。
    // display:none(0x0) 时初始化会直接抛异常，导致地图静默白屏。
    $('worldWrap').classList.add('tmap-on');
    $('cnWrap').classList.add('tmap-on');
    void $('worldMap').offsetWidth;
    void $('cnMap').offsetWidth;
    var w = $('worldMap').getBoundingClientRect(), c = $('cnMap').getBoundingClientRect();
    if (w.width < 10 || c.width < 10) {
      $('worldWrap').classList.remove('tmap-on');
      $('cnWrap').classList.remove('tmap-on');
      throw new Error('地图容器尺寸为 0（' + Math.round(w.width) + '×' + Math.round(c.height) + '）');
    }
    S.world = eng.create('worldMap', 26, 10, 2);
    S.cn = eng.create('cnMap', 35, 104, 3);
    S.eng = eng;
    S.tmapReady = true;
    setMapState('ready');
    $('worldNote').textContent = '底图 © ' + mapProviderName() + ' · ' + mapBaseLabel() +
      ' · 国界与行政区划以官方底图为准';
    $('cnNote').textContent = '底图 © ' + mapProviderName() + ' · ' + mapBaseLabel() +
      ' · 中国香港 / 澳门 / 台湾均属中国境内';
    setMapScroll(!drawerOpen());
    applyMapBase();
    bindMapSync('world'); bindMapSync('cn');
    startCanvasAnim();
    requestMapDraw(true);
  }

  // 1.0.7：点地图圆点直接复用「IP 来源记录」的「IP 来源画像」抽屉，
  // 不再弹地图内浮层，两种入口的版式与字段完全一致。
  function openPointInfo(hit) {
    if (!hit) return;
    if (hit.kind === 'home') { openHomeProfile(); return; }
    var ms = sourceMembers(hit);
    // 圆点只对应一个 IP 时，与「IP 来源记录」点行完全一致
    if (ms.length === 1) { openDetail(ms[0].ip, hit); return; }
    openGroupProfile(hit);
  }
  function kvRow(k, v) {
    return '<div class="kv"><b>' + esc(k) + '</b><span>' + esc(v) + '</span></div>';
  }
  function profileHead(big, sub, annotateIp) {
    var head = '<p class="detail-ip">' + esc(big) + '</p>' +
      '<p class="hint" style="color:var(--dim);font-size:12px">' + esc(sub) + '</p>';
    if (!annotateIp) return head;
    var cached = findOrder(annotateIp);
    // 1.1.24：输入框回归 1.1.22 的单行紧凑样式，但改成只读触发器 ——
    // 点它弹出独立「写标注」窗口，不再在画像里原地放大成多行 textarea。
    // 1.1.26：画像里只保留输入框 —— 行内「保存并加入提交单」按钮与弹窗
    // 功能重复且已失效，保存统一由写标注窗口完成。
    return '<div class="detail-ip-row"><div class="detail-ip-main">' + head + '</div>' +
      '<div class="note-inline" id="noteBox">' +
        '<div class="note-label">给这个 IP 写标注 · 点击输入框在弹窗里填写，处置完全交给外部 agent</div>' +
        '<div class="note-row">' +
          '<input type="text" id="noteInput" readonly maxlength="500" autocomplete="off" ' +
          'data-act="open-note" placeholder="点击这里写标注…" ' +
          'value="' + esc(cached ? (cached.note || '') : '') + '">' +
        '</div>' +
        '<div class="note-tip">只保存 IP 信息与你的要求，本应用<b>永远不改防火墙设置</b>、不执行任何动作。' +
        (cached ? ' <span class="note-saved">已保存 · <button type="button" class="link" data-act="open-orders">去提交单查看</button></span>' : '') +
        '</div>' +
      '</div></div>';
  }
  // 1.1.20：表格不再逐行铺路径，这里就是查看路径明细的正式入口 ——
  // 完整路径不截断（长路径换行显示）、点击可复制、给出不同路径总数。
  function pathBlock(list, total) {
    var items = list || [];
    if (!items.length) return '<div class="empty">无路径记录</div>';
    var head = total ? '<p class="hint" style="margin:0 0 8px">最近窗口内共 <b>' +
      num(total) + '</b> 条不同路径' +
      (total > items.length ? '，按次数显示前 ' + items.length + ' 条' : '') +
      '；点击任意路径可复制。</p>' : '';
    return head + '<div class="paths-full">' + items.map(function (p) {
      var full = esc(p.path);
      return '<div class="path-row" data-copy="' + full + '" title="' + full + '">' +
        '<span class="path-full">' + full + '</span>' +
        '<span class="path-n">' + num(p.n) + ' 次</span></div>';
    }).join('') + '</div>';
  }
  function bindIpSwitches(root, hit) {
    if (!root) return;
    root.onclick = function (e) {
      var back = e.target.closest('[data-act="back"]');
      if (back && hit) { openGroupProfile(hit); return; }
      var el = e.target.closest('.ip-item[data-ip]');
      if (el) openDetail(el.getAttribute('data-ip'), hit);
    };
  }
  function samePointBlock(hit, curIp) {
    var ms = sourceMembers(hit), d = hit.data || {};
    if (ms.length < 2) return '';
    return '<h3 style="font-size:13px;margin:18px 0 8px">同一圆点的其它 IP（' +
      ms.length + ' 个 · 共 ' + num(d.n || 0) + ' 次访问）</h3>' +
      '<p class="hint" style="color:var(--dim);font-size:11.5px;margin:0 0 8px">' +
      '地图按' + (hit.scope === 'overseas' ? '国家' : '省份') +
      '合并来源，点击任意 IP 切换画像</p>' +
      '<button class="profile-btn" data-act="back">← 返回「' +
      esc(sourceTitle(hit)) + '」整组画像</button>' +
      '<div id="samePointIps">' + ms.map(function (m) {
        return ipItem(m, m.ip === curIp);
      }).join('') + '</div>';
  }
  // 归属核验：展示离线库主裁决、参考源原始判定、裁决结果与置信度（1.0.8 / 1.1.30 改口径）
  // 1.1.16：Nginx combined 日志不记录目标端口。1.1.15 之前把应用自身监听
  // 端口（web_port，默认 5666）填进 port，导致本机 Web 每条都显示 5666 ——
  // 那是软件自己的端口，不是被访问的端口。现在日志没写就显示「未记录」，
  // 历史值由后端升级时一次性订正为 0；这里再兜一层旧值兼容。
  // 1.1.18：后端按证据链补录端口并带 port_src。只有当这条记录没有任何来源
  // 标注（兼容 1.1.15 前漏网的历史脏数据）、且端口恰好等于应用自身监听端口时，
  // 才兜底显示「未记录」；凡有明确来源（log_tail / log_cfg / referer 等）的端口
  // 一律显示，哪怕它数值上正好是 5666 —— 那是证据读出来的，不是硬塞进去的。
  function portLabel(p, src, portSrc) {
    var n = Number(p) || 0;
    if (n <= 0) return '未记录';
    if (!portSrc) {
      var own = Number((S.cfg || {}).web_port || 5666);
      if (src === 'local_web' && n === own) return '未记录';
    }
    return String(n);
  }

  function verifyBlock(ip, v) {
    var h = '<h3 style="font-size:13px;margin:18px 0 8px">归属核验 · 离线主裁决</h3>';
    if (!v) {
      return h + '<div class="verify-box">' +
        '<p class="hint" style="margin:0 0 10px">该 IP 尚未在线核验，当前展示的是随包离线库判定。' +
        '在线核验以离线库为主裁决，`ip.sb` 仅作参考补坐标与空缺字段，不再改动省 / 市归属。</p>' +
        '<button class="profile-btn" data-act="verify">立即在线核验</button></div>' +
        districtBlock(null);
    }
    // 1.1.15：区级信息（省 / 市 / 区县）统一进入裁决结果、每个数据源明细与画像头部
    var loc = [v.country, v.province, v.city, v.district].filter(Boolean).join(' · ');
    var l = v.local || {};
    var lloc = [l.country, l.province, l.city, l.district].filter(Boolean).join(' · ');
    h += '<div class="verify-box">' +
      '<div class="verify-top"><span class="vf-tag ' + (v.disagree ? 'warn' : 'ok') + '">' +
      (v.disagree ? '参考源有分歧' : '主裁决一致') + '</span>' +
      '<span class="vf-conf">置信度 ' + esc(CONF_NAME[v.confidence] || v.confidence || '—') +
      ' · ' + num(v.online_sources || 0) + ' 家参考源</span></div>';
    h += kvRow('裁决结果', loc || '未知') +
      kvRow('区级信息', v.district || '在线源未返回，可手工补充') +
      kvRow('本地离线库', lloc || '—') +
      kvRow('核验时间', tm(v.checked_at)) +
      kvRow('在线坐标', (v.lat != null && v.lat !== '') ? v.lat + ', ' + v.lng : '—');
    if (v.sources && v.sources.length) {
      h += '<div class="verify-src">' + v.sources.map(function (s) {
        return '<div class="vs-row"><b>' + esc(s.source || '') + '</b><span>' +
          esc([s.country, s.province, s.city, s.district].filter(Boolean).join(' · ') || '—') +
          '</span></div>';
      }).join('') + '</div>';
    }
    if (v.disagree) {
      h += '<p class="hint" style="color:var(--amber);margin:10px 0 0">' +
        '参考源与离线库判定不一致，归属仍以离线库为准。出口 IP 的归属不等于设备物理位置。</p>';
    }
    h += '<button class="profile-btn" data-act="verify">重新核验（忽略缓存）</button></div>';
    h += districtBlock(v);
    return h;
  }
  // 1.1.18：区县级归属补全入口。
  // tool.hiofd.com 的查询接口带 k/t/x/r 反爬签名、免签名返回 444，不是公开 API，
  // 因此不内置后台抓取。改为两条可用路径：
  //   ① 「站内查询」直接调用本应用已有的多源在线核验，在画像里展示逐源结果；
  //   ② 「在线校验」自动复制 IP 后打开查询页，人工核对再回填。
  function districtBlock(v) {
    v = v || {};
    return '<div class="verify-box" style="margin-top:10px">' +
      '<p class="hint" style="margin:0 0 8px">区县级归属：免费接口覆盖不全，自动补充通常为空。' +
      '可点「站内查询」直接在软件里用在线源核对，或点「在线校验」自动复制 IP 后到 ' +
      'tool.hiofd.com 查，把结果里的「区」填到下面保存。' +
      '该站接口带反爬签名、不是公开 API，本应用不内置自动抓取；' +
      '也可以在设置里填一个自己的区级接口自动补全。</p>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px">' +
      '<button class="profile-btn" data-act="incheck">站内查询（在线源直接核对）</button>' +
      '<button class="profile-btn" data-act="extcheck">在线校验（打开查询页并复制 IP）</button>' +
      '<button class="profile-btn" data-act="copyip">仅复制 IP</button></div>' +
      '<div id="inlineCheckResult" style="margin-bottom:8px"></div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
      '<input id="districtInput" type="text" maxlength="40" placeholder="例如：蜀山区" ' +
      'value="' + esc(v.district || '') + '" style="flex:1;min-width:160px;background:var(--panel-2);' +
      'border:1px solid var(--line);border-radius:8px;padding:7px 9px;color:inherit">' +
      '<button class="profile-btn" data-act="district">保存区级信息</button></div></div>';
  }
  // ---- 1.1.18 · 剪贴板可靠复制 ----
  // fnOS 内嵌 WebView / 页面未聚焦时 navigator.clipboard.writeText 会被拒绝，
  // 1.1.16 只能静默吞掉 rejection，用户点了「在线校验」却什么都没复制。
  // 这里补一层 execCommand 降级，并把成功 / 失败都明确 toast 出来。
  function legacyCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      try { ta.setSelectionRange(0, String(text).length); } catch (e) {}
      var ok = document.execCommand('copy');
      if (ta.parentNode) ta.parentNode.removeChild(ta);
      return !!ok;
    } catch (e) { return false; }
  }
  function copyTextRobust(text, cb) {
    var text = String(text || '');
    var done = false;
    function finish(ok) {
      if (done) return;
      done = true;
      if (cb) cb(ok);
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        var cp = navigator.clipboard.writeText(text);
        if (cp && cp.then) {
          // 1.1.22：部分内嵌 WebView / 无头环境里 clipboard Promise 会长期
          // pending（既不 resolve 也不 reject），补一个 600ms 兜底走旧复制，
          // 避免「复制读取提示词」点了没有任何反馈。finish 保证只回调一次。
          var fallback = setTimeout(function () { finish(legacyCopy(text)); }, 600);
          cp.then(function () {
            clearTimeout(fallback); finish(true);
          }, function () {
            clearTimeout(fallback); finish(legacyCopy(text));
          });
          return;
        }
      }
    } catch (x) {}
    if (cb) cb(legacyCopy(text));
  }

  // 画像抽屉统一事件：IP 切换 / 返回整组 / 在线核验
  function bindDetailEvents(root, ip, groupHit) {
    if (!root) return;
    root.onclick = function (e) {
      // 1.1.24：点只读标注输入框 -> 弹出独立「写标注」窗口（放在 INPUT 拦截之前）
      if (e.target && e.target.id === 'noteInput') { openNoteDialog(ip); return; }
      // 1.1.24：其余表单控件（含写标注窗口里的 textarea）不参与抽屉内点击委托
      if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
      // 1.1.26：画像里已无行内「保存并加入提交单」按钮，保存统一由写标注窗口完成。
      var oo = e.target.closest('[data-act="open-orders"]');
      if (oo) { openOrders(); return; }
      var back = e.target.closest('[data-act="back"]');
      if (back && groupHit) { openGroupProfile(groupHit); return; }
      var el = e.target.closest('.ip-item[data-ip]');
      if (el) { openDetail(el.getAttribute('data-ip'), groupHit); return; }
      // 1.1.18：window.open 必须在用户点击的同步调用栈里，否则会被浏览器拦截；
      // 复制走 Promise 降级（clipboard API → execCommand），结果明确反馈。
      var ec = e.target.closest('[data-act="extcheck"]');
      if (ec) {
        var w = window.open('https://tool.hiofd.com/ip/', '_blank', 'noopener');
        copyTextRobust(ip, function (ok) {
          toast(ok
            ? ('已复制 ' + ip + '，粘贴到查询框；查到的「区」填到下面保存')
            : ('复制未成功，请手动复制 IP：' + ip + '；查询页 ' +
               (w ? '已打开' : 'tool.hiofd.com/ip/')));
        });
        return;
      }
      var ci = e.target.closest('[data-act="copyip"]');
      if (ci) {
        copyTextRobust(ip, function (ok) {
          toast(ok ? ('已复制 ' + ip) : ('复制未成功，请手动复制：' + ip));
        });
        return;
      }
      // 1.1.18：站内查询 —— 复用后端已有的多源在线核验，不依赖第三方反爬页面。
      var ic = e.target.closest('[data-act="incheck"]');
      if (ic) {
        var box = root.querySelector('#inlineCheckResult');
        ic.disabled = true;
        if (box) box.innerHTML = '<p class="hint" style="margin:0">正在用在线源核对 ' +
          esc(ip) + '（约 2–8 秒）…</p>';
        api('api/geo/verify?ip=' + encodeURIComponent(ip) + '&force=1').then(function (r) {
          if (!r.ok) throw new Error(r.msg || '查询失败');
          var vf = r.verification || {}, g = r.geo || {};
          var srcs = vf.sources || [];
          var lines = srcs.map(function (s) {
            var loc = [s.country, s.province, s.city, s.district]
              .filter(function (x) { return x && x !== '0'; }).join(' · ') || '—';
            return '<div class="src-line"><span>' + esc(s.source || '在线源') + ' · ' +
              esc(loc) + '</span><span>' + esc(s.isp || '') + '</span></div>';
          }).join('');
          var verdict = [g.country, g.province, g.city, g.district]
            .filter(function (x) { return x && x !== '0'; }).join(' · ') || '—';
          if (box) box.innerHTML = '<div class="about-box">' +
            '<p class="hint" style="margin:0 0 6px"><b>站内查询结果</b> · 裁决：' +
            esc(verdict) + ' · 在线源 ' + num(vf.online_sources || 0) + ' 家 · 置信度 ' +
            esc(CONF_NAME[vf.confidence] || '—') + '</p>' +
            (lines || '<p class="hint" style="margin:0">在线源未返回逐源明细，' +
              '可点「在线校验」到网页人工核对。</p>') +
            '<p class="hint" style="margin:6px 0 0">在线源多数不返回区县；' +
            '把查到的「区」填进下面输入框后点「保存区级信息」即可固化。</p></div>';
          toast('站内查询完成');
          ic.disabled = false;
        }).catch(function (er) {
          if (box) box.innerHTML = '<p class="hint" style="margin:0;color:var(--amber)">' +
            '查询失败：' + esc(er.message) + '。可点「在线校验」到网页人工核对。</p>';
          ic.disabled = false;
        });
        return;
      }
      // 1.1.15：手工补充区级信息，写 geo_cache 并回写历史事件
      var di = e.target.closest('[data-act="district"]');
      if (di) {
        var box = root.querySelector('#districtInput');
        var val = box ? String(box.value || '').trim().slice(0, 40) : '';
        di.disabled = true;
        api('api/geo/district', 'POST', { ip: ip, district: val }).then(function (r) {
          if (!r.ok) throw new Error(r.msg || '保存失败');
          toast(val ? '区级信息已保存：' + val : '已清空区级信息');
          openDetail(ip, groupHit);
        }).catch(function (er) {
          toast('保存失败：' + er.message);
          di.disabled = false;
        });
        return;
      }
      var v = e.target.closest('[data-act="verify"]');
      if (!v) return;
      v.disabled = true; v.textContent = '核验中…（约 2–8 秒）';
      api('api/geo/verify?ip=' + encodeURIComponent(ip) + '&force=1').then(function (r) {
        if (!r.ok) {
          toast(r.msg || '核验失败'); v.disabled = false; v.textContent = '立即在线核验';
          return;
        }
        toast('核验完成：' + (r.geo.province || r.geo.country) +
          ' · ' + num(r.verification.online_sources) + ' 家在线源');
        openDetail(ip, groupHit);
        loadHeavy();
      }).catch(function (er) {
        toast('核验失败：' + er.message);
        v.disabled = false; v.textContent = '重新核验';
      });
    };
  }
  function sourceMembers(hit) {
    var ms = ((hit.data && hit.data.members) || []).slice();
    ms.sort(function (a, b) { return (b.n - a.n) || (b.last_ts - a.last_ts); });
    return ms;
  }
  function sourceTitle(hit) {
    return (hit.data && hit.data.region) ||
      (hit.scope === 'overseas' ? '未知国家 / 地区' : '未知省份');
  }
  function loadGroup(hit) {
    if (hit.detail !== undefined) return Promise.resolve(hit.detail);
    var ips = sourceMembers(hit).map(function (m) { return m.ip; }).filter(function (x) { return x; });
    if (!ips.length) { hit.detail = null; return Promise.resolve(null); }
    return api('api/group', 'POST', { ips: ips, rng: 'all', limit: 60 }).then(function (r) {
      hit.detail = r.data || null;
      return hit.detail;
    });
  }
  function geoText(m) {
    // 1.1.15：整组画像里的每个 IP 也展示到区级，和「IP 来源记录」口径一致
    return [m.country, m.province, m.city, m.district, m.isp]
      .filter(function (x) { return x && x !== '0'; }).join(' · ');
  }
  function ipItem(m, cur) {
    var loc = geoText(m);
    return '<div class="ip-item' + (cur ? ' cur' : '') + '" data-ip="' + esc(m.ip) +
      '" title="' + esc(loc || m.ip) + '">' +
      '<span class="ip">' + esc(m.ip) +
      (loc ? '<small class="ip-loc">' + esc(loc) + '</small>' : '') + '</span>' +
      '<span class="badge ' + esc(m.verdict || 'normal') + '">' +
      esc(VERDICT_NAME[m.verdict] || '记录') + '</span>' +
      '<span class="t">' + num(m.n) + ' 次<br>' + tm(m.last_ts) + '</span></div>';
  }
  // 整组画像：与单 IP 画像共用同一个抽屉和版式，字段换成按省/国家合并后的聚合值
  function openGroupProfile(hit) {
    var title = sourceTitle(hit), d = hit.data || {}, ms = sourceMembers(hit);
    $('detailTitle').textContent = 'IP 来源画像';
    openDrawer('detailDrawer');
    $('detailBody').innerHTML = '<div class="empty">正在读取该来源点的画像…</div>';
    loadGroup(hit).then(function (g) {
      g = g || {};
      var scopeName = hit.scope === 'overseas' ? '境外来源' : '中国境内';
      var rows = [
        ['来源地区', title], ['范围', scopeName],
        ['坐标', Number(d.lat).toFixed(3) + ', ' + Number(d.lng).toFixed(3)],
        ['累计访问', num(g.total || d.n || 0) + ' 次'],
        ['来源 IP', ms.length + ' 个'],
        ['首次 / 末次', tm(g.first_ts) + ' → ' + tm(g.last_ts)],
        ['最近判定', VERDICT_NAME[d.verdict] || d.verdict || '正常访问']
      ];
      var h = profileHead(title, scopeName + ' · 地图按' +
        (hit.scope === 'overseas' ? '国家' : '省份') + '合并的圆点') +
        '<div style="margin:14px 0">' + rows.map(function (x) { return kvRow(x[0], x[1]); }).join('') + '</div>';
      h += '<h3 style="font-size:13px;margin:18px 0 8px">来源 IP 明细（点击查看单 IP 画像）</h3>' +
        '<div id="groupIps">' + (ms.map(function (m) { return ipItem(m); }).join('') ||
          '<div class="empty">无 IP 明细</div>') + '</div>';
      h += '<h3 style="font-size:13px;margin:18px 0 8px">路径明细 · 高频路径</h3>' +
        '<p class="hint" style="margin:0 0 8px">表格已把同秒同 IP 的请求合并，这里查看该来源点的路径明细。</p>' +
        pathBlock(g.top_paths);
      h += '<h3 style="font-size:13px;margin:18px 0 8px">归属核验 · 离线主裁决</h3>' +
        '<div class="verify-box"><p class="hint" style="margin:0">本圆点合并了 ' +
        ms.length + ' 个 IP。点上方任意 IP 可查看该 IP 的归属核验结果：' +
        '离线库主裁决、参考源原始判定与置信度。</p></div>';
      h += '<h3 style="font-size:13px;margin:18px 0 8px">最近 20 条动作（精确到秒）</h3>' +
        ((g.recent || []).slice(0, 20).map(function (x) {
          return '<div class="src-line"><span>' + tm(x.ts) + ' · ' + protoChip(x.proto) +
            ' · ' + esc(x.ip) + ' · ' +
            esc(VERDICT_NAME[x.verdict] || x.verdict || '记录') + ' · ' +
            esc(x.action || x.path || '连接') + '</span><span>' + portLabel(x.port, x.source) + '</span></div>';
        }).join('') || '<div class="empty">暂无连接记录</div>');
      $('detailBody').innerHTML = h;
      var box = $('groupIps');
      if (box) bindIpSwitches(box.parentNode, hit);
    }).catch(function (e) {
      $('detailBody').innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
    });
  }
  // 本机点：同一个「IP 来源画像」抽屉，展示出口 IP 与定位信息
  function openHomeProfile() {
    var c = S.cfg || {}, ip = c.home_ip || '—';
    $('detailTitle').textContent = 'IP 来源画像';
    openDrawer('detailDrawer');
    var rows = [
      ['标签', '本机 · ' + (c.home_label || '本机')],
      ['出口 IP', ip], ['出口归属', c.home_geo || '—'],
      ['坐标', Number(S.home.lat).toFixed(4) + ', ' + Number(S.home.lng).toFixed(4)],
      ['定位方式', c.home_source === 'manual' ? '手动填写' : (c.home_source || '自动定位')],
      ['代理出口', c.proxy_ip || '—'], ['代理归属', c.proxy_geo || '—'],
      ['定位时间', c.home_locate_at ? tm(c.home_locate_at) : '—']
    ];
    $('detailBody').innerHTML = profileHead(ip, '本机出口 · 所有弧线的汇聚中心') +
      '<div style="margin:14px 0">' + rows.map(function (x) { return kvRow(x[0], x[1]); }).join('') + '</div>' +
      '<h3 style="font-size:13px;margin:18px 0 8px">说明</h3>' +
      '<div class="src-line"><span>点击境内 / 境外来源圆点，可查看对应 IP 的完整画像与逐条连接时间</span></div>';
  }

  // ---- world / cn：弧线与动效统一交给 map/energy.js ----
  // 有 KEY 与无 KEY 走同一套绘制代码，区别只在 projector：
  //   有 KEY  → 各引擎原生投影（随 SDK 缩放 / 平移一起移动）
  //   无 KEY  → 等距圆柱投影（与降级底图同一坐标系）
  // 「一股一股能量涌入」的画法见 map/energy.js 的注释。
  // 2.0 起不再有雷达波纹 —— 用户 2026-12-10 要求三张地图都去掉。
  function energyLayer(which) {
    var M = window.IPSENSE_MAP;
    if (!M) return null;
    if (!S.energy) S.energy = {};
    if (!S.energy[which]) {
      // ★ 必须画在 <which>Fx（.fx-layer，z-index 1103、始终 display:block），
      // 不能画在 <which>Canvas（.fallback）：.map-wrap.tmap-on 时 .fallback 被
      // display:none，画布 0 尺寸且不可见 → 配了 KEY 之后弧线 / 来源点 / 本机标记
      // 全部消失（12-10 真机验收发现）。fx 层在底图蒙版(1100)之上，
      // 但 pointer-events:none，所以事件要另绑到 wrap 上。
      var c = $(which + 'Fx');
      if (!c) return null;
      S.energy[which] = new M.EnergyLayer({ canvas: c });
      bindEnergyEvents(which, $(which + 'Wrap') || c);
    }
    return S.energy[which];
  }
  // ---- 2.0.1 · 无 KEY 时境外 / 境内连线图层的自由缩放与平移 ----
  // 诉求：境外连线和境内连线的地图也可以自由缩放和移动。
  // 有 KEY 时底图 SDK 自带滚轮缩放 / 拖拽平移（setMapScroll 已放开），不归这里管；
  // 无 KEY 走的是自绘等距圆柱投影（energyProjector 的 else 分支），原本没有任何
  // 视图状态 —— 滚轮与拖拽都无效。这里给等距路径补一份 view（zoom / panX / panY），
  // 并在 bindEnergyEvents 里接管 wheel / 指针拖拽 / 双指捏合 / 双击复位。
  // ⛔ 有 KEY 时一律不接管，避免与 SDK 双重响应。
  var MAPVIEW = { world: { zoom: 1, panX: 0, panY: 0 },
                  cn:    { zoom: 1, panX: 0, panY: 0 } };
  var MAPVIEW_ZOOM_MIN = 1, MAPVIEW_ZOOM_MAX = 8;
  function mapViewOf(which) {
    return MAPVIEW[which] || (MAPVIEW[which] = { zoom: 1, panX: 0, panY: 0 });
  }
  function mapViewSize(which) {
    var c = $(which + 'Fx');
    return [(c && c.clientWidth) || 600, (c && c.clientHeight) || 340];
  }
  // 平移限幅：放大后内容不能被拖出画布（留一半画布在视野内）
  function mapViewClamp(which) {
    var v = mapViewOf(which), s = mapViewSize(which);
    var limX = Math.max(0, (s[0] * v.zoom - s[0]) / 2);
    var limY = Math.max(0, (s[1] * v.zoom - s[1]) / 2);
    v.panX = Math.max(-limX, Math.min(limX, v.panX));
    v.panY = Math.max(-limY, Math.min(limY, v.panY));
  }
  // 以画布坐标 (px, py) 为锚缩放：锚点下的地图位置保持不动
  function mapViewZoomAt(which, px, py, factor) {
    var v = mapViewOf(which), s = mapViewSize(which);
    var oz = v.zoom;
    var nz = Math.max(MAPVIEW_ZOOM_MIN, Math.min(MAPVIEW_ZOOM_MAX, oz * factor));
    if (nz === oz) return false;
    var k = nz / oz;
    var cx = s[0] / 2 + v.panX, cy = s[1] / 2 + v.panY;
    v.panX = px - (px - cx) * k - s[0] / 2;
    v.panY = py - (py - cy) * k - s[1] / 2;
    v.zoom = nz;
    mapViewClamp(which);
    mapViewMark(which);
    return true;
  }
  function mapViewReset(which) {
    var v = mapViewOf(which);
    v.zoom = 1; v.panX = 0; v.panY = 0;
    mapViewMark(which);
  }
  // 供自动化验收读取当前视图状态（与 document.body.dataset.mapMode 同一惯例）
  function mapViewMark(which) {
    try {
      var v = mapViewOf(which);
      document.body.dataset.mapView = which + ':' + v.zoom.toFixed(2) + ':' +
        Math.round(v.panX) + ':' + Math.round(v.panY);
    } catch (e) {}
  }
  // 投影：有 KEY 用引擎原生，无 KEY 用等距
  function energyProjector(which) {
    var M = window.IPSENSE_MAP;
    var map = which === 'cn' ? S.cn : S.world;
    var native = null;
    if (S.tmapReady && map && S.mapProvider) {
      native = M.projectorFor(providerById(S.mapProvider), map);
    }
    if (native) {
      // ★ 有 KEY 时 ⛔ 绝不回退等距投影：两条路径的坐标系完全不同
      //   （等距是「以本机经度为中心的 360° 窗口」，底图是引擎自己的墨卡托视图），
      //   一旦回退，点线就会落在海面上 —— 12-10 真机「错位 / 折返」根因。
      //   投影失败就返回 null（这一帧不画），由重绘循环下一帧再试。
      return function (lat, lng) { return native(lat, lng); };
    }
    return function (lat, lng) {
      var b = which === 'cn' ? M.CN_BOUNDS : M.worldCenteredBounds(S.home);
      // 量尺寸同样要用 Fx：tmap-on 时 .fallback 的 clientWidth 是 0
      var c = $(which + 'Fx');
      var w = (c && c.clientWidth) || 600, h = (c && c.clientHeight) || 340;
      var p = M.proj(lat, M.unwrapTo(lng, Number(S.home.lng) || 114.06), b, w, h);
      if (!p) return p;
      // 2.0.1：叠加自绘视图变换（缩放以画布中心为基准，再平移）
      var v = MAPVIEW[which];
      if (!v || (v.zoom === 1 && !v.panX && !v.panY)) return p;
      return [(p[0] - w / 2) * v.zoom + w / 2 + v.panX,
              (p[1] - h / 2) * v.zoom + h / 2 + v.panY];
    };
  }
  // 底图事件：各家 API 形状不同（腾讯 on / 高德 on / 百度·天地图 addEventListener）
  function mapOn(map, name, fn) {
    if (!map) return false;
    try {
      if (typeof map.on === 'function') { map.on(name, fn); return true; }
      if (typeof map.addEventListener === 'function') { map.addEventListener(name, fn); return true; }
    } catch (e) {}
    return false;
  }
  // ★ 底图一动就立刻重绘叠加层（与底图同一帧完成）。
  //   以前只靠 60ms 定时器（≈16fps），底图 60fps 拖动时叠加层永远慢半拍，
  //   表现为「点线跟踪不及时 + 抖动」（12-10 真机反馈）。
  //   一次拖动会同时触发 move / drag / center_changed / bounds_changed 四个事件，
  //   所以按帧合并成一次重绘（rAF），既跟手又不做四倍无用功。
  function bindMapSync(which) {
    var map = which === 'cn' ? S.cn : S.world;
    if (!map) return;
    ['move', 'zoom', 'rotate', 'pitch', 'bounds_changed', 'center_changed',
     'zoom_changed', 'resize', 'moveend', 'zoomend', 'idle'].forEach(function (n) {
      mapOn(map, n, function () { syncCanvas(which); });
    });
  }
  function syncCanvas(which) {
    if (!S.syncRaf) S.syncRaf = {};
    if (S.syncRaf[which]) return;
    var raf = window.requestAnimationFrame;
    if (!raf) { drawCanvas(which); return; }
    S.syncRaf[which] = raf(function () {
      S.syncRaf[which] = 0;
      try { drawCanvas(which); } catch (e) {}
    });
  }
  function bindEnergyEvents(which, c) {
    function pos(e) {
      var r = c.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    }
    // EnergyLayer 的命中项只有 {x,y,r,kind,data}；openPointInfo / openGroupProfile
    // 还要 hit.scope 才能区分「境外来源 / 中国境内」，这里补上。
    function toHit(h) {
      if (!h) return null;
      return { kind: h.kind, data: h.data, scope: which === 'cn' ? 'cn' : 'overseas' };
    }
    // 2.0.1：只有无 KEY（自绘等距投影）才接管缩放 / 平移；
    // 有 KEY 时底图 SDK 自带滚轮缩放与拖拽，这里一律不碰，避免双重响应。
    function ownView() { return !S.tmapReady; }
    var drag = null;      // {x, y, moved}
    var pinch = null;     // {d}：双指捏合的上一帧指距
    function redraw() { syncCanvas(which); }
    c.addEventListener('click', function (e) {
      var L = S.energy && S.energy[which];
      if (!L) return;
      // 拖拽 / 捏合刚结束的那一下不算点击，否则松手会误开画像抽屉
      if (drag && drag.moved) return;
      var p = pos(e), hit = L.hitTest(p[0], p[1]);
      if (hit) openPointInfo(toHit(hit));
    });
    c.addEventListener('mousemove', function (e) {
      var L = S.energy && S.energy[which];
      if (!L) return;
      if (drag) return;
      var p = pos(e);
      c.style.cursor = L.hitTest(p[0], p[1]) ? 'pointer' : '';
    });
    // ---- 2.0.1：滚轮缩放（以光标为锚） ----
    c.addEventListener('wheel', function (e) {
      if (!ownView()) return;
      var p = pos(e);
      if (mapViewZoomAt(which, p[0], p[1], e.deltaY < 0 ? 1.16 : 1 / 1.16)) redraw();
      if (e.cancelable) e.preventDefault();
    }, { passive: false });
    // ---- 2.0.1：指针拖拽平移（4px 阈值，轻微抖动不算拖拽，不吃掉点击下钻） ----
    c.addEventListener('pointerdown', function (e) {
      if (!ownView() || e.button !== 0) return;
      drag = { x: e.clientX, y: e.clientY, moved: false };
      try { c.setPointerCapture(e.pointerId); } catch (err) { /* 老浏览器忽略 */ }
    });
    c.addEventListener('pointermove', function (e) {
      if (!drag || !ownView()) return;
      var dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
      drag.moved = true;
      drag.x = e.clientX; drag.y = e.clientY;
      var v = mapViewOf(which);
      v.panX += dx; v.panY += dy;
      mapViewClamp(which);
      mapViewMark(which);
      c.style.cursor = 'grabbing';
      redraw();
    });
    function endDrag(e) {
      if (!drag) return;
      var wasMoved = drag.moved;
      // 留一帧让 click 读到 moved 标记，再清掉
      setTimeout(function () { drag = null; }, 0);
      try { c.releasePointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
      c.style.cursor = '';
      if (wasMoved && e.type === 'pointercancel') redraw();
    }
    c.addEventListener('pointerup', endDrag);
    c.addEventListener('pointercancel', endDrag);
    // ---- 2.0.1：触屏双指捏合缩放（内嵌 WebView 常锁死页面级捏合，这里自己算） ----
    function tdist(t) {
      var dx = t[0].clientX - t[1].clientX, dy = t[0].clientY - t[1].clientY;
      return Math.sqrt(dx * dx + dy * dy);
    }
    c.addEventListener('touchstart', function (e) {
      if (!ownView() || !e.touches || e.touches.length < 2) return;
      drag = null;
      pinch = { d: tdist(e.touches) || 1 };
      if (e.cancelable) e.preventDefault();
    }, { passive: false });
    c.addEventListener('touchmove', function (e) {
      if (!pinch || !ownView() || !e.touches || e.touches.length < 2) return;
      var r = c.getBoundingClientRect();
      var mx = (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left;
      var my = (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top;
      var d = tdist(e.touches) || 1;
      if (mapViewZoomAt(which, mx, my, d / pinch.d)) redraw();
      pinch.d = d;
      if (e.cancelable) e.preventDefault();
    }, { passive: false });
    function pinchEnd(e) {
      if (!pinch) return;
      if (e && e.touches && e.touches.length >= 2) return;
      pinch = null;
    }
    c.addEventListener('touchend', pinchEnd);
    c.addEventListener('touchcancel', pinchEnd);
    // ---- 2.0.1：双击复位 ----
    c.addEventListener('dblclick', function (e) {
      if (!ownView()) return;
      mapViewReset(which);
      redraw();
      if (e.cancelable) e.preventDefault();
    });
  }
  function drawCanvas(which) {
    var L = energyLayer(which);
    if (!L) return;
    var data = (which === 'cn' ? S.arcData.cn : S.arcData.world) || emptyArcs();
    L.setProjector(energyProjector(which));
    L.setHome({ lat: Number(S.home.lat) || 22.54, lng: Number(S.home.lng) || 114.06,
                label: S.home.label || '本机' });
    L.setArcs(data.list);
    L.setNear(data.nearPts);
    L.draw(Date.now());
    var total = data.list.concat(data.nearPts || [])
      .reduce(function (a, p) { return a + p.n; }, 0);
    var txt = data.list.length + ' 个来源 · ' + num(total) + ' 次访问';
    if (data.merged) txt += ' · 合并 ' + data.merged;
    if (data.near) txt += ' · 近距 ' + data.near;
    if (data.skipped) txt += ' · 省略 ' + data.skipped;
    $(which + 'Stat').textContent = txt;
    if (!S.tmapReady) {
      $(which + 'Note').textContent = S.tmapState === 'error'
        ? '底图未显示：' + S.tmapError
        : '卫星风格坐标散点示意 · 非地图影像（未绘制任何边界）；配置密钥后切换为官方合规底图';
    }
  }

  function hideMapLoading() {
    var el = $('mapLoading');
    if (el) el.classList.add('off');
    if (S.fx) S.fx.loading = false;
    try { document.body.dataset.mapLoading = 'off'; } catch (e) {}
  }

  var canvasTimer = null;
  function startCanvasAnim() {
    if (canvasTimer) return;
    // 60ms 一帧（~16fps）足够表达能量流动，不给低配设备加负担。
    // 有 KEY 时底图 SDK 自己也在动，叠加层只需跟着重投影。
    canvasTimer = setInterval(function () {
      if (document.hidden) return;
      S.anim += 2;
      try { drawCanvas('world'); drawCanvas('cn'); } catch (e) {}
    }, 60);
  }
  function stopCanvasAnim() {
    if (canvasTimer) { clearInterval(canvasTimer); canvasTimer = null; }
  }
  function drawMaps(force) {
    var t0 = (window.performance && performance.now) ? performance.now() : Date.now();
    var home = { lat: Number(S.home.lat) || 22.54, lng: Number(S.home.lng) || 114.06 };
    var changed = refreshArcData(home, force);
    if (!changed && !force) return;
    drawCanvas('world'); drawCanvas('cn');
    S.redraws++;
    S.lastDrawMs = ((window.performance && performance.now) ? performance.now() : Date.now()) - t0;
    try {
      document.body.dataset.arcDrawn = String(S.arcDrawn);
      document.body.dataset.arcMerged = String(S.arcMerged);
      document.body.dataset.arcSkipped = String(S.arcSkipped);
      document.body.dataset.arcNear = String(S.arcNear);
      document.body.dataset.mapRedraws = String(S.redraws);
    } catch (e) {}
  }
  function requestMapDraw(force) {
    // 用 setTimeout 而非 rAF：rAF 在后台标签页 / headless 下会被节流甚至不触发，
    // 会直接丢掉数据到达后的那次刷新。16 ms 窗口仍可合并同一批重复请求。
    if (S.mapRaf) { if (force) S.mapForce = true; return; }
    S.mapForce = !!force;
    S.mapRaf = setTimeout(function () {
      S.mapRaf = 0;
      drawMaps(S.mapForce);
      S.mapForce = false;
    }, 16);
  }

  // ---- 数据加载 ----
  function loadHeavy() {
    var names = ['趋势', '排名', '记录', '热点', '访问画像', '地域分布'];
    return Promise.all([
      settle(api('api/trend?rng=' + S.range), 'trend'),
      settle(api('api/ranking?rng=' + S.range), 'ranking'),
      settle(api('api/records?page=' + S.page + '&size=' + S.size + '&range=' + S.range +
          '&scope=' + $('fScope').value + '&verdict=' + $('fVerdict').value +
          '&proto=' + $('fProto').value +
          '&source=' + $('fSource').value + '&q=' + encodeURIComponent($('fQuery').value)), 'records'),
      settle(api('api/hotspots?rng=' + S.range), 'hotspots'),
      // 1.1.3：一次取 30 条，卡片显示前 8 条，放大面板复用完整列表，无需二次请求
      settle(api('api/web/overview?rng=' + S.range + '&limit=30'), 'web/overview'),
      settle(api('api/geodist?rng=' + S.range + '&scope=all&limit=40'), 'geodist')
    ]).then(function (r) {
      var bad = badNames(r, names);
      markHeavyResult(bad);
      // 失败集合变化时才提示，避免每 12 秒刷屏
      var key = bad.join('|');
      if (key && key !== S.heavyBadKey) toast('部分数据加载失败：' + bad.join('、'));
      S.heavyBadKey = key;
      // 一轮里六个接口的数据都没变 → 全部跳过重绘；失败项保留上一轮 DOM
      var sig = JSON.stringify(r.map(function (x) { return x.ok ? x.data : null; }));
      if (sig === S.heavySig) return;
      S.heavySig = sig;
      if (r[0].ok) renderTrend(r[0].data.data);
      if (r[1].ok) {
        renderRank('rankCn', r[1].data.data.cn, '', 'cn');
        renderRank('rankOs', r[1].data.data.overseas, 'os', 'overseas');
      }
      if (r[2].ok) renderRecords(r[2].data.data);
      if (r[3].ok) {
        S.hotspots = r[3].data.data || [];
        S.home = r[3].data.home || S.home;
      }
      if (r[4].ok) renderWebCards(r[4].data.data);
      if (r[5].ok) renderGeoDist(r[5].data.data);
      requestMapDraw();
    });
  }
  // 1.1.2：固定全球视图，只重取一份全球地域分布，不刷新整页
  function loadGeoDist() {
    return api('api/geodist?rng=' + S.range + '&scope=all&limit=40')
      .then(function (r) { renderGeoDist(r.data); })
      .catch(function (e) { toast('地域分布加载失败：' + e.message); });
  }
  function loadLight() {
    var names = ['状态', '实时事件', '实时列表'];
    return Promise.all([
      settle(api('api/status?rng=' + S.range), 'status'),
      settle(api('api/events?since=' + S.lastId + '&limit=200'), 'events'),
      settle(api('api/live?limit=60'), 'live')
    ]).then(function (r) {
      var bad = badNames(r, names);
      // 1.1.7：连接状态每轮都重算，不受下面数据指纹短路影响，成功即恢复
      markLightResult(bad);
      // 只看界面真正用到的字段，避免采集计数变化引起无谓 DOM 重绘
      if (r[0].ok) {
        var a = r[0].data;
        var sig = JSON.stringify([a.data, a.sources && a.sources.syslog_ok,
                                  a.sources && a.sources.geo_ready,
                                  a.geo_verify && a.geo_verify.cached,
                                  r[1].ok && r[1].data.data.last_id,
                                  r[2].ok && r[2].data.data]);
        if (sig !== S.lightSig) {
          S.lightSig = sig;
          S.geoVerify = a.geo_verify || null;
          renderStatus(a.data, a.sources);
        }
      }
      // 事件流独立：events 失败时退回 live，不再让整块实时区域跟着停更
      var evs = r[1].ok ? (r[1].data.data.events || []) : [];
      if (r[1].ok) S.lastId = r[1].data.data.last_id || S.lastId;
      if (evs.length) renderLive(evs.slice(-60));
      else if (r[2].ok) renderLive(r[2].data.data);
    });
  }
  function loadAll() { return Promise.all([loadLight(), loadHeavy()]); }

  // ---- 设置抽屉 ----
  // 1.0.12：遮罩挡不住地图 SDK 自己的滚轮手势，必须在 SDK 层关掉滚轮缩放，
  // 否则点开 IP 画像后滚轮仍会缩放底下的地图。
  // 1.1.3：放大面板同样是模态，滚轮拦截与地图缩放要一并覆盖
  function drawerOpen() {
    return $('mask').classList.contains('on') || $('zoomMask').classList.contains('on');
  }
  function setMapScroll(on) {
    S.mapScroll = on;
    if (!S.eng) return;
    [S.world, S.cn].forEach(function (m) {
      if (!m) return;
      try { S.eng.setScrollable(m, on); } catch (e) {}
    });
  }
  function destroyGeoMap() { $('geoWrap').classList.remove('tmap-on'); }
  function openDrawer(id) {
    $(id).classList.add('on'); $('mask').classList.add('on');
    setMapScroll(false);
    // 每次打开画像抽屉都清掉上一次绑定的 IP 切换事件，避免与表格行点击串扰
    if (id === 'detailDrawer') $('detailBody').onclick = null;
  }
  function closeDrawers() {
    $('settingsDrawer').classList.remove('on'); $('detailDrawer').classList.remove('on');
    $('mask').classList.remove('on');
    // 1.1.3：放大面板还开着时，不要把地图滚轮放出来
    if (!$('zoomMask').classList.contains('on')) setMapScroll(true);
  }
  function sw(key, label, hint) {
    var c = S.cfg[key] ? 'checked' : '';
    // 1.1.16：原实现里 input 是 0×0 且 opacity:0，可见滑块是不在 label 内的
    // <i>，点它根本不会切换 checkbox —— 真机上所有开关都点不动。现在让
    // label[for] 指向 input，配合 CSS 把 input 铺满整个 .switch 区域。
    var id = 'sw_' + key;
    return '<div class="field"><label for="' + id + '">' + label +
      '<br><span style="color:var(--dim);font-size:11px">' +
      hint + '</span></label><span class="switch"><input id="' + id +
      '" type="checkbox" data-k="' + key + '" ' + c + '><i></i></span></div>';
  }
  function fld(key, label, type, hint, step) {
    return '<div class="field"><label>' + label + '</label><input type="' + (type || 'text') +
      '" data-k="' + key + '" value="' + esc(S.cfg[key]) + '"' +
      (step ? ' step="' + step + '"' : '') + '></div>' +
      (hint ? '<p class="hint" style="margin:-4px 0 10px">' + hint + '</p>' : '');
  }
  function renderMapDiag() {
    var box = $('mapDiagBox'); if (!box) return;
    box.innerHTML = mapDiag().map(function (x) {
      var v = String(x[1]);
      var bad = (x[0].indexOf('尺寸') >= 0 && /^0\s|×\s*0/.test(v)) ||
                (x[0] === 'SDK 已加载' && v === '否') ||
                (x[0] === '底图资源请求' && /被拒/.test(v)) ||
                (x[0] === '底图状态' && /error|超时|失败/.test(v));
      return '<div class="kv"><b>' + esc(x[0]) + '</b><span class="' +
        (bad ? 'diag-bad' : 'diag-ok') + '">' + esc(v) + '</span></div>';
    }).join('');
  }
  function kv(k, v, bad) {
    return '<div class="kv"><b>' + esc(k) + '</b><span class="' +
      (bad ? 'diag-bad' : 'diag-ok') + '">' + esc(String(v == null ? '—' : v)) + '</span></div>';
  }
  function renderGeoSources() {
    var box = $('geoSrcBox');
    if (!box) return;
    box.innerHTML = kv('读取中', '正在查询数据源状态…');
    api('api/geo/sources').then(function (r) {
      var d = r.data || {}, c = r.cache || {};
      var h = kv('校验开关', d.enabled ? '已启用' : '已关闭', !d.enabled) +
        kv('已核验 IP', num(d.cached || 0) + ' 个（缓存 ' + num(c.count || 0) + ' 条）') +
        kv('源间分歧', num(c.disagree || 0) + ' 个') +
        kv('后台队列', num(d.queue || 0) + ' 个待校验') +
        kv('本轮成功 / 失败', num(d.verified || 0) + ' / ' + num(d.failed || 0));
      h += '<div style="margin-top:8px">' + (d.source_names || []).map(function (n) {
        var hits = (d.sources || {})[n] || 0;
        return '<div class="src-line"><span>' + esc(n) + '</span><span>' +
          (n.indexOf('本地') >= 0 ? '基础源 · 始终参与' :
            (hits ? '命中 ' + num(hits) + ' 次' : '尚无成功记录')) + '</span></div>';
      }).join('') + '</div>';
      box.innerHTML = h;
    }).catch(function (e) { box.innerHTML = kv('读取失败', e.message, true); });
  }
  function fmtLocateTime(t) {
    if (!t) return '未定位';
    var d = new Date(Number(t) * 1000);
    return isNaN(d.getTime()) ? '未定位' : d.toLocaleString('zh-CN', { hour12: false });
  }
  function renderLocate() {
    var box = $('locateBox');
    if (!box) return;
    var c = S.cfg || {};
    var src = c.home_source === 'auto' ? '自动定位' :
              (c.home_source === 'manual' ? '手动填写' : '内置默认值（未定位）');
    var rows = [
      ['出口 IP', c.home_ip || '未定位'],
      ['归属', c.home_geo || '—'],
      ['代理出口', c.home_proxy_ip || '无（未发现分流）'],
      ['定位方式', src],
      ['定位时间', fmtLocateTime(c.home_locate_at)],
      ['当前坐标', (c.home_lat || 0) + ', ' + (c.home_lng || 0)]
    ];
    box.innerHTML = rows.map(function (x) {
      return kv(x[0], x[1], x[0] === '出口 IP' && !c.home_ip);
    }).join('');
  }
  function renderLocateResult(r) {
    var onlineTxt = r.geo_text || (r.online
      ? [r.online.country, r.online.region, r.online.city].filter(Boolean).join(' ')
      : '—');
    var rows = [
      ['直连出口 IP', r.ip],
      ['代理出口 IP', r.proxy_ip || '无'],
      ['在线归属', onlineTxt],
      ['坐标来源', r.coord_source],
      ['本地库判定', (r.local && r.local.label) || '—'],
      ['已写入', r.home.label]
    ];
    var warn = r.mismatch
      ? '<p class="hint" style="color:#ffb86b;margin:8px 0 0">离线库与在线结果不一致：' +
        esc((r.local && r.local.label) || '—') + ' ≠ ' + esc(onlineTxt) +
        '。本机已采用在线结果；其它来源 IP 的归属仍以随包离线库为准。</p>'
      : '';
    $('locateResult').style.display = 'block';
    $('locateResult').innerHTML = rows.map(function (x) { return kv(x[0], x[1]); }).join('') + warn;
  }
  // ---- 1.1.11 设置界面：软件汇总日志 + 飞牛原生「应用内模态」文件夹选择器 ----
  // 真机取证（2026-11-14，读 /usr/trim/www/assets/index-BERCugxW.js 桌面壳主包与
  // /var/apps/zerrorfnos/target/ui/assets/index-DrXPtCR3.js 内打包的 @trimjs/web-app）：
  //  ZError 图一那张卡片不是 window.open 弹窗，而是 SDK 在 iframe 内通过 penpal
  //  与桌面父窗口握手后，调用父窗口暴露的 pickUserFile()，由桌面壳在「应用窗口内」
  //  渲染的原生 dialog（title / okText / creatable / sidebarGroup / fullScreen）。
  //  SDK 分流：window.parent !== window && !isStandaloneWeb → I7e() 主通道；
  //            否则 N7e() 降级，才会 window.open(..., 'width=750,height=630')。
  //  1.1.9 用 location.assign 整页跳转；1.1.10 误把 N7e 当主通道 → 新开独立窗口。
  //  桌面壳父窗口侧 connectToChild：收到 {penpal:'syn'} 回
  //  {penpal:'synAck', id, appName, config, methodNames:[...]}；
  //  子窗口回 {penpal:'ack', methodNames:[], config}；之后
  //  {penpal:'call', id, methodName, args} → {penpal:'reply', id, resolution, returnValue}。
  //  父窗口 methods 含 pickFile / pickUserFile / pickSharedFile / openFileManager / …
  //  1.1.11 三层：① penpal 主通道（同 ZError）② 应用内模态卡片 + 同源 iframe 内嵌
  //  飞牛原生 /app-auth 授权页 ③ 手填路径。全程不再 window.open，当前页面不跳走。
  //  1.1.13 真机复取证（index-BERCugxW.js / methods-CKCf4fL2.js / _method_）：
  //  父窗口 B$e 用 t[methodName].apply(t, args) 展开参数，args 必须是数组；
  //  pickUserFile 选中后强制 l8()=addUserAuthorizationPath，失败吞成 {code:1,data:[]}；
  //  W7=e=>({code:0,msg:'',data:e})、K7=(e,t)=>({code:-1/1,msg,data:t})。
  //  故主通道改 pickFile（无授权）+ args 数组化，降级改 /app-auth/pick-file，
  //  并把「空路径 / code=1」从「已取消选择」改为展示真实原因。
  var PICK_STATE_KEY = 'ipsense.pickUserFile.state';
  var PICK_AT_KEY = 'ipsense.pickUserFile.at';
  var PICK_TIMEOUT = 300000;
  var PICK_MSG_TYPE = 'ipsense:fnos-picker';
  var PICK_RESULT_KEY = 'ipsense.fnos.picker.result';
  var PICK_CB_FLAG = 'fnosPickerCallback';
  var PICK_BRIDGE_TIMEOUT = 1500;          // 对齐官方 SDK 的 host bridge 探测超时
  var PICK_CARD_TITLE = '选择汇总日志保存位置';
  var PICK_SIDEBAR = ['myFiles', 'otherShare', 'favorites'];
  var PENPAL = { syn: 'syn', synAck: 'synAck', ack: 'ack', call: 'call',
                 reply: 'reply', fulfilled: 'fulfilled', rejected: 'rejected' };
  var RANGE_LABEL = { '1h': '近 1 小时', '24h': '近 24 小时', '7d': '近 7 天',
                      '30d': '近 30 天', 'all': '全部历史' };
  var bridgePromise = null;                 // 启动时预热，避开父窗口 60s 握手超时
  var pickerWatcher = null;                 // 当前 watchPicker 的收口函数

  function pickStateNew() {
    var rnd = (window.crypto && typeof crypto.randomUUID === 'function')
      ? crypto.randomUUID()
      : Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    var s = 'ips-' + rnd;
    try {
      sessionStorage.setItem(PICK_STATE_KEY, s);
      sessionStorage.setItem(PICK_AT_KEY, String(Date.now()));
    } catch (e) {}
    return s;
  }
  function pickRead() {
    try {
      var s = sessionStorage.getItem(PICK_STATE_KEY) || '';
      var at = Number(sessionStorage.getItem(PICK_AT_KEY) || 0);
      sessionStorage.removeItem(PICK_STATE_KEY);
      sessionStorage.removeItem(PICK_AT_KEY);
      return { state: s, at: at };
    } catch (e) { return { state: '', at: 0 }; }
  }
  function currentSummaryDir() {
    var el = document.querySelector('[data-k="summary_dir"]');
    return el ? String(el.value || '').trim() : String(S.cfg.summary_dir || '');
  }
  // 复刻 @trimjs/web-app 的 connectToParent（penpal）最小客户端：
  // 只在 iframe 内启用；发 syn → 等 synAck → 回 ack → 生成父窗口方法调用代理。
  // 不引入任何外部 SDK，也不依赖全局 window.TrimApp（真机上并不存在）。
  function fnosBridge() {
    return new Promise(function (resolve, reject) {
      // 离线预览（file://）专用仿真桥：真机 http/https 永远不走这里，
      // 让探针能覆盖「主通道 pickUserFile 调用与参数」这条代码路径。
      if (location.protocol === 'file:' && window.__ipsenseMockBridge) {
        var m = window.__ipsenseMockBridge;
        try { window.__ipsenseBridgeNames = (m.names || []).slice(); } catch (e0) {}
        resolve({
          names: (m.names || []).slice(), config: m.config || {},
          call: function (name, args) {
            try {
              window.__ipsenseBridgeCalls = (window.__ipsenseBridgeCalls || [])
                .concat([{ method: name, args: args }]);
            } catch (e1) {}
            return Promise.resolve(m.result);
          }
        });
        return;
      }
      if (window.parent === window) { reject(new Error('standalone')); return; }
      var settled = false, pending = {}, seq = 0, onMsg = null;
      function cleanup() {
        try { window.removeEventListener('message', onMsg); } catch (e) {}
      }
      function fail(msg) {
        if (settled) return; settled = true; cleanup(); reject(new Error(msg));
      }
      onMsg = function (ev) {
        var d = ev.data;
        if (!d || typeof d !== 'object') return;
        if (d.penpal === PENPAL.synAck) {
          if (ev.source !== window.parent) return;
          var ackOrigin = ev.origin === 'null' ? '*' : ev.origin;
          // 回 ACK：methodNames 为空表示本应用不向父窗口暴露方法
          try {
            window.parent.postMessage({ penpal: PENPAL.ack,
                                        methodNames: [], config: {} }, ackOrigin);
          } catch (e) { fail('ack 发送失败'); return; }
          var names = Array.isArray(d.methodNames) ? d.methodNames : [];
          try { window.__ipsenseBridgeNames = names.slice(); } catch (e2) {}
          var api = {
            names: names.slice(),
            config: d.config || {},
            call: function (name, args) {
              return new Promise(function (res, rej) {
                var id = ++seq;
                pending[id] = { res: res, rej: rej };
                // 1.1.13：飞牛桌面壳父窗口处理 call 用的是
                //   new Promise(e => e(t[methodName].apply(t, args)))
                // args 必须是「参数数组」。1.1.11 / 1.1.12 误传单个对象，
                // .apply 把参数全部丢弃，pickUserFile 收到 {} →
                // directory / sidebarGroup / title 全部失效，选择器退回
                // 默认「选文件」模式，选中文件夹后返回空 data，被误报成取消。
                try {
                  window.parent.postMessage({ penpal: PENPAL.call, id: id,
                                              methodName: name, args: [args || {}] },
                                            ackOrigin);
                } catch (e3) { delete pending[id]; rej(e3); return; }
                setTimeout(function () {
                  if (!pending[id]) return;
                  delete pending[id]; rej(new Error('host call timeout: ' + name));
                }, PICK_TIMEOUT);
              });
            }
          };
          settled = true;
          resolve(api);
          return;
        }
        if (d.penpal === PENPAL.reply) {
          var p = pending[d.id]; if (!p) return;
          delete pending[d.id];
          if (d.resolution === PENPAL.rejected) {
            var v = d.returnValue || {};
            p.rej(new Error(v.message || 'host call rejected'));
          } else { p.res(d.returnValue); }
        }
      };
      try { window.addEventListener('message', onMsg); } catch (e) { fail('监听失败'); return; }
      // 官方 SDK 用 '*' 发 SYN，父窗口按 iframe.contentWindow 校验来源
      try { window.parent.postMessage({ penpal: PENPAL.syn }, '*'); }
      catch (e2) { fail('syn 发送失败'); return; }
      setTimeout(function () { fail('host bridge timeout'); }, PICK_BRIDGE_TIMEOUT);
    });
  }
  function getBridge() {
    if (!bridgePromise) {
      bridgePromise = fnosBridge();
      bridgePromise.catch(function () { bridgePromise = null; });
    }
    return bridgePromise;
  }
  // 1.1.13：飞牛桌面壳的返回形态并不统一 —— pickFile 直接给路径数组，
  // pickUserFile 给 W7/K7 包装 {code, msg, data}（code 0 成功 / -1 取消 / 1 失败）。
  // 统一归一化：拿到路径就是成功；只有明确的取消信号才提示「已取消选择」；
  // 其余一律显示真实 msg，绝不再把空路径 / code=1 兜底成「取消」把错误吞掉。
  function pickPathsFrom(r) {
    var raw = null;
    if (r == null) raw = null;
    else if (Array.isArray(r)) raw = r;
    else if (typeof r === 'string') raw = [r];
    else if (typeof r === 'object') {
      if (Array.isArray(r.data)) raw = r.data;
      else if (Array.isArray(r.paths)) raw = r.paths;
      else if (Array.isArray(r.path)) raw = r.path;
      else if (typeof r.path === 'string') raw = [r.path];
      else if (r.data && typeof r.data === 'object') {
        raw = r.data.paths || r.data.path || r.data.list || null;
      } else if (Array.isArray(r.list)) raw = r.list;
      else if (Array.isArray(r.files)) raw = r.files;
    }
    if (raw == null) return [];
    if (!Array.isArray(raw)) raw = [raw];
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      var v = raw[i], p = '';
      if (typeof v === 'string') p = v;
      else if (v && typeof v === 'object') {
        p = v.path || v.filePath || v.fullPath || v.url || v.name || '';
      }
      if (typeof p === 'string' && p.trim()) out.push(p.trim());
    }
    return out;
  }
  function pickIsCancel(r) {
    if (r && typeof r === 'object') {
      if (Number(r.code) === -1) return true;            // K7 的 Cancelled
      if (/cancel|取消/i.test(String(r.msg || r.error || ''))) return true;
    }
    return false;
  }
  function pickErrMsg(r) {
    return (r && typeof r === 'object')
      ? String(r.msg || r.error || r.message || '').trim() : '';
  }
  function finishBridge(r) {
    var paths = pickPathsFrom(r);
    if (paths.length) { saveSummaryDir(paths[0]); return; }
    if (pickIsCancel(r)) { toast('已取消选择'); return; }
    // 1.1.13：失败时给出真实原因 + 手填路径兜底，不再伪装成「取消」
    toast('选择失败：' + (pickErrMsg(r) || '没有拿到目录路径') +
          '，可手动填写 NAS 绝对路径');
  }
  function fnosPickFolder() {
    // 离线预览探针可强制走「应用内模态卡片」分支，便于截图与 DOM 验收。
    if (location.protocol === 'file:' && window.__ipsenseForcePickerCard) {
      openPickerCard(''); return;
    }
    var opts = {
      directory: true, multiple: false, title: PICK_CARD_TITLE,
      okText: '选择', creatable: true, accept: [],
      sidebarGroup: PICK_SIDEBAR.slice()
    };
    getBridge().then(function (bridge) {
      // 1.1.13：优先 pickFile —— 纯路径选择，不触发 addUserAuthorizationPath。
      // 真机取证：pickUserFile 选中后会强制调 l8() 授权，授权失败直接把结果
      // 吞成 {code:1, data:[]}；本应用只需要一个目录字符串，无需 fnOS 文件授权。
      var names = bridge.names || [];
      var method = names.indexOf('pickFile') >= 0 ? 'pickFile' : 'pickUserFile';
      return bridge.call(method, opts).then(
        function (r) { return r; },
        function (e) {
          // 选择器取消 / 方法级失败：交回 finishBridge 统一判定，不再盲目重弹卡片
          var msg = (e && e.message) || '';
          return { code: /cancel|取消/i.test(msg) ? -1 : 1, msg: msg, data: [] };
        });
    }).then(function (r) {
      finishBridge(r);
    }).catch(function (e) {
      // 仅握手失败 / 独立浏览器：应用内模态卡片，绝不新开窗口
      openPickerCard((e && e.message) || '');
    });
  }
  // 1.1.13 降级通道：应用内模态卡片。外层只画遮罩 + 标题栏 + 关闭按钮，
  // 目录树 / 左侧分组 / 新建文件夹 / 取消 / 选择全部由同源 iframe 内嵌的
  // 飞牛原生 /app-auth/pick-file 页面渲染，不自绘目录树；回跳到 picker-cb.html。
  // 走 pick-file 而非 pick-user-file：后者 onOk 要强制授权，失败只回 error。
  function pickerKeyHandler(e) {
    if (e.key === 'Escape') closePickerCard(true);
  }
  function openPickerCard(reason) {
    closePickerCard(false);
    var state = pickStateNew();
    var back = new URL(location.href);
    back.hash = '';
    var base = location.pathname.replace(/\/+$/, '');
    back.pathname = base + '/picker-cb.html';
    back.searchParams.set(PICK_CB_FLAG, '1');
    var q = new URLSearchParams();
    q.set('appName', 'ipsense');
    q.set('redirectUri', back.toString());
    q.set('redirect_uri', back.toString());   // createAppAuthRequest 两种写法都兼容
    q.set('state', state);
    q.set('directory', 'true');
    q.set('sidebarGroup', PICK_SIDEBAR.join(','));
    q.set('creatable', 'true');
    q.set('title', PICK_CARD_TITLE);
    q.set('okText', '选择');
    // 1.1.13：降级改用 /app-auth/pick-file 路由。真机取证 _method_ 页面：
    // pickUserFile 分支 onOk 会先调 addUserAuthorizationPath，失败只回
    // status=error 且不回传 path；pickFile 分支直接 k('success', paths)，
    // 无授权步骤。本应用只要一个目录字符串，走 pickFile 更稳。
    var src = location.origin + '/app-auth/pick-file?' + q.toString();

    var mask = document.createElement('div');
    mask.className = 'pick-mask'; mask.id = 'pickMask';
    mask.innerHTML =
      '<div class="pick-card" id="pickCard" role="dialog" aria-modal="true">' +
        '<div class="pick-card-head"><b>' + esc(PICK_CARD_TITLE) + '</b>' +
          '<button class="pick-x" type="button" id="pickClose" aria-label="关闭">×</button>' +
        '</div>' +
        '<div class="pick-card-body" id="pickCardBody"></div>' +
        '<div class="pick-card-foot" id="pickCardFoot">' +
          (reason ? '桌面通道不可用（' + esc(reason) + '），已切换为应用内原生授权页' :
                    '飞牛原生目录选择器 · 当前页面不跳走') +
        '</div>' +
      '</div>';
    document.body.appendChild(mask);
    $('pickClose').onclick = function () { closePickerCard(true); };
    mask.onclick = function (e) { if (e.target === mask) closePickerCard(true); };
    document.addEventListener('keydown', pickerKeyHandler);

    var body = $('pickCardBody');
    // 离线预览（file://）专用仿真：真机 http/https 永远不走这里，不构成生产后门。
    if (location.protocol === 'file:' &&
        typeof window.__ipsensePickerCardRender === 'function') {
      try { window.__ipsensePickerCardRender(body, state, src); } catch (e) {}
    } else {
      var fr = document.createElement('iframe');
      fr.id = 'pickFrame'; fr.className = 'pick-frame';
      fr.setAttribute('title', '飞牛原生文件夹选择器');
      fr.src = src;
      body.appendChild(fr);
    }
    try { window.__ipsensePickerOpen = { state: state, src: src, via: 'modal' }; }
    catch (e2) {}
    watchPicker(state);
    toast('已打开文件夹选择卡片，选好后会自动回填');
  }
  function closePickerCard(byUser) {
    var mask = $('pickMask');
    if (mask && mask.parentNode) mask.parentNode.removeChild(mask);
    document.removeEventListener('keydown', pickerKeyHandler);
    var w = pickerWatcher;
    if (w) { pickerWatcher = null; if (byUser) w.finish('cancel'); }
  }
  // 1.1.11 三路收结果：① postMessage（校验 origin + type + state）
  // ② sessionStorage 600ms 轮询（iframe 回跳页写入）③ 300s 超时。
  // 用户关闭卡片 → closePickerCard(true) 直接收口为 cancel。
  // 拿到结果后统一交给 saveSummaryDir() 走后端四层校验。
  function watchPicker(state) {
    var done = false, poll = null, timer = null, onMsg = null;
    function finish(status, paths, err) {
      if (done) return; done = true;
      if (poll) clearInterval(poll);
      if (timer) clearTimeout(timer);
      if (onMsg) { try { window.removeEventListener('message', onMsg); } catch (e) {} }
      try { sessionStorage.removeItem(PICK_RESULT_KEY); } catch (e2) {}
      pickerWatcher = null;
      closePickerCard(false);
      if (status === 'success' || status === 'ok' || status === '1') {
        var list = pickPathsFrom(paths);
        if (!list.length) {
          toast('选择失败：没有拿到目录路径，可手动填写 NAS 绝对路径'); return;
        }
        saveSummaryDir(String(list[0] || ''));
        setTimeout(renderSummaryStatus, 900);
        setTimeout(renderSummaryStatus, 2200);
      } else if (status === 'cancel') {
        toast('已取消选择');
      } else {
        // 1.1.13：error / access_denied 不再显示成「已取消选择」，给出可排查原因
        toast('选择失败' + (err ? '：' + err : '，未拿到目录') +
              '，可手动填写 NAS 绝对路径');
      }
    }
    pickerWatcher = { finish: finish };
    onMsg = function (ev) {
      if (ev.origin !== location.origin) return;
      var d = ev.data;
      if (!d || d.type !== PICK_MSG_TYPE || d.state !== state) return;
      finish(d.status, d.path, d.error);
    };
    try { window.addEventListener('message', onMsg); } catch (e) {}
    poll = setInterval(function () {
      var raw = null;
      try { raw = sessionStorage.getItem(PICK_RESULT_KEY); } catch (e2) {}
      if (!raw) return;
      try {
        var d = JSON.parse(raw);
        if (d && d.state === state) finish(d.status, d.path, d.error);
      } catch (e3) {}
    }, 600);
    timer = setTimeout(function () { finish('error', null, '等待超时（5 分钟）'); },
                       PICK_TIMEOUT);
  }
  function saveSummaryDir(dir) {
    if (!dir) { toast('没有拿到目录，请重新选择'); return; }
    // 路径一律交给后端四层校验，前端不信任选择器回传。
    api('api/summary/validate', 'POST', { path: dir }).then(function (r) {
      if (!r.ok) { toast('目录不可用：' + (r.reason || '未知原因')); return null; }
      return api('api/config', 'POST', { summary_dir: r.path || dir }).then(function (c) {
        if (!c.ok) throw new Error(c.msg || '保存失败');
        S.cfg.summary_dir = r.path || dir;
        var el = document.querySelector('[data-k="summary_dir"]');
        if (el) el.value = r.path || dir;
        renderSummaryStatus();
        toast('保存位置已设置：' + (r.path || dir));
        // 后端保存后会立即后台生成一份，稍后再取一次状态
        setTimeout(renderSummaryStatus, 1600);
        return true;
      });
    }).catch(function (e) { toast('保存位置失败：' + e.message); });
  }
  function consumePickerCallback() {
    var p;
    try { p = new URLSearchParams(location.search); } catch (e) { return false; }
    // 离线预览 / 自动化探针：只在 file:// 下允许注入模拟回调。
    // 真机走 fnOS 网关（http/https），这段永远不会生效，不构成生产后门。
    if (location.protocol === 'file:' && window.__ipsensePickerMock &&
        typeof window.__ipsensePickerMock === 'object') {
      Object.keys(window.__ipsensePickerMock).forEach(function (k) {
        p.set(k, String(window.__ipsensePickerMock[k]));
      });
    }
    if (!p.has('status') || !p.has('state')) return false;
    var method = p.get('method') || '';
    // 1.1.13：降级路由改 /app-auth/pick-file，method 可能是 pickFile / pick-file
    if (method && method !== 'pickUserFile' && method !== 'pick-user-file' &&
        method !== 'pickFile' && method !== 'pick-file') return false;
    var rec = pickRead();
    var gotState = p.get('state'), raw = p.get('path') || '[]';
    var status = p.get('status'), err = p.get('error') || '';
    if (status === 'ok' || status === '1' || status === 'true') status = 'success';
    // 先读完再清理 URL 参数，保留网关票据等原有查询串，避免刷新重复处理。
    try {
      ['status', 'method', 'appName', 'error', 'state', 'path', PICK_CB_FLAG].forEach(function (k) { p.delete(k); });
      var qs = p.toString();
      history.replaceState(null, '', location.pathname + (qs ? '?' + qs : '') + location.hash);
    } catch (e) {}
    if (!rec.state || gotState !== rec.state || (Date.now() - rec.at) > PICK_TIMEOUT) {
      toast('选择结果已过期或校验未通过，请重新选择'); return true;
    }
    var paths;
    try { paths = JSON.parse(raw); } catch (e2) { paths = []; }
    if (!Array.isArray(paths)) paths = [];
    // 1.1.11：兼容 1.1.9/1.1.10 遗留的整页回跳 URL。新路径不再走这里，
    // 由 picker-cb.html 静态回调页直接回传；此处仍把结果交给 opener / parent
    // 与同源 sessionStorage，保证旧链接刷新也能收得到。
    var payload = { type: PICK_MSG_TYPE, state: gotState, status: status,
                    path: paths, error: err };
    try { sessionStorage.setItem(PICK_RESULT_KEY, JSON.stringify(payload)); } catch (e4) {}
    try {
      if (window.opener && window.opener !== window) {
        window.opener.postMessage(payload, location.origin);
      }
      if (window.parent !== window) {
        window.parent.postMessage(payload, location.origin);
      }
    } catch (e5) {}
    if (status !== 'success') {
      // 1.1.13：只有明确 cancel 才提示取消；授权失败 / 空路径给出真实原因
      if (status === 'cancel') { toast('已取消选择'); return true; }
      toast('选择失败' + (err ? '：' + err : '，未拿到目录') +
            '，可手动填写 NAS 绝对路径');
      return true;
    }
    if (!paths.length) { toast('没有拿到目录路径'); return true; }
    saveSummaryDir(String(paths[0] || ''));
    // 没有 opener 且是顶层窗口，说明是整页回跳（旧路径 / 独立浏览器），
    // 恢复设置界面上下文；iframe 内不重复渲染。
    if (!window.opener && window.parent === window) {
      setTimeout(function () {
        api('api/sources').then(function (r) {
          renderSettings(r.data);
          openDrawer('settingsDrawer');
          var box = $('summaryServiceBox');
          if (box) setTimeout(function () {
            try { box.scrollIntoView({ block: 'start', behavior: 'smooth' }); } catch (e3) {}
          }, 120);
        }).catch(function () {});
      }, 220);
    }
    return true;
  }
  function summaryRangeOptions() {
    return [['1h', '近 1 小时'], ['24h', '近 24 小时'], ['7d', '近 7 天'],
            ['30d', '近 30 天'], ['all', '全部历史']].map(function (x) {
      return '<option value="' + x[0] + '"' +
        ((S.cfg.summary_range || '24h') === x[0] ? ' selected' : '') + '>' + x[1] + '</option>';
    }).join('');
  }
  function summaryServiceHtml() {
    var d = String(S.cfg.summary_dir || '');
    return '<div class="form-group" id="summaryServiceBox"><h3>软件汇总日志（1.1.14）</h3>' +
      '<p class="hint">把设备访问态势汇总成一份 Markdown 日志，直接交给 AI 分析并给出防护建议。' +
      '包含态势总览、高频来源 IP、可疑事件明细、地域与 Web 访问画像、频率峰值、数据口径与免责声明。' +
      '应用只观测、不修改防火墙、不封禁 IP，所有处置动作请人工确认。</p>' +
      '<div class="sum-path"><div><b>保存位置</b><span id="sumPathText">' +
      esc(d || '（未设置）') + '</span></div><div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<button class="btn primary sm" type="button" id="btnPickFolder">选择文件夹（飞牛原生）</button>' +
      '<button class="btn sm" type="button" id="btnSumValidate">校验并保存路径</button></div></div>' +
      '<div class="field"><label>手动填写 NAS 绝对路径（兜底）</label>' +
      '<input type="text" data-k="summary_dir" id="cfgSummaryDir" value="' + esc(d) +
      '" placeholder="/vol1/1000/…"></div>' +
      '<p class="hint">点「选择文件夹」会在 <b>当前应用窗口内</b>弹出飞牛原生文件夹选择卡片' +
      '（我的文件 / 他人共享 / 我的收藏 + 目录树 + 新建文件夹 + 取消 / 选择），' +
      '由飞牛桌面直接渲染，<b>不新开浏览器窗口、当前页面不跳走</b>，选好后自动回填并保存。' +
      '桌面通道不可用时（例如独立浏览器直连）自动切换为应用内嵌的飞牛原生授权页，同样不新开窗口；' +
      '也可手动填写路径。只允许 /vol、/home、/mnt、/media 下的数据目录，' +
      '应用目录与系统目录会被拒绝；目录还要通过真实可写测试。</p>' +
      sw('summary_enabled', '自动生成汇总日志', '按下方间隔在后台刷新，页面不用打开') +
      fld('summary_interval', '生成间隔（分钟，1–1440）', 'number') +
      '<div class="field"><label>统计窗口</label><select data-k="summary_range">' +
      summaryRangeOptions() + '</select></div>' +
      '<div id="sumStatusBox" class="diag-box"></div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">' +
      '<button class="btn" type="button" id="btnSumGenerate">立即生成</button>' +
      '<button class="btn" type="button" id="btnSumPreview">预览全文</button>' +
      '<button class="btn ghost" type="button" id="btnSumCopy">复制全文</button>' +
      '<button class="btn ghost" type="button" id="btnSumDownload">下载 .md</button></div>' +
      '<div id="sumPreviewBox" class="sum-preview" style="display:none"></div>' +
      '<p class="hint" style="margin:10px 0 0">固定文件名 <code>ipsense-summary-latest.md</code> 每次覆盖，' +
      '便于把同一个文件持续交给 AI；另按天归档 <code>ipsense-summary-YYYYMMDD.md</code>，' +
      '同天覆盖，不自动删除任何历史文件。</p></div>';
  }
  function renderSummaryStatus() {
    var box = $('sumStatusBox'); if (!box) return;
    api('api/summary/status').then(function (r) {
      S.summary = r.data;
      var d = r.data;
      var rows = [
        ['保存位置', d.dir || '（未设置）'],
        ['目录状态', d.dir_ok ? '可写 ✓' : '不可用：' + d.dir_reason],
        ['自动生成', d.enabled ? '开启 · 每 ' + d.interval + ' 分钟' : '关闭'],
        ['统计窗口', RANGE_LABEL[d.range] || d.range],
        ['最新文件', d.latest_name || '—'],
        ['上次生成', d.last_at ? tm(d.last_at) : '尚未生成'],
        ['文件大小', d.last_size ? num(d.last_size) + ' 字节' : '—'],
        ['累计生成', num(d.writes) + ' 次']
      ];
      if (d.last_error) rows.push(['最近错误', d.last_error]);
      box.innerHTML = rows.map(function (x) {
        return kv(x[0], x[1], x[0] === '目录状态' && !d.dir_ok);
      }).join('');
      var pt = $('sumPathText'); if (pt) pt.textContent = d.dir || '（未设置）';
    }).catch(function (e) { box.innerHTML = kv('状态', '读取失败：' + e.message, true); });
  }
  function bindSummary() {
    var box = $('summaryServiceBox'); if (!box) return;
    $('btnPickFolder').onclick = fnosPickFolder;
    $('btnSumValidate').onclick = function () {
      var v = currentSummaryDir();
      if (!v) { toast('请先选择或填写保存位置'); return; }
      saveSummaryDir(v);
    };
    $('btnSumGenerate').onclick = function () {
      var b = this; b.disabled = true; b.textContent = '生成中…';
      api('api/summary/generate', 'POST', { dir: currentSummaryDir() }).then(function (r) {
        b.disabled = false; b.textContent = '立即生成';
        if (!r.ok) throw new Error(r.msg || '生成失败');
        toast('已生成 ' + num(r.data.bytes) + ' 字节 → ' + r.data.latest);
        renderSummaryStatus();
      }).catch(function (e) {
        b.disabled = false; b.textContent = '立即生成';
        toast('生成失败：' + e.message); renderSummaryStatus();
      });
    };
    $('btnSumPreview').onclick = function () {
      api('api/summary/preview').then(function (r) {
        var b = $('sumPreviewBox'); b.style.display = 'block'; b.textContent = r.data.text;
        toast('已载入全文 · ' + num(r.data.bytes) + ' 字节 / ' + num(r.data.lines) + ' 行');
      }).catch(function (e) { toast('预览失败：' + e.message); });
    };
    $('btnSumCopy').onclick = function () {
      api('api/summary/preview').then(function (r) {
        var t = r.data.text;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          return navigator.clipboard.writeText(t).then(function () { toast('全文已复制，可直接粘贴给 AI'); });
        }
        var ta = document.createElement('textarea');
        ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        try { document.execCommand('copy'); toast('全文已复制，可直接粘贴给 AI'); }
        catch (e2) { toast('复制失败，请用「预览全文」手动选中'); }
        ta.remove();
      }).catch(function (e) { toast('复制失败：' + e.message); });
    };
    $('btnSumDownload').onclick = function () {
      fetch(url('api/summary/download')).then(function (r) { return r.blob(); }).then(function (b) {
        var a = document.createElement('a'); a.href = URL.createObjectURL(b);
        a.download = 'ipsense-summary-latest.md';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 3000);
      }).catch(function (e) { toast('下载失败：' + e.message); });
    };
    renderSummaryStatus();
  }

  // ---- 1.1.8 设置界面：四家预设 + 自定义接口 ----
  function captureMapKeys() {
    var d = {};
    Array.prototype.forEach.call(document.querySelectorAll('[data-mk]'), function (el) {
      d[el.getAttribute('data-mk')] = el.value;
    });
    S.mapKeysDraft = d;
  }
  function mapServiceCardsHtml() {
    return mapProviders().map(function (p) {
      return '<button type="button" class="prov-card' +
        (p.id === S.selProvider ? ' on' : '') + '" data-act="pick" data-pid="' + esc(p.id) + '">' +
        '<b>' + esc(p.name) + '</b><span>' + esc(p.coord || '') + ' · ' +
        (mapIsConfigured(p.id) ? '已配置' : '未配置') +
        (p.builtin ? '' : ' · 自定义') + '</span></button>';
    }).join('');
  }
  function mapServiceDetailHtml() {
    return mapProviders().map(function (p) {
      var k = providerKey(p.id);
      var ph = p.key_placeholder || '请填写你自己申请的 API 密钥';
      return '<div class="prov-detail-item" data-detail="' + esc(p.id) + '"' +
        (p.id === S.selProvider ? '' : ' style="display:none"') + '>' +
        '<div class="kv"><b>SDK 地址</b><span>' + esc(p.sdk) + '</span></div>' +
        '<div class="kv"><b>密钥申请</b><span>' + (p.apply_url
          ? '<a href="' + esc(p.apply_url) + '" target="_blank" rel="noopener" style="color:var(--blue-l)">' +
            esc(p.apply_text || '开放平台') + ' ↗</a>'
          : '自定义接口') + '</span></div>' +
        '<div class="kv"><b>坐标系</b><span>' + esc(p.coord || '—') + '</span></div>' +
        '<div class="kv"><b>兼容引擎</b><span>' +
          esc(engLabel(p.engine)) + '</span></div>' +
        '<div class="field"><label>' + esc(p.key_label || 'key') +
          '（仅存本机）</label><input type="text" data-mk="' + esc(p.id) +
          '" value="' + esc(k) + '" placeholder="' + esc(ph) + '"></div>' +
        '<p class="hint" style="margin:-4px 0 6px">' + esc(p.note || '') +
          ' 请为密钥配置 Referer / 域名白名单，不要提交到公开仓库。</p></div>';
    }).join('');
  }
  function mapServiceCustomHtml() {
    var l = mapCustomList();
    if (!l.length) return '<p class="hint" style="margin:6px 0 0">尚未添加自定义接口。可指向四家官方 SDK 地址，或你自建的合规代理。</p>';
    return l.map(function (c) {
      return '<div class="prov-custom-row"><div><b>' + esc(c.name) + '</b><span>' +
        esc(engLabel(c.engine)) + ' · ' +
        esc(urlHost(c.sdk)) + '</span></div><div>' +
        '<button type="button" class="btn sm" data-act="edit" data-cid="' + esc(c.id) + '">编辑</button> ' +
        '<button type="button" class="btn sm ghost" data-act="del" data-cid="' + esc(c.id) + '">删除</button>' +
        '</div></div>';
    }).join('');
  }
  function mapServiceFormHtml(c) {
    c = c || {};
    var opts = Object.keys(window.IPSENSE_MAP.ENGINES).map(function (k) {
      return '<option value="' + k + '"' + ((c.engine || 'tmap') === k ? ' selected' : '') +
        '>' + esc(engLabel(k)) + '</option>';
    }).join('');
    function f(k, label, ph, type) {
      return '<div class="field"><label>' + label + '</label><input type="' + (type || 'text') +
        '" data-cf="' + k + '" value="' + esc(c[k] || '') + '" placeholder="' + esc(ph || '') + '"></div>';
    }
    return '<div class="prov-form" id="mapCustomForm">' +
      f('name', '接口名称', '例如：自建腾讯地图代理') +
      f('id', '接口 id（小写字母 / 数字）', '例如：myproxy') +
      '<div class="field"><label>兼容引擎</label><select data-cf="engine">' + opts + '</select></div>' +
      f('sdk', 'SDK 地址（含 {key}）', 'https://map.qq.com/api/gljs?v=1.exp&key={key}') +
      f('key', 'API 密钥', '选填，也可保存后在上方填写') +
      f('apply_url', '密钥申请地址（选填）', '') +
      f('note', '备注（选填）', '') +
      '<p class="hint">SDK 地址必须含 {key} 占位符；百度引擎请保留 {callback}。' +
      '仅允许四家合规官方域名或你自建的合规代理，禁止 Google Maps / OpenStreetMap / ' +
      'Mapbox / Leaflet 等未获资质来源。</p>' +
      '<div style="display:flex;gap:8px"><button type="button" class="btn primary sm" data-act="save">保存接口</button>' +
      '<button type="button" class="btn ghost sm" data-act="cancel">取消</button></div></div>';
  }
  function mapServiceHtml() {
    return '<div class="form-group" id="mapServiceBox"><h3>地图服务（1.1.8）</h3>' +
      '<p class="hint">内置腾讯 / 高德 / 百度 / 天地图四家合规底图，点选即切换，各自密钥分开保存、切换不丢。' +
      '应用不内置任何有效密钥，请到对应开放平台自行申请并配置 Referer / 域名白名单。' +
      '禁止接入 Google Maps / Apple Maps / Bing 海外版 / OpenStreetMap / Mapbox 等未获资质来源；' +
      '国界与行政区划一律以官方底图为准。</p>' +
      '<div id="mapProvCards" class="prov-grid">' + mapServiceCardsHtml() + '</div>' +
      '<div id="mapProvDetail" class="prov-detail">' + mapServiceDetailHtml() + '</div>' +
      '<input type="hidden" data-k="map_provider" id="cfgMapProvider" value="' + esc(S.selProvider) + '">' +
      '<div class="prov-custom"><div class="prov-custom-head"><b>自定义接口</b>' +
      '<button type="button" class="btn sm" data-act="add">+ 添加接口</button></div>' +
      '<div id="mapCustomList">' + mapServiceCustomHtml() + '</div>' +
      '<div id="mapCustomFormWrap"></div></div></div>';
  }
  function renderMapServiceParts() {
    captureMapKeys();
    var c = $('mapProvCards'), d = $('mapProvDetail'), l = $('mapCustomList');
    if (c) c.innerHTML = mapServiceCardsHtml();
    if (d) d.innerHTML = mapServiceDetailHtml();
    if (l) l.innerHTML = mapServiceCustomHtml();
    var h = $('cfgMapProvider'); if (h) h.value = S.selProvider;
  }
  function bindMapService() {
    var box = $('mapServiceBox');
    if (!box) return;
    box.onclick = function (e) {
      var t = e.target, btn = null;
      while (t && t !== box && t !== document) {
        if (t.getAttribute && t.getAttribute('data-act')) { btn = t; break; }
        t = t.parentNode;
      }
      if (!btn) return;
      var act = btn.getAttribute('data-act');
      var pid = btn.getAttribute('data-pid'), cid = btn.getAttribute('data-cid');
      if (act === 'pick') {
        S.selProvider = pid; renderMapServiceParts(); return;
      }
      if (act === 'add' || act === 'edit') {
        captureMapKeys();
        var item = null;
        if (act === 'edit') {
          var l = mapCustomList();
          for (var i = 0; i < l.length; i++) if (l[i].id === cid) item = l[i];
        }
        var w = $('mapCustomFormWrap');
        if (w) { w.innerHTML = mapServiceFormHtml(item); w.setAttribute('data-edit', item ? item.id : ''); }
        return;
      }
      if (act === 'cancel') {
        var w2 = $('mapCustomFormWrap'); if (w2) w2.innerHTML = ''; return;
      }
      if (act === 'del') {
        captureMapKeys();
        S.mapCustom = mapCustomList().filter(function (x) { return x.id !== cid; });
        if (S.selProvider === cid) S.selProvider = 'tencent';
        var w3 = $('mapCustomFormWrap'); if (w3) w3.innerHTML = '';
        renderMapServiceParts(); toast('已删除自定义接口（保存后生效）'); return;
      }
      if (act === 'save') {
        var w4 = $('mapCustomFormWrap'); if (!w4) return;
        function g(k) { var el = w4.querySelector('[data-cf="' + k + '"]'); return el ? String(el.value).trim() : ''; }
        var o = { id: g('id').toLowerCase(), name: g('name'), engine: g('engine'),
                  sdk: g('sdk'), key: g('key'), apply_url: g('apply_url'), note: g('note') };
        if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(o.id)) { toast('接口 id 非法（小写字母 / 数字，≤24 字）'); return; }
        if (BUILTIN_PROVIDERS.some(function (x) { return x.id === o.id; })) { toast('接口 id 与内置服务商冲突'); return; }
        if (!o.name) { toast('请填写接口名称'); return; }
        if (!/^https?:\/\//i.test(o.sdk)) { toast('SDK 地址必须以 http(s):// 开头'); return; }
        if (o.sdk.indexOf('{key}') < 0) { toast('SDK 地址必须包含 {key} 占位符'); return; }
        if (!window.IPSENSE_MAP.ENGINES[o.engine]) { toast('请选择兼容引擎'); return; }
        if (/google|gstatic|openstreetmap|mapbox|bing\.com|apple|leaflet|carto/i.test(o.sdk)) {
          toast('合规限制：禁止接入未获资质的地图来源'); return;
        }
        var editId = w4.getAttribute('data-edit') || '';
        var list = mapCustomList().slice();
        var dup = list.some(function (x) { return x.id === o.id && x.id !== editId; });
        if (dup) { toast('接口 id 已存在'); return; }
        if (editId) {
          for (var j = 0; j < list.length; j++) if (list[j].id === editId) { o.id = editId; list[j] = o; break; }
        } else list.push(o);
        S.mapCustom = list;
        S.selProvider = o.id;
        w4.innerHTML = '';
        renderMapServiceParts();
        toast('自定义接口已加入列表（保存后生效）'); return;
      }
    };
  }

  // 2.0.0 B2：设置卡片内部分组 tab。所有 pane 一次性写进 DOM，
  // 绑定逻辑（btnSaveCfg / bindMapService / renderMapDiag 等）不受切换影响。
  function initSettingsTabs() {
    var box = $('settingsTabs'); if (!box) return;
    box.onclick = function (e) {
      var b = e.target, t = null;
      while (b && b !== box) {
        if (b.getAttribute && b.getAttribute('data-pane')) { t = b; break; }
        b = b.parentNode;
      }
      if (!t) return;
      var v = t.getAttribute('data-pane');
      S.settingsTab = v;
      Array.prototype.forEach.call($('settingsBody').querySelectorAll('.settings-pane'), function (p) {
        p.classList.toggle('on', p.getAttribute('data-pane') === v);
      });
      Array.prototype.forEach.call(box.querySelectorAll('.settings-tab'), function (x) {
        x.classList.toggle('on', x === t);
      });
    };
    if (S.settingsTab && S.settingsTab !== 'data') {
      var last = box.querySelector('.settings-tab[data-pane="' + S.settingsTab + '"]');
      if (last) last.click();
    }
  }

  // ---------------- 2.0.0 B3 · 预警通知（严格纯外发） ----------------
  // 配置走独立的 /api/notify/*；输入用 data-ng / data-nr / data-nf，
  // 不带 data-k，避免被 collectConfig() 收进主配置。
  function notifyChMeta(id) {
    var list = (S.notify && S.notify.channels) || [];
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return { id: id, label: id, group: '', fields: [], note: '' };
  }
  function notifyFieldHtml(cid, f, val) {
    var v = (val === undefined || val === null) ? (f.default || '') : val;
    var attr = 'data-nf="' + esc(f.key) + '" data-cid="' + esc(cid) + '"';
    var lab = '<label class="notify-lab">' + esc(f.label) +
      (f.secret ? '<span class="notify-secret">已保存；留着不动即可，填新值覆盖，清空则删除</span>' : '') +
      '</label>';
    var input;
    if (f.type === 'select') {
      input = '<select ' + attr + '>' + (f.options || []).map(function (o) {
        return '<option value="' + esc(o) + '"' +
          (String(v) === String(o) ? ' selected' : '') + '>' + esc(o) + '</option>';
      }).join('') + '</select>';
    } else if (f.type === 'textarea') {
      input = '<textarea ' + attr + ' rows="2">' + esc(String(v)) + '</textarea>';
    } else {
      var t = f.type === 'number' ? 'number' : (f.secret ? 'password' : 'text');
      input = '<input type="' + t + '" ' + attr + ' value="' + esc(String(v)) + '"' +
        (f.placeholder ? ' placeholder="' + esc(f.placeholder) + '"' : '') + '>';
    }
    return '<div class="notify-f">' + lab + input +
      (f.hint ? '<p class="hint">' + esc(f.hint) + '</p>' : '') + '</div>';
  }
  function notifyChannelHtml(ch) {
    var m = notifyChMeta(ch.channel);
    var cid = esc(ch.id);
    return '<div class="notify-ch" data-cid="' + cid + '">' +
      '<div class="notify-ch-head"><b>' + esc(m.label) + '</b>' +
      '<span class="notify-badge">' + (ch.enabled ? '已启用' : '已停用') + '</span>' +
      '<span style="flex:1"></span>' +
      '<button type="button" class="btn ghost" data-act="test" data-cid="' + cid + '">测试发送</button>' +
      '<button type="button" class="btn ghost" data-act="del" data-cid="' + cid + '">删除</button></div>' +
      '<input type="hidden" data-nf="channel" data-cid="' + cid + '" value="' + esc(ch.channel) + '">' +
      '<div class="notify-f"><label class="notify-lab">启用该渠道</label>' +
      '<label class="notify-sw"><input type="checkbox" data-nf="enabled" data-cid="' + cid + '"' +
      (ch.enabled ? ' checked' : '') + '> 发送时包含此渠道</label></div>' +
      notifyFieldHtml(ch.id, { key: 'title_prefix', label: '标题前缀', type: 'text',
                               default: '[ipsense]' }, ch.title_prefix) +
      (m.fields || []).map(function (f) {
        return notifyFieldHtml(ch.id, f, ch[f.key]);
      }).join('') +
      (m.note ? '<p class="hint" style="margin:8px 0 0">' + esc(m.note) + '</p>' : '') +
      '</div>';
  }
  function notifyRuleHtml(rule, rc) {
    rc = rc || {};
    return '<div class="form-group"><h3>' + esc(rule.label) + '</h3>' +
      '<p class="hint">' + esc(rule.desc) + '</p>' +
      '<label class="notify-sw"><input type="checkbox" data-nr="' + esc(rule.id) + '.enabled"' +
      (rc.enabled ? ' checked' : '') + '> 启用这条规则</label>' +
      '<div class="notify-grid">' + (rule.fields || []).map(function (f) {
        return '<div class="notify-f"><label class="notify-lab">' + esc(f.label) + '</label>' +
          '<input type="number" data-nr="' + esc(rule.id) + '.' + esc(f.key) + '" value="' +
          esc(rc[f.key] == null ? f.min : rc[f.key]) + '" min="' + f.min + '" max="' + f.max + '"></div>';
      }).join('') + '</div></div>';
  }
  function renderNotifyPane() {
    var host = $('notifyPane');
    if (!host || !S.notify) return;
    var r = S.notify, c = r.config || {}, st = r.stats || {};
    var channels = c.channels || [];
    var rulesHtml = (r.rules || []).map(function (rule) {
      return notifyRuleHtml(rule, (c.rules || {})[rule.id]);
    }).join('');
    var chansHtml = channels.map(notifyChannelHtml).join('') ||
      '<p class="hint">还没有配置渠道。从下方选一个渠道添加；不配渠道、不打开总开关，' +
      '就不会有任何外发。</p>';
    var addOpts = (r.channels || []).map(function (m) {
      return '<option value="' + esc(m.id) + '">' + esc(m.label) + ' · ' + esc(m.group) + '</option>';
    }).join('');
    var hist = (r.history || []).slice(0, 8).map(function (x) {
      return '<tr><td>' + esc(tm(x.at)) + '</td><td>' + esc(x.rule) + '</td>' +
        '<td>' + esc(x.ip || '—') + '</td><td>' + esc(x.title || '') + '</td>' +
        '<td class="' + (x.ok ? 'diag-ok' : 'diag-bad') + '">' +
        esc(x.ok) + '/' + esc(x.total) + '</td></tr>';
    }).join('');
    host.innerHTML =
      '<div class="redline-note">纯外发 · 只观测 · 不封禁 · 不改防火墙 · 不自动处置。' +
      '预警只把观测到的异常发到你配置的渠道，不写提交单、不调用处置通道。</div>' +
      '<div class="form-group"><h3>总开关与调度</h3>' +
      '<label class="notify-sw"><input type="checkbox" data-ng="enabled"' +
      (c.enabled ? ' checked' : '') + '> 启用预警通知（默认关闭）</label>' +
      '<div class="notify-grid">' +
      '<div class="notify-f"><label class="notify-lab">检测间隔（秒）</label>' +
      '<input type="number" data-ng="interval" value="' + esc(c.interval || 30) + '" min="10" max="3600"></div>' +
      '<div class="notify-f"><label class="notify-lab">同 IP 冷却（秒）</label>' +
      '<input type="number" data-ng="cooldown" value="' + esc(c.cooldown || 300) + '" min="30" max="86400"></div>' +
      '<div class="notify-f"><label class="notify-lab">全局配额（条/分钟）</label>' +
      '<input type="number" data-ng="global_rate" value="' + esc(c.global_rate || 10) + '" min="1" max="120"></div>' +
      '</div><p class="hint">冷却与全局配额用来避免 IP 抖动时刷屏、触发渠道限流' +
      '（PushPlus 实名 1 分钟 5 次、MeoW 3 秒 1 条最严）。</p></div>' +
      '<h3 style="margin:16px 0 8px">异常规则</h3>' + rulesHtml +
      '<h3 style="margin:16px 0 8px">通知渠道（' + channels.length + '）</h3>' + chansHtml +
      '<div class="form-group" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">' +
      '<select id="notifyAddSel">' + addOpts + '</select>' +
      '<button type="button" class="btn" data-act="add">添加渠道</button></div>' +
      '<div class="notify-save-tip">配置改动与所有分组一样，统一点右上角 ' +
      '<strong>「保存配置」</strong> 生效；「立即检测一次」用的是后端已保存的配置。</div>' +
      '<div style="display:flex;gap:10px;flex-wrap:wrap;margin:12px 0">' +
      '<button type="button" class="btn" data-act="dispatch">立即检测一次</button>' +
      '<button type="button" class="btn ghost" data-act="refresh">刷新状态</button></div>' +
      '<div class="diag-box" style="margin:10px 0">检测 ' + num(st.ticks || 0) +
      ' 轮 · 告警 ' + num(st.alerts || 0) + ' 条 · 成功 ' + num(st.sent || 0) +
      ' · 失败 ' + num(st.failed || 0) + ' · 抑制 ' + num(st.suppressed || 0) +
      ' · 启用渠道 ' + num(st.channels_enabled || 0) +
      (st.last_error ? '<br>上次错误：' + esc(st.last_error) : '') + '</div>' +
      '<h3 style="margin:16px 0 8px">最近预警</h3>' +
      '<table class="notify-hist"><thead><tr><th>时间</th><th>规则</th><th>IP</th>' +
      '<th>标题</th><th>成功/总数</th></tr></thead><tbody>' +
      (hist || '<tr><td colspan="5">暂无预警记录</td></tr>') + '</tbody></table>';
  }
  function collectNotify() {
    var host = $('notifyPane');
    var cfg = { rules: { scan: {}, traffic: {} }, channels: [] };
    Array.prototype.forEach.call(host.querySelectorAll('[data-ng]'), function (el) {
      cfg[el.getAttribute('data-ng')] = el.type === 'checkbox' ? el.checked : Number(el.value);
    });
    Array.prototype.forEach.call(host.querySelectorAll('[data-nr]'), function (el) {
      var p = el.getAttribute('data-nr').split('.');
      cfg.rules[p[0]][p[1]] = el.type === 'checkbox' ? el.checked : Number(el.value);
    });
    var byId = {};
    Array.prototype.forEach.call(host.querySelectorAll('[data-nf]'), function (el) {
      var cid = el.getAttribute('data-cid');
      if (!byId[cid]) byId[cid] = { id: cid };
      byId[cid][el.getAttribute('data-nf')] =
        el.type === 'checkbox' ? el.checked : el.value;
    });
    Object.keys(byId).forEach(function (k) { cfg.channels.push(byId[k]); });
    return cfg;
  }
  function notifyAddChannel() {
    var sel = $('notifyAddSel');
    if (!sel || !S.notify) return;
    var m = notifyChMeta(sel.value);
    var ch = { id: 'ch-' + Date.now().toString(36), channel: sel.value,
               enabled: true, title_prefix: '[ipsense]' };
    (m.fields || []).forEach(function (f) { ch[f.key] = f.default || ''; });
    var box = document.createElement('div');
    box.innerHTML = notifyChannelHtml(ch);
    var host = $('notifyPane');
    host.insertBefore(box.firstChild, sel.parentNode);
  }
  function bindNotify() {
    var host = $('notifyPane');
    if (!host) return;
    host.innerHTML = '<p class="hint">正在读取预警配置…</p>';
    api('api/notify/state').then(function (r) {
      if (!r.ok) throw new Error(r.msg || '读取失败');
      S.notify = r;
      renderNotifyPane();
    }).catch(function (e) {
      host.innerHTML = '<div class="diag-box">读取失败：' + esc(e.message) +
        '。预警通知为可选功能，不影响采集与统计。</div>';
    });
    if (host.__bound) return;
    host.__bound = true;
    host.onclick = function (e) {
      var t = e.target;
      var act = t && t.getAttribute ? t.getAttribute('data-act') : null;
      if (!act) return;
      if (act === 'add') { notifyAddChannel(); return; }
      if (act === 'del') {
        var card = t.closest ? t.closest('.notify-ch') : null;
        if (card && card.parentNode) card.parentNode.removeChild(card);
        return;
      }
      if (act === 'refresh') { bindNotify(); return; }
      // 2.0.0 返工：面板内已不再放独立「保存」按钮（统一走右上角），
      // 保留分支仅用于兼容旧缓存页面残留的按钮，不影响新交互与红线。
      if (act === 'save') {
        api('api/notify/config', 'POST', collectNotify()).then(function (r) {
          if (!r.ok) throw new Error(r.msg || '保存失败');
          toast('预警配置已保存 · ' + (r.changed || []).length + ' 项变更');
          bindNotify();
        }).catch(function (er) { toast('保存失败：' + er.message); });
        return;
      }
      if (act === 'dispatch') {
        api('api/notify/dispatch', 'POST', {}).then(function (r) {
          toast('已触发一次检测：' + ((r.data && r.data.alerts) || 0) + ' 条告警');
          setTimeout(bindNotify, 800);
        }).catch(function (er) { toast('检测失败：' + er.message); });
        return;
      }
      if (act === 'test') {
        var cid = t.getAttribute('data-cid');
        var one = collectNotify().channels.filter(function (x) {
          return x.id === cid;
        })[0];
        if (!one) { toast('找不到该渠道'); return; }
        t.disabled = true; t.textContent = '发送中…';
        api('api/notify/test', 'POST', { channel: one }).then(function (r) {
          t.disabled = false; t.textContent = '测试发送';
          toast(r.ok ? ('测试发送成功：' + (r.msg || '')) :
                       ('测试失败：' + (r.msg || '')));
          setTimeout(bindNotify, 600);
        }).catch(function (er) {
          t.disabled = false; t.textContent = '测试发送';
          toast('测试失败：' + er.message);
        });
      }
    };
  }

  // 2.0.0 返工：设置抽屉「未保存修改」提示。只做视觉标记，
  // 不弹阻塞式 confirm，避免打断低配 WebView 与自动化验收。
  function updateSaveBadge() {
    var badge = $('saveBadge'), btn = $('btnSaveCfg');
    if (badge) badge.hidden = !S.settingsDirty;
    if (btn) btn.classList.toggle('dirty', !!S.settingsDirty);
  }
  // 2.0.0 返工：一次点击统一保存时，顺带收集预警通知的独立配置。
  // 预警输入用 data-ng / data-nr / data-nf，与 collectConfig() 的
  // data-k 完全不重叠，不会串值；面板未加载时返回 null 跳过。
  function collectNotifySafe() {
    var host = $('notifyPane');
    if (!host || !S.notify || !host.querySelector('[data-ng]')) return null;
    try { return collectNotify(); } catch (e) { return null; }
  }
  function renderSettings(sources) {
    S.mapKeysDraft = {};
    S.mapCustom = JSON.parse(JSON.stringify(S.cfg.map_custom || []));
    S.selProvider = S.mapProvider || 'tencent';
    var src = (sources && sources.tailers || []).map(function (t) {
      return '<div class="src-line"><span>' + esc(t.name) + '</span><span>' +
        (t.exists ? (t.error ? '读取异常' : '已读取 ' + num(t.count) + ' 条') : '文件不存在') + '</span></div>';
    }).join('');
    var html = '' +
      '<div class="settings-tabs" id="settingsTabs">' +
      '<button type="button" class="settings-tab on" data-pane="data">数据来源</button>' +
      '<button type="button" class="settings-tab" data-pane="geo">归属核验</button>' +
      '<button type="button" class="settings-tab" data-pane="map">地图与位置</button>' +
      '<button type="button" class="settings-tab" data-pane="collect">采集策略</button>' +
      '<button type="button" class="settings-tab" data-pane="diag">诊断与反馈</button>' +
      '<button type="button" class="settings-tab" data-pane="notify">预警通知</button>' +
      '</div>' +
      '<div class="settings-pane on" data-pane="data">' +
      '<div class="form-group"><h3>数据来源</h3><p class="hint">采集器在点右上角「保存配置」后自动重载，无需重启应用。' +
      '路由器请把 syslog 指向本机 UDP 端口；也可把日志文件放进导入目录。</p>' +
      sw('source_local_auth', '本机日志 · SSH 认证', '/var/log/auth.log，需 root 读取') +
      sw('source_local_web', '本机日志 · Web 访问', 'fnOS nginx access.log') +
      sw('source_router_syslog', '路由器日志 · Syslog 接收', 'UDP 监听，默认 5514') +
      fld('syslog_port', 'Syslog UDP 端口', 'number') +
      fld('inbox_dir', '路由器日志导入目录', 'text', '放入 .log / .txt 文件即自动解析，避免重复导入请换文件名。') +
      sw('source_knock', '端口敲门 · 内核日志', '需先在路由器转发敲门端口并启用内核日志标记') +
      sw('source_knock_app', '敲门网关 · 请求日志', '只读 fn-knock-lite 按天分片的 JSON 日志，默认关闭') +
      fld('knock_app_dir', '敲门网关日志目录', 'text',
          '填敲门网关运行目录下的 logs 目录。日志开关请在敲门应用里开启，本应用不会替你改对方配置。') +
      fld('knock_app_port', '敲门网关入口端口', 'number') +
      '<div class="form-group" style="margin:14px 0 0;padding:12px;border:1px solid var(--line);border-radius:10px">' +
      '<h3 style="margin:0 0 8px">Lucky 日志（解析器框架 · 预留）</h3>' +
      '<p class="hint">真机只读取证确认当前 lucky 无落盘文本日志，本批次只落地解析器框架与两个新来源，' +
      '不接实时 tail、不改 lucky 任何配置。等后台「日志中心」提供原始文本样例后再校准正则并接入。</p>' +
      sw('source_lucky_web', 'Lucky 反代 Web 日志', '预留开关，默认关闭；当前不接 tail') +
      sw('source_lucky_sys', 'Lucky 系统运行日志', '预留开关，默认关闭；当前不接 tail') +
      fld('lucky_web_log', 'Lucky 反代日志路径', 'text', '仅当 lucky 开启日志落盘并填写绝对路径后才有意义，留空不启用。') +
      fld('lucky_sys_log', 'Lucky 系统日志路径', 'text', '同上；应用不会替你创建或修改 lucky 日志文件。') +
      '</div>' +
      sw('source_fnos_audit', 'fnOS 结构化登录审计', '解析 auth.log 里的 TRIMEVENT JSON，可区分登录成功与认证失败') +
      sw('source_auth_rotated', '回填 SSH 轮转日志', '读取 auth.log.1 / .gz 里的历史失败登录，找回被漏采的攻击记录') +
      fld('auth_rotated_max', '轮转日志读取份数', 'number') +
      sw('lan_separate', '内网设备单独归类', '局域网访问不计入公网排名与地图，但仍保留在记录表') +
      fld('auth_log', 'SSH 日志路径') + fld('web_log', 'Web 日志路径') + fld('kern_log', '内核日志路径') +
      fld('web_scheme_override', 'Web 协议覆盖（留空 / http / https）', 'text',
          'Nginx combined 日志的 $request 不含 scheme，这正是「Web 未识别」的成因。' +
          '留空时只信同站来路推断；若整站走 HTTPS 可填 https 手动指定，不会伪造无法确认的协议。') +
      sw('web_scheme_by_port', '按已知端口补协议',
         '目标端口命中 443 / 8443 等标 HTTPS、80 / 5666 等标 HTTP，标低置信度') +
      fld('web_port_map', 'Web 日志端口映射（每行 路径=端口）', 'text',
          'combined 日志不含目标端口。填 /usr/trim/nginx/logs/access.log=5666 即可补录；' +
          'Docker 反代日志把容器日志路径写进同一份映射即可；留空不猜。') +
      sw('web_port_infer_referer', '同站来路推断端口',
         'Referer 明确写有同站端口时低置信度补录，端口列会标注来源') +
      '<p class="hint">端口读取优先级：日志行尾 $server_port → 日志内结构化端口字段 → ' +
      '请求行绝对 URL → 此处端口映射 → 同站来路推断（低置信度）。' +
      '全部读不到才显示「未记录」，绝不把应用自身端口硬塞进去。</p>' +
      '<p class="hint">结构化审计 ' + (sources && sources.fnos_audit ? '已启用' : '已关闭') +
      ' · 轮转日志 ' + (sources && sources.auth_rotated ? '已启用' : '已关闭') +
      ' · 局域网设备 ' + num(sources && sources.lan ? sources.lan.count : 0) + ' 条</p>' +
      '</div>' +
      summaryServiceHtml() +
      '</div>' +
      '<div class="settings-pane" data-pane="geo">' +
      '<div class="form-group"><h3>归属信息源 · 离线主裁决 + 参考源</h3>' +
      '<p class="hint">归属以内置 ip2region 离线库为主裁决，实测比两家在线源更稳；' +
      '`ip.sb` 仅作参考补坐标与空缺字段，不改写国家 / 省 / 市。' +
      '参考源分歧只降级置信度，在线不可用时完全回退离线库，不影响采集。</p>' +
      sw('geo_verify_enabled', '启用在线参考校验', '后台低频查询 ip.sb 补坐标与运营商，归属仍以离线库为准') +
      sw('geo_verify_auto', '新 IP 首次出现即自动核验',
         '1.1.15：新公网 IP 一入库就进后台队列，不用再手动点「批量校验高频 IP」') +
      sw('geo_district_enabled', '补充探测区级信息',
         '用独立源补区县（如蜀山区），不参与归属裁决，避免把国内库偏差带进来') +
      fld('geo_verify_days', '核验结果有效期（天）', 'number') +
      fld('geo_verify_batch', '后台批量校验 IP 数', 'number') +
      '<div id="geoSrcBox" class="diag-box"></div>' +
      '<div style="display:flex;gap:10px;margin-top:10px;flex-wrap:wrap">' +
      '<button class="btn" id="btnGeoRefresh">批量校验高频 IP</button>' +
      '<button class="btn ghost" id="btnGeoNormalize">订正历史归属</button></div>' +
      '<p class="hint" style="margin:8px 0 0">在「IP 来源画像」里点「立即在线核验」可单独复核某个 IP，' +
      '查看每个数据源的原始判定与置信度。「订正历史归属」会清洗旧版本留下的英文国名、IPv6 省份与错位坐标。' +
      '出口 IP 归属不等于设备物理位置。</p>' +
      '</div>' +
      '</div>' +
      '<div class="settings-pane" data-pane="map">' +
      '<div class="form-group"><h3>地图与位置</h3>' +
      '<p class="hint">渲染全球范围需使用合规底图服务。请到 ' +
      '<a href="https://lbs.qq.com/dev/console/application/mine" target="_blank" rel="noopener" style="color:var(--blue-l)">腾讯位置服务控制台</a> ' +
      '创建应用并申请 WebGL JavaScript GL 的 key，填到下方后刷新页面。' +
      '未配置时使用「卫星质感坐标散点示意」（纯抽象背景、不绘制任何边界、不拉取外部影像），数据功能不受影响。' +
      '请为 key 配置 Referer 白名单，不要提交到公开仓库。</p>' +
      mapServiceHtml() +
      '<div class="form-group" style="margin:14px 0 0;padding:12px;border:1px solid var(--line);border-radius:10px">' +
      '<h3 style="margin:0 0 8px">底图样式</h3>' +
      '<div class="field"><label>底图类型</label><select data-k="map_base" id="cfgMapBase">' +
      '<option value="satellite"' + (S.cfg.map_base === 'vector' ? '' : ' selected') + '>卫星影像（默认 · 无国界标注）</option>' +
      '<option value="vector"' + (S.cfg.map_base === 'vector' ? ' selected' : '') + '>矢量底图（含官方行政区划）</option>' +
      '</select></div>' +
      '<p class="compliance-note">卫星影像仅通过腾讯地图 GL JS 官方 SDK 的 ' +
      '<code>setBaseMap</code> 接入，不内置任何有效 KEY、不拉取裸瓦片、不篡改底图、不自绘或改绘国界 / 海岸线 / 行政区划边界；' +
      '边界一律以官方合规底图为准，版权与审图号由官方底图承载并保留，不隐藏、不裁剪。' +
      '请自行申请浏览器端 Key 并配置 Referer / 域名白名单；禁止接入 Google / Bing / Esri / OSM 等境外影像源。' +
      '卫星底图使用官方 features:[\'base\'] 只加载影像主体，不叠加国界 / 省界 / 行政区划标注；' +
      '未配置 KEY 的降级路径改为抽象卫星质感背景，同样不绘制任何边界、不拉取任何外部影像瓦片；' +
      '当前仅腾讯 GL JS 支持卫星底图，其它引擎保持矢量底图。' +
      '公开发布 / 商用前请另行确认商业授权与主管部门要求。</p>' +
      '</div>' +
      '<div class="form-group" style="margin:14px 0 0;padding:12px;border:1px solid var(--line);border-radius:10px">' +
      '<h3 style="margin:0 0 8px">弧线与性能</h3>' +
      '<p class="hint">弧线弯曲幅度与距离成比例，近距离不再鼓出大回环；' +
      '境内按省、境外按国家合并来源，尾迹由浅到深指向本机，细线不遮挡底图地名。</p>' +
      fld('map_arc_limit', '每张地图最多显示弧线（5–60）', 'number') +
      fld('map_arc_bend', '弧线弯曲幅度（0.04–0.28，越大越弯）', 'number', '', '0.01') +
      sw('map_arc_animate', '弧线流动光点', '底图 / 散点两条路径通用；关闭可进一步降低低配设备的 CPU 占用') +
      fld('map_refresh', '实时事件刷新间隔（秒）', 'number') +
      fld('map_heavy_refresh', '地图 / 统计刷新间隔（秒）', 'number') +
      '<p class="hint" style="margin:6px 0 0">2.0.0 起底图 / 散点两条路径都有流动光点；' +
      '动效覆盖层只画应用自有数据（IP 点 / 连线 / 本机装饰环），不绘制任何边界。' +
      '页面切到后台自动暂停刷新，回到前台立即补一次。' +
      '诊断面板可看当前绘制条数、合并 / 省略数量与重绘耗时。</p>' +
      sw('map_fx', '连线能量流动', '总开关：关闭后不再逐帧绘制连线动效，低配设备可关') +
      '</div>' +
      '<div style="margin:14px 0 4px;padding:12px;border:1px solid var(--line);border-radius:10px">' +
      '<h3 style="margin:0 0 8px">本机位置</h3>' +
      '<div id="locateBox" class="diag-box"></div>' +
      '<div id="locateResult" class="diag-box" style="display:none;margin-top:10px"></div>' +
      '<div style="display:flex;gap:10px;margin-top:10px;flex-wrap:wrap">' +
      '<button class="btn" id="btnLocate">自动定位本机</button></div>' +
      '<p class="hint" style="margin:10px 0 0">按宽带出口 IP 定位，会识别 clash 代理的第二个出口；' +
      '定位结果写入配置，升级重装不丢。也可直接在下方手动填写经纬度。</p>' +
      '</div>' +
      fld('home_lat', '本机纬度', 'number') + fld('home_lng', '本机经度', 'number') +
      fld('home_label', '本机标注', 'text') +
      '<p class="hint">本机位置与上方所有分组的配置，统一点右上角「保存配置」生效，无需刷新页面。</p>' +
      '</div>' +
      '<div class="form-group"><h3>底图诊断</h3>' +
      '<p class="hint">填了 key 仍看不到地图时，先看下面的状态，再对照排查项逐条检查。</p>' +
      '<div id="mapDiagBox" class="diag-box"></div>' +
      '<div style="display:flex;gap:10px;margin-top:10px;flex-wrap:wrap">' +
      '<button class="btn" id="btnRetryMap">重试底图</button>' +
      '<button class="btn ghost" id="btnCopyDiag">复制诊断信息</button></div>' +
      '<p class="hint">常见原因：① key 未勾选「WebGL JavaScript GL」产品；② key 的 Referer 白名单未包含本站地址' +
      '（如 ' + esc(location.host || 'http://设备IP:5666') + '）；③ 浏览器或插件拦截了地图服务域名；' +
      '④ 当日调用配额用尽；⑤ 上方「底图资源请求」显示被拒，基本可确定是白名单或配额。' +
      '以上只影响底图，采集与统计功能不受影响。</p>' +
      '</div>' +
      '</div>' +
      '<div class="settings-pane" data-pane="collect">' +
      '<div class="form-group"><h3>采集策略</h3>' +
      fld('keep_days', '记录保留天数', 'number') +
      fld('ignore_ips', '忽略的 IP（逗号分隔）', 'text') +
      sw('filter_self_web', '过滤软件自身访问',
         '1.1.30：丢弃 /app/ipsense/ 页面与 API 轮询，避免污染访问统计') +
      '<p class="hint">当前数据源状态：' +
      (sources && sources.syslog_ok ? 'Syslog 端口 ' + sources.syslog_port + ' 监听中' : 'Syslog 未监听') +
      ' · 端口敲门 ' + (sources && sources.knock_installed ? '已安装' : '未安装（预留）') +
      ' · 敲门网关 ' + (sources && sources.knock_app_enabled ? '已接入' : '未接入') + '</p>' + src +
      '</div>' +
      '<div class="form-group"><h3>区级归属校验接口（可选）</h3>' +
      '<p class="hint">离线库与在线参考源都不返回区县。这里可以填一个自己可用的 ' +
      'JSON 接口，在线核验时自动取「区」写回该 IP 的历史记录。' +
      'tool.hiofd.com 查询页能查到区县，但接口带反爬签名、不是公开 API，' +
      '不内置自动调用；请用画像里的「在线校验」人工核对后回填。</p>' +
      sw('geo_district_api_enabled', '启用自定义区级接口', '默认关闭；仅对境内且区县为空的 IP 请求') +
      fld('geo_district_api', '接口 URL（用 {ip} 占位）', 'text', '例 https://your-api/ip?ip={ip}，仅允许 https') +
      fld('geo_district_field', '区县字段路径', 'text', '例 data.district 或 district，支持点号层级') +
      '</div>' +
      '<div style="display:flex;gap:10px;flex-wrap:wrap">' +
      '<button class="btn" id="btnReload">重载采集器</button>' +
      '<button class="btn ghost" id="btnExport2">导出 CSV</button>' +
      '<button class="btn ghost" id="btnBackfill">回填历史日志</button></div>' +
      '<p class="hint" style="margin:8px 0 0">以上三项为即时操作，不需要保存；' +
      '任何分组里的配置改动，统一点右上角「保存配置」生效。</p>' +
      // 1.1.15：问题反馈出口放在设置最底部，一份文件就能定位「打不开 / 没数据 / 底图异常」
      '</div>' +
      '<div class="settings-pane" data-pane="diag">' +
      '<div class="form-group"><h3>问题反馈 · 运行日志一键导出</h3>' +
      '<p class="hint">把主运行日志、兜底副本、生命周期日志、应用状态与数据源状态合成一份纯文本。' +
      '地图 KEY / 令牌 / 口令会被抹除，来访 IP 只保留前两段（例 220.205.*.*），' +
      '精确坐标与本机位置描述也已剔除；应用中心心跳会折叠，不再淹没故障记录。' +
      '导出后直接贴到 Issue 即可，不必再手动翻服务器。</p>' +
      '<div style="display:flex;gap:10px;margin-top:10px;flex-wrap:wrap">' +
      '<button class="btn" id="btnDiagExport">导出运行日志（已脱敏）</button>' +
      '<button class="btn ghost" id="btnDiagView">先在界面预览</button></div>' +
      // 1.1.17：真正「软件运行时报出来的错」单独一份，含地图 SDK 专项与堆栈
      '<h3 style="margin-top:18px">运行报错一键导出（1.1.17）</h3>' +
      '<p class="hint">页面 JS 异常、地图 SDK 没正常加载、资源加载失败、接口 4xx/5xx 与超时，' +
      '现在会自动记录并脱敏落盘，关掉页面也不会丢。这份文件只收录真正报出来的错，' +
      '含「地图 SDK 专项」与逐条堆栈，最适合交给 AI 定位底图 / 白屏 / 接口问题。</p>' +
      '<div style="display:flex;gap:10px;margin-top:10px;flex-wrap:wrap">' +
      '<button class="btn" id="btnRtExport">导出运行报错（已脱敏）</button>' +
      '<button class="btn ghost" id="btnRtView">查看最近报错</button></div>' +
      '<div id="diagPreview" class="diag-box" style="display:none;margin-top:10px"></div>' +
      '<p class="hint" style="margin:8px 0 0">命令行用户也可以用仓库里的 ' +
      '<code>tools/diag_bundle.sh</code> 收集同样的信息并自动打 tar.gz。</p>' +
      '</div>' +
      '</div>' +
      '<div class="settings-pane" data-pane="notify">' +
      '<div id="notifyPane"></div>' +
      '</div>';
    $('settingsBody').innerHTML = html;
    // 2.0.0 返工：保存按钮移到抽屉右上角后，任何 pane 的改动都打「未保存」标记
    S.settingsDirty = false;
    updateSaveBadge();
    $('settingsBody').oninput = function () { S.settingsDirty = true; updateSaveBadge(); };
    $('settingsBody').onchange = function () { S.settingsDirty = true; updateSaveBadge(); };
    initSettingsTabs();
    bindMapService();
    bindSummary();
    renderMapDiag();
    renderLocate();
    renderGeoSources();
    bindNotify();
    $('btnGeoRefresh').onclick = function () {
      api('api/geo/refresh', 'POST', {}).then(function (r) {
        toast(r.msg || '已加入后台校验队列');
        setTimeout(renderGeoSources, 1500);
      }).catch(function (e) { toast('批量校验失败：' + e.message); });
    };
    $('btnGeoNormalize').onclick = function () {
      var b = this;
      b.disabled = true; b.textContent = '订正中…';
      api('api/geo/normalize', 'POST', {}).then(function (r) {
        b.disabled = false; b.textContent = '订正历史归属';
        var d = r.data || {};
        toast('订正完成：省份 ' + num(d.province_cleared) +
              ' / 国名 ' + num(d.country_fixed) +
              ' / 坐标 ' + num(d.coord_fixed) +
              ' / 缓存 ' + num(d.cache_fixed));
        loadHeavy();
        setTimeout(renderGeoSources, 800);
      }).catch(function (e) {
        b.disabled = false; b.textContent = '订正历史归属';
        toast('订正失败：' + e.message);
      });
    };
    $('btnLocate').onclick = function () {
      var b = this;
      b.disabled = true; b.textContent = '定位中…（约 5–15 秒）';
      $('locateResult').style.display = 'block';
      $('locateResult').innerHTML = kv('状态', '正在探测出口 IP…');
      api('api/locate', 'POST', {}).then(function (r) {
        b.disabled = false; b.textContent = '自动定位本机';
        if (!r.ok) {
          $('locateResult').innerHTML = kv('失败', r.msg || '未知原因', true);
          toast('定位失败：' + (r.msg || '未知原因'));
          return;
        }
        renderLocateResult(r);
        return api('api/config').then(function (c) {
          S.cfg = c.data;
          S.home = { lat: c.data.home_lat, lng: c.data.home_lng, label: c.data.home_label };
          ['home_lat', 'home_lng', 'home_label'].forEach(function (k) {
            var el = document.querySelector('[data-k="' + k + '"]');
            if (el) el.value = c.data[k];
          });
          renderLocate();
          loadAll();
          toast('定位完成：' + r.ip);
        });
      }).catch(function (e) {
        b.disabled = false; b.textContent = '自动定位本机';
        $('locateResult').innerHTML = kv('失败', e.message, true);
        toast('定位失败：' + e.message);
      });
    };
    $('btnRetryMap').onclick = function () {
      rebuildMap();
      toast('正在重试底图…');
      setTimeout(renderMapDiag, 800);
    };
    $('btnCopyDiag').onclick = function () {
      var txt = 'IP 动态感知 · 底图诊断\n' + mapDiag().map(function (x) {
        return x[0] + '：' + x[1];
      }).join('\n');
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(txt).then(function () { toast('诊断信息已复制'); });
      } else { toast(txt.replace(/\n/g, ' | ')); }
    };
    $('btnSaveCfg').onclick = saveConfig;
    $('btnReload').onclick = function () {
      api('api/reload', 'POST', {}).then(function () { toast('采集器已重载'); });
    };
    $('btnExport2').onclick = exportCsv;
    $('btnBackfill').onclick = function () {
      api('api/backfill', 'POST', {}).then(function () {
        toast('历史日志回填已在后台启动，约 10–60 秒后刷新页面');
      }).catch(function (e) { toast('回填失败：' + e.message); });
    };
    $('btnDiagExport').onclick = exportDiag;
    $('btnRtExport').onclick = exportRuntimeErrors;
    $('btnRtView').onclick = function () {
      var box = $('diagPreview');
      box.style.display = 'block';
      box.textContent = '正在读取最近运行时报错…';
      api('api/runtime/errors?limit=100').then(function (r) {
        var rows = (r && r.data) || [];
        if (!rows.length) {
          box.textContent = '当前没有采集到运行时报错。\n' +
            '页面 JS 异常、地图 SDK 加载失败、资源加载失败、接口失败会自动记录；' +
            '若刚升级，请复现一次问题后再查看。';
        } else {
          box.textContent = rows.map(function (e, i) {
            var d = new Date(Number(e.ts || 0) * 1000);
            return (i + 1) + '. [' + d.toLocaleString() + '] ' +
              (e.level || '') + ' · ' + (e.kind || '') +
              (Number(e.count) > 1 ? ' ×' + e.count : '') + '\n   ' +
              (e.msg || '') +
              (e.src ? '\n   来源: ' + e.src : '') +
              (e.stack ? '\n   堆栈: ' + String(e.stack).slice(0, 300) : '');
          }).join('\n');
        }
        box.style.whiteSpace = 'pre-wrap';
        box.style.maxHeight = '320px';
        box.style.overflowY = 'auto';
        box.style.fontFamily = 'ui-monospace,Menlo,Consolas,monospace';
        box.style.fontSize = '11px';
      }).catch(function (e) { box.textContent = '读取失败：' + e.message; });
    };
    $('btnDiagView').onclick = function () {
      var box = $('diagPreview');
      box.style.display = 'block';
      box.textContent = '正在生成脱敏诊断包…';
      fetchDiag().then(function (txt) {
        box.textContent = txt;
        box.style.whiteSpace = 'pre-wrap';
        box.style.maxHeight = '320px';
        box.style.overflowY = 'auto';
        box.style.fontFamily = 'ui-monospace,Menlo,Consolas,monospace';
        box.style.fontSize = '11px';
      }).catch(function (e) { box.textContent = '生成失败：' + e.message; });
    };
  }
  function applyCfg() {
    S.arcLimit = Math.max(5, Math.min(60, Number(S.cfg.map_arc_limit) || 16));
    S.arcBend = Math.max(0.04, Math.min(0.28, Number(S.cfg.map_arc_bend) || 0.12));
    S.arcAnimate = S.cfg.map_arc_animate !== false;
    // 2.0：动效只剩「连线能量流动」一个总开关。
    // 雷达波纹已按用户要求删除，5 秒新点投放随旧 FX 覆盖层一起移除。
    S.fx.on = S.cfg.map_fx !== false;
    // 2.0.0 返工：默认卫星影像，仅显式选「矢量底图」才回退；
    // 卫星走官方 features:['base']，不叠加国界 / 省界标注。
    S.mapBase = S.cfg.map_base === 'vector' ? 'vector' : 'satellite';
    // 动效总开关真正启停逐帧定时器；从启动起常驻，不被「底图加载完成」停掉
    if (S.fx.on) startCanvasAnim(); else stopCanvasAnim();
  }
  function collectConfig() {
    var patch = {};
    Array.prototype.forEach.call($('settingsBody').querySelectorAll('[data-k]'), function (el) {
      var k = el.getAttribute('data-k');
      if (el.type === 'checkbox') patch[k] = el.checked;
      else if (el.type === 'number') patch[k] = Number(el.value);
      else if (k === 'ignore_ips') patch[k] = el.value.split(/[,，\s]+/).filter(Boolean);
      else patch[k] = el.value;
    });
    // 1.1.8：每家（含自定义接口）的 KEY 分别收集，服务商选择与自定义列表一并提交
    var mk = {};
    Array.prototype.forEach.call($('settingsBody').querySelectorAll('[data-mk]'), function (el) {
      mk[el.getAttribute('data-mk')] = el.value;
    });
    patch.map_keys = mk;
    patch.map_custom = mapCustomList();
    return patch;
  }
  function saveConfig() {
    // 2.0.0 返工：右上角「保存配置」一次点完，全局配置 + 预警通知一起提交。
    // 两条链路输入域互不重叠（data-k vs data-ng/data-nr/data-nf），
    // 不会出现「改了地图与位置还要切到采集策略去保存」的割裂。
    var notifyPatch = collectNotifySafe();
    api('api/config', 'POST', collectConfig()).then(function (r) {
      if (!r.ok) throw new Error(r.msg || '保存失败');
      var changed = r.changed || [];
      return api('api/config').then(function (c) {
        var next = notifyPatch
          ? api('api/notify/config', 'POST', notifyPatch).then(function (nr) {
              if (!nr.ok) throw new Error('预警配置：' + (nr.msg || '保存失败'));
              return nr;
            })
          : Promise.resolve(null);
        return next.then(function (nr) {
          toast('配置已保存 · ' + changed.length + ' 项变更' +
                (nr ? ' · 预警配置已同步' : ''));
          S.cfg = c.data;
          S.summary = c.data.summary || S.summary;
          S.mapConfigured = !!c.data.map_configured;
          S.mapProvider = c.data.map_provider || 'tencent';
          S.mapKeysDraft = null; S.mapCustom = null;
          S.home = { lat: c.data.home_lat, lng: c.data.home_lng, label: c.data.home_label };
          S.settingsDirty = false; updateSaveBadge();
          applyCfg();
          closeDrawers(); loadAll();
          requestMapDraw(true);
          // 1.1.8：服务商 / KEY / 自定义接口任一变更，都销毁旧引擎后重建
          var mapChanged = ['map_provider', 'map_keys', 'map_custom', 'map_key', 'map_base']
            .some(function (k) { return changed.indexOf(k) >= 0; });
          if (mapChanged || (!mapIsConfigured() && S.tmapReady)) rebuildMap();
          updateBanner();
        });
      });
    }).catch(function (e) { toast('保存失败：' + e.message); });
  }
  function exportCsv() {
    fetch(url('api/export?range=' + S.range)).then(function (r) { return r.blob(); }).then(function (b) {
      var a = document.createElement('a');
      a.href = URL.createObjectURL(b);
      a.download = 'ipsense-' + S.range + '-' + Date.now() + '.csv';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 3000);
    });
  }
  // 1.1.15：运行日志一键导出。后端 /api/diag/export 返回的是 text/plain，
  // 不能走 api() 的 r.json()，这里单独取文本；下载与预览共用同一份内容。
  function fetchDiag() {
    return fetch(url('api/diag/export')).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    });
  }
  function exportDiag() {
    fetchDiag().then(function (txt) {
      var a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([txt], { type: 'text/plain;charset=utf-8' }));
      a.download = 'ipsense-diag-' + new Date().toISOString().replace(/[:.]/g, '-') + '.txt';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 3000);
      toast('运行日志已导出（已脱敏）');
    }).catch(function (e) { toast('导出失败：' + e.message); });
  }
  // 1.1.17：运行报错独立导出。后端返回 text/plain，不能走 api() 的 r.json()。
  function fetchRuntimeText() {
    return fetch(url('api/runtime/errors/export')).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    });
  }
  function exportRuntimeErrors() {
    fetchRuntimeText().then(function (txt) {
      var a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([txt], { type: 'text/plain;charset=utf-8' }));
      a.download = 'ipsense-runtime-errors-' +
        new Date().toISOString().replace(/[:.]/g, '-') + '.txt';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 3000);
      toast('运行报错已导出（已脱敏）');
    }).catch(function (e) {
      rtPush({ kind: 'api', msg: '导出运行报错失败：' + e.message,
               url: 'api/runtime/errors/export' });
      toast('导出失败：' + e.message);
    });
  }

  // ---- IP 详情：表格行点击与地图圆点点击共用同一套「IP 来源画像」版式 ----
  function openDetail(ip, groupHit) {
    $('detailTitle').textContent = 'IP 来源画像';
    openDrawer('detailDrawer');
    $('detailBody').innerHTML = '<div class="empty">正在读取该 IP 的访问画像…</div>';
    ensureOrders().then(function () {
      return api('api/ip?ip=' + encodeURIComponent(ip));
    }).then(function (r) {
      var g = r.geo || {}, i = r.data.info || {}, a = r.data.agg || {};
      var loc = [g.country, g.province, g.city, g.district, g.isp].filter(function (x) { return x && x !== '0'; }).join(' · ');
      var rows = [
        ['IP 地址', ip], ['归属地', loc || '未知'], ['范围', SCOPE_NAME[g.scope] || '未知'],
        ['坐标', (g.lat != null ? g.lat + ', ' + g.lng : '—')],
        ['累计访问', num(a.n) + ' 次'], ['首次 / 末次', tm(a.first_ts) + ' → ' + tm(a.last_ts)],
        ['目标端口', portLabel(i.port, i.source) +
          '<small style="color:var(--dim);display:block;font-size:11px">' +
          esc(portHint(i.port_src)) + '</small>'],
        ['来源通道', SRC_NAME[i.source] || i.source || '—'],
        ['最近判定', VERDICT_NAME[i.verdict] || i.verdict || '—'],
        ['访问协议', (PROTO_NAME[i.proto] || i.proto || '未识别') +
          (i.scheme_conf ? ' · ' + (SCHEME_CONF[i.scheme_conf] || i.scheme_conf) : '')],
        ['请求方法 / 状态', i.method ? (i.method + ' · ' + (i.status || '—')) : '—'],
        ['入口页会话', num(a.sessions || 0) + ' 个']
      ];
      // 1.1.22：把画像证据做成快照，随标注写入提交单。
      // 只保留展示字段，不携带任何可执行内容；note 由后端统一清洗后放进数据区。
      S.currentEvidence[ip] = {
        geo: loc || '未知', scope: SCOPE_NAME[g.scope] || '未知',
        n: a.n || 0, first: tm(a.first_ts), last: tm(a.last_ts),
        verdict: VERDICT_NAME[i.verdict] || i.verdict || '—',
        proto: PROTO_NAME[i.proto] || i.proto || '未识别',
        port: String(i.port || '—'),
        source: SRC_NAME[i.source] || i.source || '—',
        paths: (r.data.top_paths || []).slice(0, 8).map(function (p) {
          return p.path + ' (' + num(p.n) + ' 次)';
        }),
        recent: (r.data.recent || []).slice(0, 6).map(function (x) {
          return tm(x.ts) + ' ' + (VERDICT_NAME[x.verdict] || x.verdict || '') +
            ' ' + (x.action || x.path || '');
        })
      };
      var h = profileHead(ip, loc, ip) + '<div style="margin:14px 0">' +
        rows.map(function (x) { return kvRow(x[0], x[1]); }).join('') + '</div>';
      // 从地图圆点进入时，追加同组 IP 切换与返回入口
      if (groupHit) h += samePointBlock(groupHit, ip);
      // 1.1.1：热点 IP 明细按最近窗口聚合，口径必须如实标注，避免误读为全历史
      var w = r.data.window || {};
      if (w.truncated) {
        h += '<div class="verify-box"><p class="hint" style="margin:0">' +
          '统计口径：仅「累计访问 / 首次 · 末次」为该 IP 的全历史精确值；' +
          '会话数、端口 / 路径去重数，以及下方协议、来路、路径、设备等明细，' +
          '均基于最近 ' + num(w.rows) + ' 条动作（窗口上限 ' + num(w.limit) +
          ' 条）。超高频 IP 不再做全历史聚合，因此画像可以秒开。</p></div>';
      }
      // 1.1.0：协议与判定拆成两个维度，一眼看出「HTTPS 正常访问」还是「TCP 扫描爆破」
      var protos = r.data.protocols || [];
      h += '<h3 style="font-size:13px;margin:18px 0 8px">访问协议构成 · 协议 × 判定</h3>' +
        (protos.length ? protos.map(function (x) {
          var bad = (r.data.verdicts || []).filter(function (v) {
            return v.k !== 'normal' && v.n > 0;
          }).length;
          return '<div class="src-line"><span>' + protoChip(x.k) +
            (x.manual ? ' <small style="color:var(--amber)">手动指定</small>' : '') +
            '</span><span>' + num(x.n) + ' 次' + (bad ? ' · 含异常判定' : '') + '</span></div>';
        }).join('') : '<div class="empty">无协议记录</div>');
      var refs = r.data.referrers || [];
      h += '<h3 style="font-size:13px;margin:18px 0 8px">来路 TOP</h3>' +
        (refs.length ? refs.map(function (x) {
          var n = x.k === '-' ? '直接输入网址 / 无来路' : x.k;
          return '<div class="src-line"><span style="max-width:300px;overflow:hidden;' +
            'text-overflow:ellipsis;white-space:nowrap">' + esc(n) +
            '</span><span>' + num(x.n) + ' 次</span></div>';
        }).join('') : '<div class="empty">无来路记录</div>');
      var uas = r.data.uas || [];
      h += '<h3 style="font-size:13px;margin:18px 0 8px">终端设备（User-Agent）</h3>' +
        (uas.length ? uas.map(function (x) {
          return '<div class="src-line"><span style="max-width:300px;overflow:hidden;' +
            'text-overflow:ellipsis;white-space:nowrap">' + esc((x.ua || '').slice(0, 90)) +
            '</span><span>' + num(x.n) + ' 次</span></div>';
        }).join('') : '<div class="empty">无 UA 记录</div>');
      h += verifyBlock(ip, r.verification);
      h += '<h3 style="font-size:13px;margin:18px 0 8px">路径明细 · 高频路径</h3>' +
        '<p class="hint" style="margin:0 0 8px">表格已把同秒同 IP 的请求合并，这里查看该 IP 的完整路径。</p>' +
        pathBlock(r.data.top_paths, a.paths);
      h += '<h3 style="font-size:13px;margin:18px 0 8px">最近 20 条动作</h3>' +
        ((r.data.recent || []).slice(0, 20).map(function (x) {
          return '<div class="src-line"><span>' + tm(x.ts) + ' · ' + protoChip(x.proto) + ' · ' +
            esc(VERDICT_NAME[x.verdict] || x.verdict) + ' · ' + esc(x.action || x.path) +
            '</span><span>' + portLabel(x.port, x.source) + '</span></div>';
        }).join('') || '<div class="empty">无记录</div>');
      $('detailBody').innerHTML = h;
      bindDetailEvents($('detailBody'), ip, groupHit);
    }).catch(function (e) { $('detailBody').innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; });
  }

  // ---- 频率色阶图例：与 ARC_HEAT 共用单一数据源，改色阶时无需两处同步 ----
  function renderHeatLegends() {
    var sw = ARC_HEAT.map(function (c, i) {
      return '<i class="hl-sw" style="background:' + c +
             '" title="' + HEAT_NAME[i] + '（本图内相对频率）"></i>';
    }).join('');
    ['worldHeat', 'cnHeat'].forEach(function (id) {
      var el = $(id); if (!el) return;
      el.innerHTML = '<span class="hl-txt">连接频率</span>' +
        '<span class="hl-scale">' + sw + '</span>' +
        '<span class="hl-txt">低 → 高</span>';
    });
  }

  // ---- 事件绑定 ----
  // ---- 1.1.18 · 各功能区筛选设定持久化 ----
  // 用户要求「实时访问事件选境内、IP 来源记录选境外，下次打开保持」。
  // 各功能区用独立字段存同一份 JSON；搜索词 fQuery 不持久化（避免下次
  // 打开还带着上一次的临时搜索条件）。localStorage 不可用时静默降级。
  var UI_PREF_KEY = 'ipsense.ui.filters.v1';
  function readUiPref() {
    try { return JSON.parse(localStorage.getItem(UI_PREF_KEY) || '{}') || {}; }
    catch (e) { return {}; }
  }
  function writeUiPref(patch) {
    try {
      var p = readUiPref();
      Object.keys(patch).forEach(function (k) { p[k] = patch[k]; });
      localStorage.setItem(UI_PREF_KEY, JSON.stringify(p));
    } catch (e) {}
  }
  function applyUiPref() {
    var p = readUiPref();
    ['liveScope', 'fScope', 'fVerdict', 'fProto', 'fSource'].forEach(function (id) {
      var v = p[id === 'liveScope' ? 'live' : id];
      if (!v) return;
      var el = $(id);
      if (!el || !el.options) return;
      var hit = false;
      Array.prototype.forEach.call(el.options, function (o) { if (o.value === v) hit = true; });
      if (hit) el.value = v;
    });
    S.liveScope = $('liveScope').value || '';
    // 2.0.0：折叠同类开关恢复（缺省开启）
    if (typeof p.recFold === 'boolean') S.recFold = p.recFold;
    // 1.1.21：地图模式与筛选设定同一份偏好，下次打开保持上次选的那张图
    if (p.mapMode) setMapMode(p.mapMode, false);
    if (p.range) {
      S.range = p.range;
      Array.prototype.forEach.call($('rangeSeg').querySelectorAll('button[data-r]'), function (b) {
        if (b.getAttribute('data-r') === S.range) b.classList.add('on');
        else b.classList.remove('on');
      });
    }
    if (p.trend) {
      S.trendKey = p.trend;
      Array.prototype.forEach.call($('trendLegend').querySelectorAll('button[data-k]'), function (b) {
        if (b.getAttribute('data-k') === S.trendKey) b.classList.add('on');
        else b.classList.remove('on');
      });
    }
  }

  // ---- 1.1.22 · IP 标注 / 提交单 / 读取提示词 ----
  // 主包只把标注与证据写进后端 orders.json，再生成一段提示词交给外部 agent。
  // 这里没有任何执行命令、没有防火墙操作，也永远不会主动连接 agent。
  var ordersPending = null;
  function ensureOrders() {
    if (S.orders) return Promise.resolve(S.orders);
    if (!ordersPending) {
      ordersPending = api('api/orders').then(function (r) {
        S.orders = (r && r.data) || { items: [] };
        updateOrdersBadge(); showOrdersPath();
        return S.orders;
      }).catch(function () {
        S.orders = { items: [] }; ordersPending = null; return S.orders;
      });
    }
    return ordersPending;
  }
  function findOrder(ip) {
    var list = (S.orders && S.orders.items) || [];
    for (var i = 0; i < list.length; i++) if (list[i].ip === ip) return list[i];
    return null;
  }
  // ---- 1.1.25 · 提交单四区看板 -------------------------------------------
  // 规矩/大脑在 skill，mh CLI 是 agent 唯一手眼。这里只把后端 orders.json 的
  // status 状态渲染成四个功能区，不产生任何处置动作、不改防火墙设置。
  var TAB_DEF = {
    pending: {label:'待处理', cmd:'mh read pending', copy:'复制读取提示词',
              empty:'待处理还是空的。<br>在「IP 来源画像」里给 IP 写标注并保存，就会自动放进这里。'},
    done:    {label:'已完成', cmd:'mh read done', copy:'',
              empty:'还没有已完成的条目。<br>把待处理的一句话提示词发给 agent，它通过 mh 提交后会显示在这里。'},
    revert:  {label:'待撤回', cmd:'mh read revert', copy:'复制复原提示词',
              empty:'待撤回是空的。<br>在「已完成」区对某条点「待撤回」，它会出现在这里，再复制复原提示词发给 agent。'},
    all:     {label:'全部', cmd:'mh read all', copy:'',
              empty:'还没有任何操作记录。'}
  };
  var TAB_FILTER = {pending:['pending'], done:['done','restored'],
                    revert:['revert'], all:['pending','done','restored','revert']};
  function ordersTabCounts() {
    var c = {pending:0, done:0, revert:0, all:0};
    var list = (S.orders && S.orders.items) || [];
    for (var i = 0; i < list.length; i++) {
      var x = list[i]; if (x.in_order === false) continue;
      c.all++;
      var st = x.status || 'pending';
      if (st === 'pending') c.pending++;
      else if (st === 'done' || st === 'restored') c.done++;
      else if (st === 'revert') c.revert++;
    }
    return c;
  }
  function statusBadge(x) {
    var st = x.status || 'pending';
    var lb = {pending:'待处理', done:'已完成', revert:'待撤回', restored:'已复原'}[st] || st;
    return '<span class="order-status st-' + st + '">' + esc(lb) + '</span>';
  }
  function historyLine(x) {
    var h = x.history || []; if (!h.length) return '';
    var parts = [];
    for (var i = Math.max(0, h.length - 4); i < h.length; i++) {
      var e = h[i];
      var lb = {pending:'待处理', done:'已完成', revert:'待撤回',
                restored:'已复原', '':'移出'}[e.to] || e.to || '—';
      parts.push('<span class="hist-step">' + (e.by === 'agent' ? 'AI' : '你') +
                 '·' + esc(lb) + '</span>');
    }
    return '<div class="order-hist">' +
           parts.join('<span class="hist-arrow">→</span>') + '</div>';
  }
  function renderLog(log) {
    if (!log || !log.length) return '';
    var rows = log.slice(-30).reverse().map(function (e) {
      var lb = {pending:'待处理', done:'已完成', revert:'待撤回',
                restored:'已复原', '':'移出'}[e.to] || e.to || '—';
      return '<div class="log-row"><span>' + esc(tm(e.at)) + '</span>' +
             '<b>' + esc(e.ip || '—') + '</b>' +
             '<span>' + esc(e.action || '') + ' → ' + esc(lb) + '</span>' +
             '<span class="log-by">' + (e.by === 'agent' ? 'AI' : '你') + '</span></div>';
    }).join('');
    return '<div class="order-log"><div class="order-sum-label">操作流水（全部区域）</div>' +
           rows + '</div>';
  }
  function orderCard(x, tab) {
    var ip = esc(x.ip);
    var note = esc(x.note || '（未填写要求，仅保留观测证据）');
    var ev = esc(evidenceBrief(x.evidence) || '无额外证据');
    var sum = x.summary
      ? '<div class="order-sum"><div class="order-sum-label">AI 处理总结</div>' +
        esc(x.summary) + '</div>' : '';
    var acts = '<button type="button" class="link" data-oact="remove" data-ip="' +
               ip + '">移出</button>';
    if (tab === 'done' && x.status === 'done') {
      acts = '<button type="button" class="link" data-oact="toggle-sum" data-ip="' + ip + '">' +
             (S.ordersOpen[x.ip] ? '收起总结' : '查看 AI 总结') + '</button>' +
             '<button type="button" class="link warn" data-oact="revert" data-ip="' +
             ip + '">待撤回</button>' + acts;
    }
    var openCls = (tab === 'done' && S.ordersOpen[x.ip]) ? ' open' : '';
    var badge = (tab === 'all' || x.status === 'restored') ? statusBadge(x) : '';
    return '<div class="order-item' + openCls + '">' +
      '<div class="order-head"><b>' + ip + '</b>' + badge +
      '<span>' + esc(tm(x.updated)) + '</span>' + acts + '</div>' +
      '<div class="order-note">' + note + '</div>' +
      '<div class="order-ev">' + ev + '</div>' + sum +
      (tab === 'all' ? historyLine(x) : '') + '</div>';
  }
  function renderOrders() {
    var box = $('ordersList'); if (!box) return;
    var tab = S.ordersTab || 'pending', def = TAB_DEF[tab] || TAB_DEF.pending;
    var filter = TAB_FILTER[tab];
    var list = ((S.orders && S.orders.items) || []).filter(function (x) {
      return x.in_order !== false && filter.indexOf(x.status || 'pending') >= 0;
    });
    list.sort(function (a, b) { return (b.updated || 0) - (a.updated || 0); });
    // 四个区的计数角标
    var c = ordersTabCounts();
    var cmap = {pending:'tabCountPending', done:'tabCountDone',
                revert:'tabCountRevert', all:'tabCountAll'};
    for (var k in cmap) { var el = $(cmap[k]); if (el) el.textContent = String(c[k]); }
    Array.prototype.forEach.call(document.querySelectorAll('#ordersTabs .orders-tab'),
      function (b) {
        if (b.getAttribute('data-otab') === tab) b.classList.add('on');
        else b.classList.remove('on');
      });
    // 读取命令 + 复制按钮随 tab 变化；已完成 / 全部是查看区，不显示复制按钮
    var rc = $('ordersReadCmd');
    if (rc) rc.textContent = '读取命令：' + def.cmd + ' · ' +
                             ((S.orders && S.orders.path) || '—');
    var cp = $('btnCopyPrompt');
    if (cp) {
      if (def.copy) { cp.style.display = ''; cp.textContent = def.copy; }
      else cp.style.display = 'none';
    }
    var logHtml = (tab === 'all') ? renderLog((S.orders && S.orders.log) || []) : '';
    if (!list.length) {
      box.innerHTML = '<div class="empty">' + def.empty + '</div>' + logHtml;
      return;
    }
    box.innerHTML = list.map(function (x) { return orderCard(x, tab); }).join('') + logHtml;
  }
  function switchOrdersTab(tab) {
    if (!TAB_DEF[tab]) return;
    S.ordersTab = tab;
    ensureOrders().then(function () { renderOrders(); showOrdersPath(); });
  }
  function requestRevert(ip) {
    api('api/orders', 'POST', { action: 'request-revert', ip: ip }).then(function (r) {
      S.orders = (r && r.data) || S.orders;
      updateOrdersBadge(); renderOrders();
      toast('已移入「待撤回」区，复制复原提示词发给 agent 即可');
    }).catch(function (e) { toast('操作失败：' + e.message); });
  }
  function toggleSummary(ip) { S.ordersOpen[ip] = !S.ordersOpen[ip]; renderOrders(); }
  function updateOrdersBadge() {
    var el = $('ordersBadge'); if (!el) return;
    var n = ordersTabCounts().pending;      // 顶栏角标只提示「待处理」的待办数
    el.textContent = n ? String(n) : '';
    if (n) el.removeAttribute('hidden'); else el.setAttribute('hidden', '');
  }
  function showOrdersPath() {
    var el = $('ordersPath'); if (!el || !S.orders) return;
    el.textContent = '提交单文件：' + (S.orders.path || '—') +
      ' · 四区状态 / 回执 / 流水：GET /api/mh/state · 写入：POST /api/mh/write（mh 唯一接口）';
    var rc = $('ordersReadCmd');
    if (rc) rc.textContent = '读取命令：' +
      (TAB_DEF[S.ordersTab] || TAB_DEF.pending).cmd + ' · ' + (S.orders.path || '—');
  }
  function evidenceBrief(ev) {
    ev = ev || {};
    return [ev.geo, ev.scope, ev.n ? (ev.n + ' 次') : '', ev.verdict, ev.proto,
            ev.port ? ('端口 ' + ev.port) : ''].filter(function (x) { return x; }).join(' · ');
  }
  // ---- 1.1.28：密钥授权（右上角入口 + 点击浮层，用户可知、随时可撤销）------
  // 数据来自 GET /api/keyauth/state；撤销走 POST /api/keyauth/revoke，
  // 只删本应用带标记的那行 authorized_keys 与设备上的密钥副本。
  // 浮层 absolute 定位、不占 .orders-card 的 flex 文档流，
  // 因此 90% / 100% / 125% 缩放下都不会挤压四区列表。
  function loadKeyAuth() {
    api('api/keyauth/state', 'GET').then(function (r) {
      S.keyauth = (r && r.data) || { grants: [] };
      renderKeyAuth();
    }).catch(function (e) {
      var el = $('keyauthList');
      if (el) el.innerHTML = '<div class="empty">读取授权失败：' + esc(e.message) + '</div>';
    });
  }
  function renderKeyAuth() {
    var box = $('keyauthList'), cnt = $('keyauthCount');
    if (!box) return;
    var gs = (S.keyauth && S.keyauth.grants) || [];
    var active = gs.filter(function (g) { return g.status === 'active'; }).length;
    if (cnt) cnt.textContent = String(active);
    if (!gs.length) {
      box.innerHTML = '<div class="empty">还没有授权任何设备。AI 首次通过 SSH 引导授权后，这里会列出指纹 / 公钥 / 时间 / 设备。</div>';
      return;
    }
    box.innerHTML = gs.map(function (g) {
      var revoked = g.status !== 'active';
      var fp = esc((g.fingerprint || '').slice(0, 48));
      var pk = esc((g.pubkey || '').slice(0, 60));
      return '<div class="keyauth-item' + (revoked ? ' is-revoked' : '') + '">' +
        '<div class="keyauth-row"><span class="keyauth-badge' + (revoked ? ' off' : '') + '">' +
        (revoked ? '已撤销' : '生效中') + '</span>' +
        '<span class="keyauth-dev">' + esc(g.device || '未命名设备') + '</span>' +
        '<span class="keyauth-time">' + esc(g.created_at || '') + '</span></div>' +
        '<div class="keyauth-fp">' + fp + '</div>' +
        '<div class="keyauth-pk">' + pk + (g.pubkey && g.pubkey.length > 60 ? '…' : '') + '</div>' +
        (g.key_on_device && !revoked ? '<div class="keyauth-devkey">设备上有私钥副本，撤销会一并删除</div>' : '') +
        (revoked ? '<div class="keyauth-revtime">撤销于 ' + esc(g.revoked_at || '') + '</div>' :
          '<button type="button" class="btn ghost keyauth-revoke" data-grant="' + esc(g.id) + '">撤销授权</button>') +
        '</div>';
    }).join('');
  }
  function keyauthIsOpen() {
    var p = $('keyauthPanel');
    return !!p && !p.hasAttribute('hidden');
  }
  function keyauthOpen() {
    var p = $('keyauthPanel'), tg = $('keyauthToggle');
    if (!p) return;
    p.removeAttribute('hidden');
    if (tg) tg.setAttribute('aria-expanded', 'true');
    loadKeyAuth();
  }
  function keyauthClose() {
    var p = $('keyauthPanel'), tg = $('keyauthToggle');
    if (p) p.setAttribute('hidden', '');
    if (tg) tg.setAttribute('aria-expanded', 'false');
  }
  function bindKeyAuth() {
    var tg = $('keyauthToggle'), panel = $('keyauthPanel'), list = $('keyauthList');
    if (tg && !tg._bound128) {
      tg._bound128 = true;
      tg.onclick = function (e) {
        e.stopPropagation();
        if (keyauthIsOpen()) keyauthClose(); else keyauthOpen();
      };
    }
    if (panel && !panel._bound128) {
      panel._bound128 = true;
      // 浮层内部点击不冒泡到卡片，避免点撤销按钮时浮层被收起
      panel.onclick = function (e) { e.stopPropagation(); };
    }
    if (list && !list._bound128) {
      list._bound128 = true;
      list.onclick = function (e) {
        var b = e.target.closest ? e.target.closest('.keyauth-revoke') : null;
        if (!b) return;
        var id = b.getAttribute('data-grant');
        if (!id) return;
        api('api/keyauth/revoke', 'POST', { grant_id: id }).then(function (r) {
          S.keyauth = (r && r.data) || S.keyauth;
          renderKeyAuth();
          toast('授权已撤销：设备私钥与 authorized_keys 行已删除');
        }).catch(function (err) { toast('撤销失败：' + err.message); });
      };
    }
    // 1.1.28：点浮层外（提交单卡片内任意处）收起浮层
    var card = $('ordersCard');
    if (card && !card._bound128) {
      card._bound128 = true;
      card.addEventListener('click', function (e) {
        if (!keyauthIsOpen()) return;
        // 用 contains 判断触点归属，避免引入 closest 相关子串（历史滚轮断言按子串检查）
        var t = e.target, tg0 = $('keyauthToggle'), p0 = $('keyauthPanel');
        if ((tg0 && (t === tg0 || tg0.contains(t))) ||
            (p0 && (t === p0 || p0.contains(t)))) return;
        keyauthClose();
      });
    }
  }
  function openOrders() {
    closeSponsor();
    bindKeyAuth();
    keyauthClose();          // 1.1.28：每次打开提交单都从「浮层收起」态开始
    loadKeyAuth();           // 角标仍立即刷新（浮层隐藏也能渲染）
    ensureOrders().then(function () { renderOrders(); showOrdersPath(); });
    $('ordersMask').classList.add('on');
    $('ordersCard').setAttribute('aria-hidden', 'false');
    setMapScroll(false);
  }
  function closeOrders() {
    keyauthClose();          // 1.1.28：关弹层时一并收起浮层
    $('ordersMask').classList.remove('on');
    $('ordersCard').setAttribute('aria-hidden', 'true');
    if (!drawerOpen() && !S.zoomOn && !$('aboutMask').classList.contains('on')) setMapScroll(true);
  }
  function saveNote(ip, root, noteOverride, done) {
    // 1.1.26：标注只由写标注窗口保存，走 noteOverride（窗口里多行 textarea 的值）。
    // box 仅用于保存成功后回写只读触发框；画像里不再有行内保存按钮。
    var box = root ? root.querySelector('#noteInput') : null;
    var note = noteOverride !== undefined
      ? String(noteOverride || '').trim().slice(0, 500)
      : (box ? String(box.value || '').trim().slice(0, 500) : '');
    var ev = S.currentEvidence[ip] || { ip: ip };
    api('api/orders', 'POST', {
      action: 'save', ip: ip, note: note, evidence: ev, in_order: true
    }).then(function (r) {
      S.orders = (r && r.data) || S.orders;
      updateOrdersBadge(); showOrdersPath();
      toast(note ? '已保存标注并加入提交单' : '标注已清空，仍保留在提交单');
      if (box) box.value = note;                 // 回写只读触发框，显示最新标注
      if ($('ordersMask').classList.contains('on')) renderOrders();
      if (done) done(true);
    }).catch(function (e) {
      toast('保存失败：' + e.message);
      if (done) done(false);
    });
  }

  // ---- 1.1.24：点击标注输入框弹出的独立「写标注」窗口 -------------------
  // 预设只是「用户可能需要的操作」文字，点一下追加进输入框，仍只是保存为
  // 标注 / 给外部 agent 的要求；应用不执行、不碰防火墙。数据序号与
  // index.html 里 #notePresets 的 data-preset 一一对应。
  var NOTE_PRESETS = [
    '先观察 24 小时，暂不处置，保留观测证据。',
    '若持续异常，请外部 agent 评估后临时封禁 2 小时，务必保留回滚并二次确认。',
    '疑似误报或业务需要，建议加入白名单，不再提示。',
    '记录证据，交给外部 agent 自行判断风险与后续处理。',
    '标记为重点关注，请优先核查该 IP 的登录来源与访问路径。',
    '仅记录观测证据，暂不做任何处置。'
  ];
  function openNoteDialog(ip) {
    S.noteIp = ip;
    var cur = '';
    var inline = $('noteInput');
    if (inline) cur = String(inline.value || '');
    if (!cur) { var o = findOrder(ip); cur = o ? (o.note || '') : ''; }
    var d = $('noteDialogInput'); if (d) d.value = cur;
    var sub = $('noteSub');
    if (sub) sub.textContent = ip + ' · 写下的要求只保存为文字，处置完全交给外部 agent';
    $('noteMask').classList.add('on');
    $('noteCard').setAttribute('aria-hidden', 'false');
    setMapScroll(false);
    setTimeout(function () { if (d) { try { d.focus(); } catch (x) {} } }, 80);
  }
  function closeNoteDialog() {
    $('noteMask').classList.remove('on');
    $('noteCard').setAttribute('aria-hidden', 'true');
    if (!drawerOpen() && !S.zoomOn &&
        !$('ordersMask').classList.contains('on') &&
        !$('aboutMask').classList.contains('on') &&
        !$('sponsorMask').classList.contains('on') &&
        !$('wechatMask').classList.contains('on')) setMapScroll(true);
  }
  function appendPreset(idx) {
    var add = NOTE_PRESETS[idx]; if (!add) return;
    var d = $('noteDialogInput'); if (!d) return;
    var cur = String(d.value || '');
    if (cur.indexOf(add) >= 0) return;                 // 同一条不重复追加
    d.value = ((cur ? cur.replace(/\s+$/, '') + '\n' : '') + add).slice(0, 500);
    try { d.focus(); } catch (x) {}
  }
  function saveNoteFromDialog() {
    var d = $('noteDialogInput');
    var val = d ? d.value : '';
    saveNote(S.noteIp, $('detailBody'), val, function (ok) {
      if (ok) closeNoteDialog();
    });
  }
  function copyOrderPrompt() {
    // 1.1.25：一句话模式 + 单独读取路径；按当前功能区取对应提示词。
    var tab = S.ordersTab || 'pending';
    fetch(url('api/orders/prompt?tab=' + encodeURIComponent(tab))).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    }).then(function (txt) {
      copyTextRobust(txt, function (ok) {
        toast(ok ? '一句话提示词 + 读取路径已复制，发给 agent 即可'
                 : '复制未成功，请重试或到提交单里手动复制');
      });
    }).catch(function (e) { toast('生成提示词失败：' + e.message); });
  }
  function removeFromOrders(ip) {
    api('api/orders', 'POST', { action: 'remove', ip: ip }).then(function (r) {
      S.orders = (r && r.data) || S.orders;
      updateOrdersBadge(); renderOrders(); toast('已移出提交单');
    }).catch(function (e) { toast('操作失败：' + e.message); });
  }
  function clearOrders() {
    api('api/orders', 'POST', { action: 'clear' }).then(function (r) {
      S.orders = (r && r.data) || S.orders;
      updateOrdersBadge(); renderOrders(); toast('提交单已清空（未改动任何防火墙规则）');
    }).catch(function (e) { toast('操作失败：' + e.message); });
  }

  // ---- 1.1.18 · 关于弹窗 ----
  function openAbout() {
    closeSponsor();
    closeWechat();
    $('aboutMask').classList.add('on');
    $('aboutCard').setAttribute('aria-hidden', 'false');
    setMapScroll(false);
  }
  function closeAbout() {
    closeSponsor();
    closeWechat();
    $('aboutMask').classList.remove('on');
    $('aboutCard').setAttribute('aria-hidden', 'true');
    if (!drawerOpen() && !S.zoomOn) setMapScroll(true);
  }

  // ---- 1.1.19 · 投喂二维码独立放大弹层 ----
  // 旧版把二维码塞在关于卡片里展开，卡片会撑出滚动条、标题被滚出视野，
  // 图片也只有 210px。现在单独弹一层，放大到约 460px，关于页保持原样。
  function openSponsor() {
    resetSponsorAck();
    $('sponsorMask').classList.add('on');
    $('sponsorBox').setAttribute('aria-hidden', 'false');
  }
  function closeSponsor() {
    resetSponsorAck();
    $('sponsorMask').classList.remove('on');
    $('sponsorBox').setAttribute('aria-hidden', 'true');
  }

  // ---- 2.0.2 · 首次启动自动弹「关于 + 打赏码」+ 已打赏二次确认 ----
  // 每次打开软件都自动弹「关于」与打赏码；用户点「我已打赏」并二次确认后
  // 写 localStorage 标记，之后不再自动弹（仍可从「关于」手动进入）。
  // 关闭 / ESC / 点遮罩只是本次收起，不写标记，下次打开照常弹。
  var SPONSOR_ACK_KEY = 'ipsense.sponsorAck';
  function sponsorAcked() { return lsGet(SPONSOR_ACK_KEY, '') === '1'; }
  function resetSponsorAck() {
    var b = $('btnSponsorAck'), c = $('sponsorAckConfirm');
    if (b) b.hidden = false;
    if (c) c.hidden = true;
  }
  function askSponsorAck() {
    var b = $('btnSponsorAck'), c = $('sponsorAckConfirm');
    if (b) b.hidden = true;
    if (c) c.hidden = false;
  }
  function confirmSponsorAck() {
    lsSet(SPONSOR_ACK_KEY, '1');
    resetSponsorAck();
    closeSponsor();
    toast('已确认：以后打开软件不再自动弹出关于与打赏码');
  }
  function autoShowAboutOnce() {
    if (sponsorAcked()) return;
    openAbout();
    openSponsor();
  }

  // ---- 2.0.1 · 微信公众号二维码独立放大弹层 ----
  // 与投喂弹层同一套结构与交互（点空白 / 关闭 / ESC 收起），只是图更宽。
  function openWechat() {
    $('wechatMask').classList.add('on');
    $('wechatBox').setAttribute('aria-hidden', 'false');
  }
  function closeWechat() {
    $('wechatMask').classList.remove('on');
    $('wechatBox').setAttribute('aria-hidden', 'true');
  }

  // ---- 2.0.0 B2：主界面平级 tab ----
  // 地图 SDK 容器必须始终有真实宽高，所以四个 view 用 CSS grid 叠加，
  // 只切 active 的透明度 / 可见性，绝不用 display:none（1.1.21 白屏坑）。
  // 「单页滚动」把 .views 退回块级流，四个 view 依次铺开，等于旧版布局。
  var VIEW_IDS = ['overview', 'analysis', 'records', 'net', 'tools'];
  function lsGet(k, d) {
    try { return localStorage.getItem(k) || d; } catch (e) { return d; }
  }
  function lsSet(k, v) {
    try { localStorage.setItem(k, v); } catch (e) {}
  }
  function applyLayout() {
    var views = $('views'), nav = $('mainTabs');
    if (!views || !nav) return;
    var scroll = S.layout === 'scroll';
    views.classList.toggle('layout-scroll', scroll);
    nav.classList.toggle('scroll', scroll);
    $('btnLayout').textContent = '布局：' + (scroll ? '单页滚动' : 'Tab 分布');
  }
  function switchMainView(v) {
    if (VIEW_IDS.indexOf(v) < 0) return;
    S.mainView = v;
    lsSet('ipsense.mainView', v);
    Array.prototype.forEach.call(document.querySelectorAll('#views .view'), function (el) {
      el.classList.toggle('active', el.getAttribute('data-view') === v);
    });
    Array.prototype.forEach.call(document.querySelectorAll('#mainTabs .main-tab'), function (b) {
      var on = b.getAttribute('data-view') === v;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    // 切回态势总览时容器尺寸没变（grid 叠加），无需重建 SDK；
    // 仍触发一次 resize，兼容 SDK 在隐藏期间暂停了布局计算。
    if (v === 'overview' && S.tmapReady) {
      try { if (S.eng) { S.eng.resize(S.world); S.eng.resize(S.cn); } }
      catch (e) {}
    }
    // 连接与流量页：切进来立刻取一轮，切走即停（loadNet 内部再判一次）
    if (v === 'net' && typeof loadNet === 'function') {
      NET.lastLight = 0; NET.lastHeavy = 0;
      loadNet(true);
    }
  }
  function initMainTabs() {
    var tabs = $('mainTabs'), views = $('views');
    if (!tabs || !views) return;               // 旧版页面 / 预览降级
    S.mainView = lsGet('ipsense.mainView', 'overview');
    if (VIEW_IDS.indexOf(S.mainView) < 0) S.mainView = 'overview';
    S.layout = lsGet('ipsense.layout', 'tabs') === 'scroll' ? 'scroll' : 'tabs';
    applyLayout();
    switchMainView(S.mainView);
    tabs.onclick = function (e) {
      var b = e.target, t = null, lay = false;
      while (b && b !== tabs) {
        if (b.getAttribute && b.getAttribute('data-view')) { t = b; break; }
        if (b.id === 'btnLayout') lay = true;
        b = b.parentNode;
      }
      if (t) { switchMainView(t.getAttribute('data-view')); return; }
      if (lay) {
        S.layout = S.layout === 'tabs' ? 'scroll' : 'tabs';
        lsSet('ipsense.layout', S.layout);
        applyLayout();
      }
    };
    // 04 工具配置：复用顶栏既有按钮，避免重复绑定两套逻辑
    var tools = $('viewTools');
    if (tools) tools.onclick = function (e) {
      var b = e.target, t = null;
      while (b && b !== tools) {
        if (b.getAttribute && b.getAttribute('data-act')) { t = b; break; }
        b = b.parentNode;
      }
      if (!t) return;
      var map = { settings: 'btnSettings', orders: 'btnOrders', refresh: 'btnRefresh',
                  export: 'btnExport', about: 'btnAbout' };
      var id = map[t.getAttribute('data-act')];
      if (id && $(id)) $(id).click();
    };
  }

  // ===================================================================
  // 连接与流量观测（第 5 个主 tab）
  // -------------------------------------------------------------------
  // 数据全部来自后端只读接口：/api/net/status、/api/net/procs、
  // /api/net/conns、/api/net/usage。红线：只观测，不封禁、不改防火墙、
  // 不自动处置 —— 前端不提供任何处置入口，也不显示封禁计数。
  // 「疑似异常 / 威胁」两个子 tab 只是把后端与 events 表交叉出来的
  // scan / attack 判定筛出来，前端不做任何判定。
  // ===================================================================
  var NET = { tab: 'active', rng: '24h', procsOpen: false,
              lastLight: 0, lastHeavy: 0, sig: '', usageSig: '', cap: null,
              // 2.0.1：选中的流量桶（按桶起始时间戳），null = 未选中
              pick: null, usagePts: [], usageMax: 0, usageBucket: 3600 };

  function fmtBytes(n) {
    n = Number(n) || 0;
    var u = ['B', 'KB', 'MB', 'GB', 'TB'], i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return (i === 0 ? n.toFixed(0) : n.toFixed(1)) + ' ' + u[i];
  }
  function fmtRate(n) { return fmtBytes(n) + '/s'; }
  function netDirLabel(d) {
    return { out: '出站', 'in': '入站', lan: '内网', fwd: '转发' }[d] || (d || '—');
  }
  function netStateLabel(r) {
    if (r.active) return ['正在通信', 'on'];
    var s = String(r.state || '').toUpperCase();
    if (/TIME_WAIT|CLOSE|FIN_WAIT|LAST_ACK/.test(s)) return ['已断开', 'off'];
    if (/SYN/.test(s)) return ['连接中', 'mid'];
    if (s === 'ESTABLISHED') return ['空闲', 'idle'];
    return [s || '—', 'idle'];
  }
  // 容器 / 进程 / 未知 三种图标：内联 SVG，不依赖任何图标字体或外部资源
  function netIcon(kind) {
    if (kind === 'container') {
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.2 14 4.4v7.2L8 14.8 2 11.6V4.4z" ' +
        'fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>' +
        '<path d="M2 4.4 8 7.6l6-3.2M8 7.6v7.2" fill="none" stroke="currentColor" ' +
        'stroke-width="1.3" stroke-linejoin="round"/></svg>';
    }
    if (kind === 'process') {
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="2" ' +
        'fill="none" stroke="currentColor" stroke-width="1.3"/>' +
        '<path d="M4.6 6.4 6.8 8l-2.2 1.6M8 9.8h3.2" fill="none" stroke="currentColor" ' +
        'stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    }
    return '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="none" ' +
      'stroke="currentColor" stroke-width="1.3" stroke-dasharray="2.4 2.2"/>' +
      '<path d="M8 5.2v3.6M8 10.9v.2" fill="none" stroke="currentColor" ' +
      'stroke-width="1.5" stroke-linecap="round"/></svg>';
  }

  function renderNetProcs(d) {
    var box = $('netProcList'); if (!box) return;
    var rows = (d && d.rows) || [];
    var tot = $('netProcTotal');
    if (tot) tot.textContent = rows.length ? ('合计 ' + fmtRate(d.total_rate || 0)) : '暂无连接';
    if (!rows.length) { box.innerHTML = '<div class="empty">当前没有可归属的连接</div>'; return; }
    box.innerHTML = rows.map(function (p) {
      var pct = Math.max(0, Math.min(100, Math.round((p.share || 0) * 100)));
      var rate = p.idle
        ? '<span class="np-idle">空闲</span>'
        : ('<span class="np-down">↓ ' + esc(fmtRate(p.down_rate)) + '</span>' +
           '<span class="np-up">↑ ' + esc(fmtRate(p.up_rate)) + '</span>');
      var tip = (p.kind === 'container' ? '容器' : (p.kind === 'process' ? '进程' : '无法归属')) +
        (p.image ? ' · 镜像 ' + p.image : '') + (p.comm ? ' · 进程 ' + p.comm : '');
      return '<div class="np-row" title="' + esc(tip) + '">' +
        '<span class="np-ico is-' + esc(p.kind) + '">' + netIcon(p.kind) + '</span>' +
        '<span class="np-name">' + esc(p.name) +
          (p.pid ? ' <i>#' + esc(p.pid) + '</i>' : '') + '</span>' +
        '<span class="np-bar"><i style="width:' + pct + '%"></i></span>' +
        '<span class="np-rate">' + rate + '</span>' +
        '<span class="np-conns">' + num(p.conns) + ' 连</span>' +
      '</div>';
    }).join('');
  }

  function renderNetConns(d) {
    var body = $('netConnBody'); if (!body) return;
    var rows = (d && d.rows) || [];
    var c = (d && d.counts) || {};
    if ($('netCntActive')) $('netCntActive').textContent = num(c.active || 0);
    if ($('netCntAll')) $('netCntAll').textContent = num(c.all || 0);
    if ($('netCntSuspect')) $('netCntSuspect').textContent = num(c.suspect || 0);
    if ($('netCntThreat')) $('netCntThreat').textContent = num(c.threat || 0);
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="10" class="empty">' +
        (NET.tab === 'threat' ? '当前没有命中认证攻击判定的连接'
          : (NET.tab === 'suspect' ? '当前没有命中扫描探测判定的连接'
            : (NET.tab === 'active' ? '当前没有正在传输数据的连接' : '暂无连接'))) +
        '</td></tr>';
      return;
    }
    body.innerHTML = rows.map(function (r) {
      var st = netStateLabel(r);
      var vtag = r.verdict === 'attack'
        ? '<span class="tag tag-red">威胁</span>'
        : (r.verdict === 'scan' ? '<span class="tag tag-amber">疑似异常</span>' : '');
      var flow = '';
      if (r.down_rate > 0) flow += '<span class="nf-down">↓ ' + esc(fmtRate(r.down_rate)) + '</span>';
      if (r.up_rate > 0) flow += '<span class="nf-up">↑ ' + esc(fmtRate(r.up_rate)) + '</span>';
      if (!flow) flow = '<span class="nf-none">—</span>';
      var proc = r.kind === 'unknown'
        ? '<span class="npr-none">—</span>'
        : ('<span class="npr-ico is-' + esc(r.kind) + '">' + netIcon(r.kind) + '</span>' +
           esc(r.proc) + (r.pid ? ' <i>#' + esc(r.pid) + '</i>' : ''));
      var cls = (r.verdict === 'attack' ? ' is-threat'
                 : (r.verdict === 'scan' ? ' is-suspect' : ''));
      return '<tr class="' + cls.trim() + '">' +
        '<td><span class="net-dir is-' + esc(r.dir) + '">' + esc(netDirLabel(r.dir)) +
          '</span>' + vtag + '</td>' +
        '<td>' + esc(r.category || '其他') + '</td>' +
        '<td class="mono">' + esc(String(r.proto || '').toUpperCase()) + '</td>' +
        '<td class="mono">' + esc(r.laddr || '') + '</td>' +
        '<td class="mono">' + esc(r.raddr || '') + '</td>' +
        '<td>' + esc(r.geo || '—') + '</td>' +
        '<td class="mono net-flow">' + flow + '</td>' +
        '<td>' + num(r.conns) + ' 连</td>' +
        '<td><span class="net-state is-' + st[1] + '">' + esc(st[0]) + '</span></td>' +
        '<td class="net-proc">' + proc + '</td>' +
      '</tr>';
    }).join('');
  }

  function renderNetBanner(st) {
    var el = $('netBannerText'), box = $('netBanner');
    if (!el || !box) return;
    var cap = (st && st.cap) || {};
    NET.cap = cap;
    box.classList.toggle('warn', !cap.conntrack);
    if (!cap.conntrack) {
      el.textContent = '降级运行：' + (cap.reason || '读不到连接跟踪表');
      return;
    }
    var c = (st && st.counts) || {};
    el.textContent = '只读观测中 · 连接 ' + num(c.conns || 0) + ' 条 / ' +
      num(c.all || 0) + ' 组 · 进程 ' + num(st.procs || 0) + ' 个 · ' +
      '实时速率 ' + fmtRate(st.total_rate || 0) + ' · 采样间隔 ' +
      (st.interval || 2) + ' 秒';
  }

  function renderNetFoot(st) {
    var ip = $('netFootIp');
    if (ip) ip.textContent = '出口 IP · ' + ((S.cfg && S.cfg.home_ip) || '未定位');
    var sp = $('netFootSample');
    if (sp) sp.textContent = '采样间隔 · ' + ((st && st.interval) || 2) + ' 秒';
    var tmEl = $('netFootTime');
    if (tmEl) tmEl.textContent = '更新 · ' + (st && st.ts ? tm(st.ts) : '—');
  }

  // ---- 2.0.1 · 流量柱子点击：从下到上生长动画 + 显示该桶流量信息 ----
  // 诉求：点击加一个从下到上的过渡动画，且点击任意一个柱子可以看见流量信息。
  // 做法：柱子数据挂 data-*；点击时把该柱的上下行高度先归零、强制 reflow、
  // 再恢复目标高度 —— 复用 .nc-stack i 的 height transition，得到自下而上的生长。
  // 选中项记在 NET.pick（按桶时间戳），15 秒轮询重绘后仍能恢复高亮与信息条。
  function growNetCol(col) {
    if (!col) return;
    var items = col.querySelectorAll('.nc-stack i');
    if (!items.length) return;
    var targets = [];
    Array.prototype.forEach.call(items, function (el) { targets.push(el.style.height); });
    col.classList.remove('grow');
    Array.prototype.forEach.call(items, function (el) {
      el.style.transition = 'none';
      el.style.height = '0%';
    });
    void col.offsetWidth;                      // 强制 reflow，让下一帧 transition 生效
    col.classList.add('grow');
    Array.prototype.forEach.call(items, function (el, k) {
      el.style.transition = '';
      el.style.height = targets[k];
    });
  }
  function applyNetPick() {
    var box = $('netChart'), pick = $('netUsagePick');
    if (!box) return;
    var cols = box.querySelectorAll('.nc-col[data-i]');
    var hit = null;
    Array.prototype.forEach.call(cols, function (c) {
      var on = NET.pick != null && Number(c.getAttribute('data-t')) === NET.pick;
      c.classList.toggle('on', on);
      if (on) hit = c;
    });
    if (!pick) return;
    if (!hit) { pick.hidden = true; pick.innerHTML = ''; return; }
    var t = Number(hit.getAttribute('data-t')) || 0;
    var down = Number(hit.getAttribute('data-down')) || 0;
    var up = Number(hit.getAttribute('data-up')) || 0;
    var all = down + up;
    var max = NET.usageMax || 0;
    var b = NET.usageBucket || 3600;
    pick.hidden = false;
    // 重新触发一次入场动画（轮询重绘后也保持「弹出来」的观感）
    pick.classList.remove('in');
    void pick.offsetWidth;
    pick.classList.add('in');
    pick.innerHTML =
      '<span class="pk-time">' + esc(tm(t)) + ' → ' + esc(tm(t + b)) + '</span>' +
      '<span class="pk-down">↓ 下行 ' + esc(fmtBytes(down)) + '</span>' +
      '<span class="pk-up">↑ 上行 ' + esc(fmtBytes(up)) + '</span>' +
      '<span class="pk-all">合计 ' + esc(fmtBytes(all)) + '</span>' +
      '<span class="pk-share">占峰值 ' + (max ? Math.round(all / max * 100) : 0) + '%</span>';
  }
  function bindNetPick() {
    var box = $('netChart');
    if (!box) return;
    box.onclick = function (e) {
      var t = e.target;
      while (t && t !== box) {
        if (t.classList && t.classList.contains('nc-col')) break;
        t = t.parentNode;
      }
      if (!t || !t.classList || !t.classList.contains('nc-col')) return;
      var ts = Number(t.getAttribute('data-t')) || 0;
      // 再点同一根 = 取消选中
      NET.pick = (NET.pick === ts) ? null : ts;
      applyNetPick();
      if (NET.pick != null) growNetCol(t);
    };
  }

  function renderNetUsage(d) {
    var box = $('netChart'), sum = $('netUsageSum'), hint = $('netUsageHint');
    var pbox = $('netUsageProcs');
    if (!box) return;
    if (!d || !d.available) {
      box.innerHTML = '<div class="empty">' +
        esc((d && d.reason) || '流量用量不可用') + '</div>';
      if (sum) sum.innerHTML = '';
      if (hint) hint.textContent = '读不到连接跟踪表时无法累计用量；连接与进程归属仍按套接字表显示。';
      if (pbox) pbox.innerHTML = '';
      return;
    }
    var pts = d.points || [];
    var max = 0;
    pts.forEach(function (p) {
      var t = (p.up || 0) + (p.down || 0);
      if (t > max) max = t;
    });
    if (sum) {
      sum.innerHTML = '<span class="nu-all">共 ' + esc(fmtBytes(d.total.all)) + '</span>' +
        '<span class="nu-down">↓ ' + esc(fmtBytes(d.total.down)) + '</span>' +
        '<span class="nu-up">↑ ' + esc(fmtBytes(d.total.up)) + '</span>' +
        '<span class="nu-legend"><i class="lg-down"></i>下行 <i class="lg-up"></i>上行</span>';
    }
    if (!pts.length || max <= 0) {
      box.innerHTML = '<div class="empty">所选范围内还没有累计用量</div>';
      NET.usagePts = []; NET.usageMax = 0;
    } else {
      var step = Math.max(1, Math.ceil(pts.length / 6));
      var cols = pts.map(function (p, i) {
        var down = (p.down || 0), up = (p.up || 0);
        var dh = Math.round(down / max * 1000) / 10;
        var uh = Math.round(up / max * 1000) / 10;
        var label = (i % step === 0) ? tm(p.t).slice(6) : '';
        // 2.0.1：桶数据挂到 data-* 上，点击柱子时直接读，不再依赖 hover 的 title
        return '<div class="nc-col" data-i="' + i + '" data-t="' + (p.t || 0) +
          '" data-down="' + down + '" data-up="' + up + '" title="' +
          esc(tm(p.t) + ' ↓ ' + fmtBytes(down) + ' ↑ ' + fmtBytes(up)) + '">' +
          '<div class="nc-stack">' +
            '<i class="nc-up" style="height:' + uh + '%"></i>' +
            '<i class="nc-down" style="height:' + dh + '%"></i>' +
          '</div>' +
          '<span class="nc-x">' + esc(label) + '</span>' +
        '</div>';
      }).join('');
      box.innerHTML = '<div class="nc-bars">' + cols + '</div>';
      NET.usagePts = pts; NET.usageMax = max;
    }
    NET.usageBucket = d.bucket || 3600;
    applyNetPick();
    if (hint) {
      var b = d.bucket || 3600;
      hint.textContent = '每根柱 = ' + (b >= 3600 ? (b / 3600) + ' 小时'
        : (b >= 60 ? (b / 60) + ' 分钟' : b + ' 秒')) +
        ' · 只统计连接跟踪表里的增量，未被跟踪的流量不在其中 · 保留 ' +
        (d.keep_days || 30) + ' 天';
    }
    if (pbox) {
      var pr = d.procs || [];
      pbox.innerHTML = pr.length
        ? ('<div class="nup-head"><span>进程 / 容器</span><span>下行</span>' +
           '<span>上行</span><span>合计</span><span>占比</span></div>' +
           pr.map(function (p) {
             return '<div class="nup-row">' +
               '<span class="nup-name"><span class="npr-ico is-' + esc(p.kind) + '">' +
                 netIcon(p.kind) + '</span>' + esc(p.name) + '</span>' +
               '<span class="mono">↓ ' + esc(fmtBytes(p.down)) + '</span>' +
               '<span class="mono">↑ ' + esc(fmtBytes(p.up)) + '</span>' +
               '<span class="mono">' + esc(fmtBytes(p.all)) + '</span>' +
               '<span>' + Math.round((p.share || 0) * 100) + '%</span>' +
             '</div>';
           }).join(''))
        : '<div class="empty">所选范围内没有进程用量</div>';
    }
  }

  function loadNetLight() {
    return Promise.all([
      settle(api('api/net/status'), 'net/status'),
      settle(api('api/net/procs?limit=50'), 'net/procs'),
      settle(api('api/net/conns?tab=' + NET.tab + '&limit=400'), 'net/conns')
    ]).then(function (r) {
      if (r[0].ok) { renderNetBanner(r[0].data.data); renderNetFoot(r[0].data.data); }
      if (r[1].ok) renderNetProcs(r[1].data.data);
      if (r[2].ok) renderNetConns(r[2].data.data);
      else {
        var b = $('netConnBody');
        if (b) b.innerHTML = '<tr><td colspan="10" class="empty">连接明细读取失败：' +
          esc((r[2].err && r[2].err.message) || '未知原因') + '</td></tr>';
      }
    });
  }
  function loadNetUsage() {
    return settle(api('api/net/usage?rng=' + NET.rng + '&limit=12'), 'net/usage')
      .then(function (r) {
        if (r.ok) renderNetUsage(r.data.data);
        else {
          var box = $('netChart');
          if (box) box.innerHTML = '<div class="empty">流量用量读取失败：' +
            esc((r.err && r.err.message) || '未知原因') + '</div>';
        }
      });
  }
  // 只在「连接与流量」页可见时轮询，切走即停，避免后台标签页空转
  function loadNet(force) {
    if (S.mainView !== 'net') return;
    var now = Date.now();
    if (force || now - NET.lastLight >= 2000) { NET.lastLight = now; loadNetLight(); }
    if (force || now - NET.lastHeavy >= 15000) { NET.lastHeavy = now; loadNetUsage(); }
  }
  function bindNet() {
    var tabs = $('netTabs');
    if (tabs) tabs.onclick = function (e) {
      var b = e.target;
      while (b && b !== tabs) {
        if (b.getAttribute && b.getAttribute('data-tab')) break;
        b = b.parentNode;
      }
      if (!b || !b.getAttribute || !b.getAttribute('data-tab')) return;
      NET.tab = b.getAttribute('data-tab');
      Array.prototype.forEach.call(tabs.querySelectorAll('button[data-tab]'), function (x) {
        x.classList.toggle('on', x === b);
      });
      loadNetLight();
    };
    var seg = $('netUsageSeg');
    if (seg) seg.onclick = function (e) {
      var b = e.target;
      while (b && b !== seg) {
        if (b.getAttribute && b.getAttribute('data-rng')) break;
        b = b.parentNode;
      }
      if (!b || !b.getAttribute || !b.getAttribute('data-rng')) return;
      NET.rng = b.getAttribute('data-rng');
      NET.pick = null;                 // 2.0.1：换范围后旧桶不存在，清掉选中
      Array.prototype.forEach.call(seg.querySelectorAll('button[data-rng]'), function (x) {
        x.classList.toggle('on', x === b);
      });
      NET.lastHeavy = 0;
      loadNetUsage();
    };
    bindNetPick();                     // 2.0.1：柱子点击 → 生长动画 + 流量信息
    var btn = $('netUsageProcBtn');
    if (btn) btn.onclick = function () {
      NET.procsOpen = !NET.procsOpen;
      var box = $('netUsageProcs');
      if (box) box.hidden = !NET.procsOpen;
      btn.textContent = NET.procsOpen ? '收起进程明细' : '进程明细';
    };
  }

  // ---- 2.0.1 · 所有切换栏的平滑滑动指示器（2026-12-11） ----
  // 诉求：tab 栏切换要有平滑动画（所有切换栏都加）。
  // 做法：每个切换栏注入一个绝对定位的 <i class="tab-glide">，跟随当前 .on 按钮的
  // 矩形做 transform / 宽高过渡；按钮自身的激活底色改为透明，由指示器承载。
  // 只有容器拿到 .has-glide 之后 CSS 才接管 —— JS 不可用或注入失败时，历史样式原样保留。
  var GLIDE_SPEC = [
    { id: 'mainTabs', sel: '.main-tab' },
    { id: 'rangeSeg', sel: 'button[data-r]' },
    { id: 'mapModeSeg', sel: 'button[data-mode]' },
    { id: 'trendLegend', sel: 'button[data-k]' },
    { id: 'netUsageSeg', sel: 'button[data-rng]' },
    { id: 'netTabs', sel: 'button[data-tab]' },
    { id: 'ordersTabs', sel: '.orders-tab', line: true }
  ];
  var glideBoxes = [];
  function glideSync(box, instant) {
    if (!box || !box.el || !box.g) return;
    var el = box.el, g = box.g, btn = null;
    var list = el.querySelectorAll(box.sel);
    for (var i = 0; i < list.length; i++) {
      if (list[i].classList.contains('on')) { btn = list[i]; break; }
    }
    // 主 tab 在「单页滚动」布局下是 display:none，量不到矩形就收起指示器
    if (!btn || !btn.offsetWidth || !btn.offsetHeight) { g.classList.remove('on'); return; }
    var x = btn.offsetLeft, y = btn.offsetTop, w = btn.offsetWidth, h = btn.offsetHeight;
    if (box.line) { y = y + h - 2; h = 2; }     // 提交单四区是下划线式
    if (instant) g.classList.add('instant');
    g.style.transform = 'translate(' + x + 'px,' + y + 'px)';
    g.style.width = w + 'px';
    g.style.height = h + 'px';
    g.classList.add('on');
    if (instant) {
      // 首帧不带过渡，避免从 (0,0) 滑过来
      setTimeout(function () { g.classList.remove('instant'); }, 40);
    }
  }
  function glideSyncAll(instant) {
    for (var i = 0; i < glideBoxes.length; i++) glideSync(glideBoxes[i], instant);
  }
  function initTabGlide() {
    if (!document.createElement) return;
    GLIDE_SPEC.forEach(function (sp) {
      var el = $(sp.id);
      if (!el || !el.querySelectorAll) return;
      if (el.querySelector('.tab-glide')) return;         // 幂等
      var g = document.createElement('i');
      g.className = 'tab-glide';
      g.setAttribute('aria-hidden', 'true');
      el.insertBefore(g, el.firstChild);
      el.classList.add('has-glide');
      var box = { el: el, g: g, sel: sp.sel, line: !!sp.line };
      glideBoxes.push(box);
      // 点击后 .on 立即变化，下一帧再量一次矩形（等布局稳定）
      el.addEventListener('click', function () {
        requestAnimationFrame(function () { glideSync(box, false); });
        setTimeout(function () { glideSync(box, false); }, 60);
      });
      // 程序化改 .on（setMapMode / applyUiPref / renderOrders / 计数角标变宽）也跟一次
      try {
        var mo = new MutationObserver(function (muts) {
          for (var k = 0; k < muts.length; k++) {
            if (muts[k].target === g) continue;         // 指示器自身的样式变更不回流
            glideSync(box, false);
            break;
          }
        });
        mo.observe(el, { attributes: true, subtree: true, childList: true, characterData: true });
      } catch (e) {}
    });
    glideSyncAll(true);
    window.addEventListener('resize', function () { glideSyncAll(false); });
    // 布局切换（Tab 分布 / 单页滚动）会改主 tab 的可见性
    var bl = $('btnLayout');
    if (bl) bl.addEventListener('click', function () {
      setTimeout(function () { glideSyncAll(false); }, 60);
    });
  }

  function bind() {
    // 2.0：world / cn 画布的点击与悬停由 map/energy.js 的 EnergyLayer 接管，
    // 事件在 energyLayer() 首次创建时挂载（bindEnergyEvents），这里不再单独绑定。
    bindMapMode();
    // 1.0.12：设置 / 画像抽屉与放大面板都是模态，滚轮不能穿透去缩放底下的地图，
    // 所以注册在 window 捕获阶段且早于地图 SDK，配合 passive:false 才能 preventDefault；
    // stopImmediatePropagation 同时挡住 SDK 挂在 window/document 上的滚轮手势。
    // 1.1.5：改用父链遍历，不再依赖 Element.closest —— 部分内嵌 WebView 不支持
    // closest 时会走到 preventDefault，把浮层内部滚轮也一起吞掉（界面无法滑动）。
    // 1.1.6：浮层外部（地图 / 遮罩 / 主内容）的滚轮不再「吞掉就完事」。鼠标停在
    // 左侧地图上滚轮时，设置界面应该照样往下滚；这里把滚轮量重定向到浮层内
    // 可滚动容器，滚轮依然可用，地图与页面仍旧不动。
    function inOverlayScroll(t) {
      while (t && t !== document.body && t !== document.documentElement) {
        if (t.classList && (t.classList.contains('drawer') ||
            t.classList.contains('zoom-card'))) return true;
        t = t.parentNode;
      }
      return false;
    }
    // 选滚动容器：放大面板按鼠标水平位置选左列表 / 右详情，抽屉取当前打开的那一个
    // .drawer-body；选中的容器压根不可滚时才回退到另一个，不做「滚到底连锁」。
    function overlayScrollCandidates(e) {
      if ($('zoomMask').classList.contains('on')) {
        var r = $('cardZoom').getBoundingClientRect();
        var right = e.clientX >= r.left + r.width / 2;
        return right ? [$('zoomDetail'), $('zoomList')]
                     : [$('zoomList'), $('zoomDetail')];
      }
      var d = document.querySelector('.drawer.on .drawer-body');
      return d ? [d] : [];
    }
    function redirectWheel(e) {
      var unit = e.deltaY;
      if (!unit) return;
      var list = overlayScrollCandidates(e);
      for (var i = 0; i < list.length; i++) {
        var el = list[i];
        if (!el || el.scrollHeight - el.clientHeight <= 1) continue;
        var d = e.deltaMode === 1 ? unit * 16 :
                e.deltaMode === 2 ? unit * el.clientHeight : unit;
        el.scrollTop += d;   // 交给浏览器钳制边界，滚动条 / 惯性表现与原生一致
        return;
      }
    }
    window.addEventListener('wheel', function (e) {
      if (!drawerOpen()) return;
      // 浮层内部保留浏览器原生滚动（触控板惯性、滚动条拖动都不受影响）
      if (inOverlayScroll(e.target)) return;
      redirectWheel(e);
      e.preventDefault();
      e.stopImmediatePropagation();
    }, { passive: false, capture: true });
    renderHeatLegends();
    renderGeoLegend();
    // 1.1.3：点卡片头部 / 展开按钮放大；点卡片内任一条目放大并直接下钻到该条目详情
    // 2.0.1：五卡已改成「只显示标题的小卡片」，条目列表不再直接展示，
    //        所以整张卡片任意位置都能点开（列表在放大面板里才渲染）。
    $('webCards').onclick = function (e) {
      var card = e.target.closest('.mini-card[data-dim]');
      if (!card) return;
      var dim = card.getAttribute('data-dim');
      var row = e.target.closest('.mini-row[data-name]');
      if (row) { openCardZoom(dim, card, row.getAttribute('data-name')); return; }
      openCardZoom(dim, card, '');
    };
    $('zoomList').onclick = function (e) {
      var el = e.target.closest('.zoom-row[data-name]');
      if (el && S.zoomDim) openZoomItem(S.zoomDim, el.getAttribute('data-name'));
    };
    // 点来源 IP 收起放大面板后复用已有的「IP 来源画像」抽屉，字段与表格行完全一致
    $('zoomDetail').onclick = function (e) {
      var el = e.target.closest('.zoom-ip[data-ip]');
      if (!el) return;
      var ip = el.getAttribute('data-ip');
      closeCardZoom(false, function () { openDetail(ip); });
    };
    $('zoomClose').onclick = function () { closeCardZoom(false); };
    $('zoomMask').onclick = function () { closeCardZoom(false); };
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      // 1.1.24：写标注窗口在最上层，ESC 先收它，画像抽屉仍留在画面里
      if ($('noteMask').classList.contains('on')) { closeNoteDialog(); return; }
      // 1.1.19：二维码灯箱在最上层，ESC 先收它，关于页仍留在画面里
      if ($('sponsorMask').classList.contains('on')) { closeSponsor(); return; }
      // 2.0.1：公众号二维码灯箱同理
      if ($('wechatMask').classList.contains('on')) { closeWechat(); return; }
      // 1.1.28：密钥授权浮层打开时，ESC 先收浮层，提交单仍留在画面里
      if ($('ordersMask').classList.contains('on') && keyauthIsOpen()) { keyauthClose(); return; }
      if ($('ordersMask').classList.contains('on')) { closeOrders(); return; }
      if ($('aboutMask').classList.contains('on')) { closeAbout(); return; }
      if (S.zoomOn) { closeCardZoom(false); return; }
      if ($('mask').classList.contains('on')) closeDrawers();
    });
    // 1.1.2：排名条目下钻 —— 原地域分布右侧列表的功能，合并到下方双榜上
    ['rankCn', 'rankOs'].forEach(function (id) {
      $(id).onclick = function (e) {
        var el = e.target.closest('.rank-row[data-region]');
        if (el) openRegionProfile(el.getAttribute('data-region'),
                                  el.getAttribute('data-scope'));
      };
    });
    $('rangeSeg').onclick = function (e) {
      var b = e.target.closest('button[data-r]'); if (!b) return;
      S.range = b.getAttribute('data-r'); S.page = 1;
      Array.prototype.forEach.call(this.querySelectorAll('button'), function (x) { x.classList.remove('on'); });
      b.classList.add('on'); writeUiPref({ range: S.range }); loadAll();
    };
    $('trendLegend').onclick = function (e) {
      var b = e.target.closest('button[data-k]'); if (!b) return;
      S.trendKey = b.getAttribute('data-k');
      Array.prototype.forEach.call(this.querySelectorAll('button'), function (x) { x.classList.remove('on'); });
      b.classList.add('on'); writeUiPref({ trend: S.trendKey });
      api('api/trend?rng=' + S.range).then(function (r) { renderTrend(r.data); });
    };
    $('btnRefresh').onclick = function () {
      S.heavySig = ''; S.lightSig = '';
      loadAll(); requestMapDraw(true);
    };
    $('btnSettings').onclick = function () {
      api('api/sources').then(function (r) { renderSettings(r.data); openDrawer('settingsDrawer'); });
    };
    $('btnAbout').onclick = openAbout;
    // 1.1.22：提交单按钮固定在「关于」左侧
    $('btnOrders').onclick = openOrders;
    $('ordersClose').onclick = closeOrders;
    $('ordersMask').onclick = function (e) { if (e.target === $('ordersMask')) closeOrders(); };
    $('btnCopyPrompt').onclick = copyOrderPrompt;
    $('btnOrdersClear').onclick = clearOrders;
    $('ordersList').onclick = function (e) {
      // 1.1.25：父链遍历找任意 data-oact（移出 / 待撤回 / 展开总结），不依赖 closest
      var t = e.target, b = null, box = $('ordersList');
      while (t && t !== box) {
        if (t.getAttribute && t.getAttribute('data-oact')) { b = t; break; }
        t = t.parentNode;
      }
      if (!b) return;
      var act = b.getAttribute('data-oact'), ip = b.getAttribute('data-ip');
      if (act === 'remove') removeFromOrders(ip);
      else if (act === 'revert') requestRevert(ip);
      else if (act === 'toggle-sum') toggleSummary(ip);
    };
    // 1.1.25：四个功能区切换（父链遍历，兼容内嵌 WebView）
    $('ordersTabs').onclick = function (e) {
      var t = e.target, b = null, box = this;
      while (t && t !== box) {
        if (t.getAttribute && t.getAttribute('data-otab') !== null) { b = t; break; }
        t = t.parentNode;
      }
      if (b) switchOrdersTab(b.getAttribute('data-otab'));
    };
    // 1.1.25：给 AI 单独提供的读取路径，一键复制
    $('btnCopyPath').onclick = function () {
      var pth = (S.orders && S.orders.path) || '/vol1/@appdata/ipsense/orders.json';
      var cmd = (TAB_DEF[S.ordersTab] || TAB_DEF.pending).cmd;
      copyTextRobust('读取路径：' + pth + '\n读取命令：' + cmd, function (ok) {
        toast(ok ? '读取路径已复制' : '复制未成功，请手动选取');
      });
    };
    ensureOrders();
    // 1.1.24：独立写标注窗口的事件。预设 chips 用父链遍历找 data-preset，
    // 不依赖 Element.closest，兼容内嵌 WebView。
    $('notePresets').onclick = function (e) {
      var t = e.target, b = null, box = this;
      while (t && t !== box) {
        if (t.getAttribute && t.getAttribute('data-preset') !== null) { b = t; break; }
        t = t.parentNode;
      }
      if (b) appendPreset(Number(b.getAttribute('data-preset')));
    };
    $('noteDialogSave').onclick = saveNoteFromDialog;
    $('noteDialogCancel').onclick = closeNoteDialog;
    $('noteClose').onclick = closeNoteDialog;
    $('noteMask').onclick = function (e) { if (e.target === this) closeNoteDialog(); };
    $('aboutClose').onclick = closeAbout;
    $('aboutMask').onclick = function (e) { if (e.target === this) closeAbout(); };
    $('btnSponsor').onclick = openSponsor;
    $('sponsorClose').onclick = closeSponsor;
    $('sponsorMask').onclick = function (e) {
      // 点遮罩空白处或图片外的舞台区域都收起；点二维码本身不收
      if (e.target === this || e.target.classList.contains('sponsor-stage')) closeSponsor();
    };
    // 2.0.2：我已打赏 → 二次确认 → 写标记后不再自动弹
    $('btnSponsorAck').onclick = askSponsorAck;
    $('btnSponsorAckYes').onclick = confirmSponsorAck;
    $('btnSponsorAckNo').onclick = resetSponsorAck;
    // 2.0.1：公众号二维码弹层，交互与投喂弹层完全一致
    $('btnWechat').onclick = openWechat;
    $('wechatClose').onclick = closeWechat;
    $('wechatMask').onclick = function (e) {
      if (e.target === this || e.target.classList.contains('sponsor-stage')) closeWechat();
    };
    // 1.1.20：改成事件委托，动态插入画像的「路径明细」行也能点击复制；
    // 关于弹窗里的群号 / GitHub 链接复用同一套 [data-copy]。
    document.addEventListener('click', function (e) {
      var el = e.target;
      var b = el && el.closest ? el.closest('[data-copy]') : null;
      if (!b) return;
      copyTextRobust(b.getAttribute('data-copy'), function (ok) {
        toast(ok ? '已复制' : '复制未成功，请手动选取');
      });
    });
    $('bannerAction').onclick = function () {
      if (this.getAttribute('data-act') === 'retry') {
        rebuildMap();
        toast('正在重试底图…');
      } else { $('btnSettings').click(); }
    };
    Array.prototype.forEach.call(document.querySelectorAll('[data-close]'), function (b) {
      b.onclick = closeDrawers;
    });
    $('mask').onclick = closeDrawers;
    ['fScope', 'fVerdict', 'fProto', 'fSource'].forEach(function (id) {
      $(id).onchange = function () {
        S.page = 1;
        writeUiPref({ fScope: $('fScope').value, fVerdict: $('fVerdict').value,
                      fProto: $('fProto').value, fSource: $('fSource').value });
        loadHeavy();
      };
    });
    // 1.1.15：实时访问事件监控范围（全部 / 境内 / 境外 / 内网 / 局域网设备）
    $('liveScope').onchange = function () {
      S.liveScope = this.value;
      writeUiPref({ live: S.liveScope });
      renderLive(S.live);
    };
    var qt = null;
    $('fQuery').oninput = function () {
      clearTimeout(qt); qt = setTimeout(function () { S.page = 1; loadHeavy(); }, 350);
    };
    $('recBody').onclick = function (e) {
      // 2.0.0：点「展开 / 收起」只切换折叠态，不打开画像
      var fb = e.target.closest ? e.target.closest('[data-fold]') : null;
      if (fb) {
        var i = fb.getAttribute('data-fold');
        if (S.recOpen[i]) delete S.recOpen[i]; else S.recOpen[i] = true;
        if (S.recData) renderRecords(S.recData);
        return;
      }
      var tr = e.target.closest('tr[data-ip]'); if (tr) openDetail(tr.getAttribute('data-ip'));
    };
    // 2.0.0：折叠同类开关（偏好持久化，关掉即回到逐行）
    var foldEl = $('fFold');
    if (foldEl) {
      foldEl.checked = S.recFold !== false;
      foldEl.onchange = function () {
        S.recFold = !!this.checked;
        S.recOpen = {};
        writeUiPref({ recFold: S.recFold });
        if (S.recData) renderRecords(S.recData);
      };
    }
    $('btnPrev').onclick = function () { if (S.page > 1) { S.page--; loadHeavy(); } };
    $('btnNext').onclick = function () { S.page++; loadHeavy(); };
    $('btnExport').onclick = exportCsv;
    window.addEventListener('resize', function () {
      if (S.tmapReady) {
        try {
          S.world.resize(); S.cn.resize();
          if (S.eng) { S.eng.resize(S.world); S.eng.resize(S.cn); }
        } catch (e) {}
      } else { S.bg = {}; requestMapDraw(true); }
      drawGeo();
    });
    $('trendSvg').addEventListener('mousemove', function (e) {
      var pts = this._pts || [], tip = $('chartTip');
      if (!pts.length) return;
      var rect = this.getBoundingClientRect();
      var rel = (e.clientX - rect.left) / rect.width;
      var i = Math.round(rel * (pts.length - 1));
      i = Math.max(0, Math.min(pts.length - 1, i));
      var p = pts[i];
      tip.style.display = 'block';
      tip.style.left = Math.min(rect.width - 130, e.clientX - rect.left + 10) + 'px';
      tip.style.top = (e.clientY - rect.top - 34) + 'px';
      tip.innerHTML = tm(p.t) + '<br>总量 ' + num(p.all) + ' · 境内 ' + num(p.cn) +
        '<br>境外 ' + num(p.overseas) + ' · 扫描 ' + num(p.scan);
    });
    $('trendSvg').addEventListener('mouseleave', function () { $('chartTip').style.display = 'none'; });
    applyUiPref();   // 1.1.18：恢复上次的筛选设定（必须在 loadAll 之前）
    initMainTabs();  // 2.0.0 B2：平级 tab / 布局切换 / 工具卡入口
    bindNet();       // 连接与流量：三张卡片的子 tab / 范围切换 / 进程明细
    initTabGlide();  // 2.0.1：所有切换栏的平滑滑动指示器（须在全部 .on 就位之后）
  }

  // ---- 启动 ----
  api('api/config').then(function (r) {
    S.cfg = r.data || {};
    S.mapConfigured = !!r.data.map_configured;
    S.mapProvider = r.data.map_provider || 'tencent';
    S.summary = r.data.summary || null;
    S.home = { lat: r.data.home_lat, lng: r.data.home_lng, label: r.data.home_label };
    applyCfg();
  }).catch(function () {}).then(function () {
    // 1.1.17：把版本带进运行时报错上下文，导出时能直接对照发版
    api('api/health').then(function (r) { S.version = r.version || ''; })
      .catch(function () {});
    bind();
    setMapState('off');
    initTMap('');
    // 2.0.2：每次打开软件自动弹「关于 + 打赏码」；点「我已打赏」并二次确认后不再自动弹。
    // 放在 bind() 之后，保证弹层事件已就绪；延迟到首帧之后，避免与加载遮罩抢焦点。
    setTimeout(autoShowAboutOnce, 400);
    // 2.0.0 B4：首帧加载遮罩在首轮数据 / 底图就绪后淡出，6 秒兜底防卡死
    loadAll().then(hideMapLoading).catch(hideMapLoading);
    setTimeout(hideMapLoading, 6000);
    // 1.1.11：尽早与飞牛桌面建立 penpal 桥（父窗口 connectToChild 只有 60s 握手窗口）。
    // 失败不报错，点击「选择文件夹」时会再试一次，仍失败则降级为应用内原生卡片。
    getBridge().catch(function () {});
    // 1.1.9：处理 fnOS 原生文件夹选择器的回跳（必须在 bind 之后，
    // 回调里会重新打开设置抽屉并绑定事件）。
    consumePickerCallback();
    // 单一 1 秒 ticker：间隔从配置实时读取，改设置后无需刷新页面；
    // 后台标签页暂停轮询，避免不可见时仍在重建地图。
    var lastLight = Date.now(), lastHeavy = Date.now();
    setInterval(function () {
      if (document.hidden) return;
      var now = Date.now();
      var li = Math.max(2, Number(S.cfg.map_refresh) || 3) * 1000;
      var hi = Math.max(5, Number(S.cfg.map_heavy_refresh) || 12) * 1000;
      if (now - lastLight >= li) { lastLight = now; loadLight(); }
      if (now - lastHeavy >= hi) { lastHeavy = now; loadHeavy(); }
      // 连接与流量页：2 秒取一次连接与进程，15 秒取一次用量（内部自判间隔）
      if (S.mainView === 'net') loadNet(false);
    }, 1000);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) { lastLight = lastHeavy = Date.now(); loadAll(); loadNet(true); }
    });
  });
})();

/* 12-17 治本：流量总量改由网卡计数累计，不再依赖 conntrack acct。 */
(function () {
  var hintId = "netUsageHint";
  function patch() {
    var el = document.getElementById(hintId);
    if (!el || el.__ipsenseIfaceHint) return;
    if (el.textContent.indexOf("连接跟踪表里的增量") < 0) return;
    el.__ipsenseIfaceHint = 1;
    var days = (el.textContent.match(/保留\s*\d+\s*天/) || [""])[0];
    el.textContent = "每根柱 = 按网卡收发字节累计（不依赖连接跟踪记账） · 进程明细仅在连接记账开启时可见 · " + days;
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { setTimeout(patch, 0); });
  } else { patch(); }
  var obs = new MutationObserver(function () { patch(); });
  obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
})();
