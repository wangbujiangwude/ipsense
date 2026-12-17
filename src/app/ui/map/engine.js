/* ============================================================================
 * ipsense · 地图模块 · 合规底图引擎适配
 * ----------------------------------------------------------------------------
 * 只内置腾讯 / 高德 / 百度 / 天地图四家（合规白名单）。
 * ⛔ 本文件不含任何有效密钥；KEY 全部由用户在「设置 → 地图」里自行填写，
 *    前端只把它拼进官方 SDK 的加载 URL。生产环境建议在各自控制台配置
 *    Referer / 域名白名单，商用应经后端代理。
 *
 * 2.0 起的架构变化（这是「动效层统一」带来的最大简化）：
 *   弧线、来源点、本机标记、气泡全部由 canvas 叠加层绘制，
 *   底图 SDK 只负责「画底图」和「经纬度 → 容器像素」两件事。
 *   于是这里不再需要 MultiPolyline / MultiMarker / 样式类 / 覆盖物事件，
 *   整套 TMap 兼容适配层（buildAdapter / GeoLayer / MapView）可以删掉。
 *   好处：四家引擎的差异面从「六件套 API」缩到「一个 project 函数」，
 *   以后加动效再也不用管某家 SDK 的折线图层怎么写。
 *
 * 应用内坐标恒为 GCJ-02，交给引擎前按各家要求转换。
 * ========================================================================== */
(function (root) {
  'use strict';

  var NS = root.IPSENSE_MAP = root.IPSENSE_MAP || {};

  /* ---- 坐标系转换 ---- */
  function gcjToBd(lat, lng) {
    var x = lng, y = lat;
    var z = Math.sqrt(x * x + y * y) + 0.00002 * Math.sin(y * Math.PI * 3000.0 / 180.0);
    var th = Math.atan2(y, x) + 0.000003 * Math.cos(x * Math.PI * 3000.0 / 180.0);
    return { lat: z * Math.sin(th) + 0.006, lng: z * Math.cos(th) + 0.0065 };
  }
  function _tLat(x, y) {
    var r = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
    r += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0;
    r += (20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin(y / 3.0 * Math.PI)) * 2.0 / 3.0;
    r += (160.0 * Math.sin(y / 12.0 * Math.PI) + 320 * Math.sin(y * Math.PI / 30.0)) * 2.0 / 3.0;
    return r;
  }
  function _tLon(x, y) {
    var r = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
    r += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0;
    r += (20.0 * Math.sin(x * Math.PI) + 40.0 * Math.sin(x / 3.0 * Math.PI)) * 2.0 / 3.0;
    r += (150.0 * Math.sin(x / 12.0 * Math.PI) + 300.0 * Math.sin(x / 30.0 * Math.PI)) * 2.0 / 3.0;
    return r;
  }
  /** GCJ-02 → CGCS2000 / WGS-84（天地图用） */
  function gcjToWgs(lat, lng) {
    var a = 6378245.0, ee = 0.00669342162296594323;
    var dLat = _tLat(lng - 105.0, lat - 35.0);
    var dLng = _tLon(lng - 105.0, lat - 35.0);
    var radLat = lat / 180.0 * Math.PI;
    var magic = Math.sin(radLat);
    magic = 1 - ee * magic * magic;
    var sq = Math.sqrt(magic);
    dLat = (dLat * 180.0) / ((a * (1 - ee)) / (magic * sq) * Math.PI);
    dLng = (dLng * 180.0) / (a / sq * Math.cos(radLat) * Math.PI);
    return { lat: lat - dLat, lng: lng - dLng };
  }

  function px(p) {
    if (!p) return null;
    return { x: p.getX ? p.getX() : p.x, y: p.getY ? p.getY() : p.y };
  }

  /* ---- 四家引擎：只声明官方 SDK 的调用形状 ---- */
  var ENGINES = {
    tmap: {
      ns: 'TMap', label: '腾讯地图 GL JS', coordSys: 'GCJ-02',
      coord: function (lat, lng) { return { lat: lat, lng: lng }; },
      ready: function () { return !!(root.TMap && typeof root.TMap.Map === 'function'); },
      create: function (el, lat, lng, zoom) {
        return new root.TMap.Map(el, { zoom: zoom, center: new root.TMap.LatLng(lat, lng) });
      },
      // GL JS 官方投影 projectToContainer(LatLng) -> Point
      project: function (m, lat, lng) {
        return px(m.projectToContainer(new root.TMap.LatLng(lat, lng)));
      },
      resize: function (m) { if (m && m.resize) m.resize(); },
      destroy: function (m) { if (m && m.destroy) m.destroy(); },
      setScrollable: function (m, on) {
        if (!m) return;
        if (on) { if (m.setZoomable) m.setZoomable(true); if (m.setScrollable) m.setScrollable(true); }
        else { if (m.setZoomable) m.setZoomable(false); if (m.setScrollable) m.setScrollable(false); }
      },
      // 卫星底图：只调官方 setBaseMap，不拉裸瓦片、不自绘边界；
      // 版权 / 审图号由官方底图承载，应用不隐藏、不裁剪。
      setBaseMap: function (m, mode) {
        if (!m || typeof m.setBaseMap !== 'function') return false;
        m.setBaseMap(mode === 'satellite'
          ? { type: 'satellite', features: ['base'] }
          : { type: 'vector' });
        return true;
      }
    },
    amap: {
      ns: 'AMap', label: '高德地图 JS API 2.0', coordSys: 'GCJ-02',
      coord: function (lat, lng) { return { lat: lat, lng: lng }; },
      ready: function () { return !!(root.AMap && typeof root.AMap.Map === 'function'); },
      create: function (el, lat, lng, zoom) {
        return new root.AMap.Map(el, { zoom: zoom, center: [lng, lat], viewMode: '2D', resizeEnable: true });
      },
      // lngLatToContainer([lng,lat]) -> Pixel
      project: function (m, lat, lng) { return px(m.lngLatToContainer([lng, lat])); },
      resize: function (m) { if (m && m.resize) m.resize(); },
      destroy: function (m) { if (m && m.destroy) m.destroy(); },
      setScrollable: function (m, on) {
        if (m && m.setStatus) m.setStatus({ zoomEnable: on, scrollWheel: on, doubleClickZoom: on });
      },
      setBaseMap: function () { return false; }
    },
    bmapgl: {
      ns: 'BMapGL', label: '百度地图 GL v1.0', coordSys: 'BD-09',
      coord: gcjToBd,
      ready: function () { return !!(root.BMapGL && typeof root.BMapGL.Map === 'function'); },
      create: function (el, lat, lng, zoom) {
        var c = gcjToBd(lat, lng);
        var m = new root.BMapGL.Map(el);
        m.centerAndZoom(new root.BMapGL.Point(c.lng, c.lat), zoom);
        return m;
      },
      // GCJ-02 -> BD-09 后 pointToPixel(Point) -> Pixel
      project: function (m, lat, lng) {
        var c = gcjToBd(lat, lng);
        return px(m.pointToPixel(new root.BMapGL.Point(c.lng, c.lat)));
      },
      resize: function (m) { try { if (m && m.resize) m.resize(); } catch (e) {} },
      destroy: function (m) {
        try { if (m && m.clearOverlays) m.clearOverlays(); } catch (e) {}
        try { if (m && m.destroy) m.destroy(); } catch (e) {}
      },
      setScrollable: function (m, on) {
        if (!m) return;
        if (on) { if (m.enableScrollWheelZoom) m.enableScrollWheelZoom(); }
        else if (m.disableScrollWheelZoom) m.disableScrollWheelZoom();
      },
      setBaseMap: function () { return false; }
    },
    tianditu: {
      ns: 'T', label: '天地图 4.0', coordSys: 'CGCS2000',
      coord: gcjToWgs,
      ready: function () { return !!(root.T && typeof root.T.Map === 'function'); },
      create: function (el, lat, lng, zoom) {
        var c = gcjToWgs(lat, lng);
        var m = new root.T.Map(el, { projection: 'EPSG:4326' });
        m.centerAndZoom(new root.T.LngLat(c.lng, c.lat), zoom);
        return m;
      },
      // GCJ-02 -> CGCS2000 后 lngLatToContainer(LngLat) -> Point
      project: function (m, lat, lng) {
        var c = gcjToWgs(lat, lng);
        return px(m.lngLatToContainer(new root.T.LngLat(c.lng, c.lat)));
      },
      resize: function (m) { try { if (m && m.checkResize) m.checkResize(); } catch (e) {} },
      destroy: function (m) { try { if (m && m.clearOverLays) m.clearOverLays(); } catch (e) {} },
      setScrollable: function (m, on) {
        if (!m) return;
        if (on) { if (m.enableScrollWheelZoom) m.enableScrollWheelZoom(); }
        else if (m.disableScrollWheelZoom) m.disableScrollWheelZoom();
      },
      setBaseMap: function () { return false; }
    }
  };

  NS.ENGINES = ENGINES;
  NS.engineOf = function (id) { return ENGINES[id] || ENGINES.tmap; };

  /* ---- 内置服务商元信息（设置界面用；不含任何密钥） ---- */
  NS.PROVIDERS = [
    { id: 'tencent', name: '腾讯地图 GL JS', engine: 'tmap',
      sdk: 'https://map.qq.com/api/gljs?v=1.exp&key={key}',
      apply_url: 'https://lbs.qq.com/dev/console/application/mine',
      apply_text: '腾讯位置服务控制台', coord: 'GCJ-02', key_label: 'key',
      key_placeholder: '请到腾讯位置服务开放平台申请自己的 key 并替换此占位符',
      note: '需勾选「WebGL JavaScript GL」产品，并配置 Referer 白名单。', builtin: true },
    { id: 'amap', name: '高德地图 JS API 2.0', engine: 'amap',
      sdk: 'https://webapi.amap.com/maps?v=2.0&key={key}',
      apply_url: 'https://console.amap.com/dev/key/app',
      apply_text: '高德开放平台控制台', coord: 'GCJ-02', key_label: 'key',
      key_placeholder: '请到高德开放平台申请自己的 key 并替换此占位符',
      note: '需创建「Web端 (JS API)」Key，并配置域名白名单。', builtin: true },
    { id: 'baidu', name: '百度地图 GL v1.0', engine: 'bmapgl',
      sdk: 'https://api.map.baidu.com/api?type=webgl&v=1.0&ak={key}&callback={callback}',
      apply_url: 'https://lbsyun.baidu.com/apiconsole/key',
      apply_text: '百度地图开放平台控制台', coord: 'BD-09（自动转换）', key_label: 'ak',
      key_placeholder: '请到百度地图开放平台申请自己的 ak 并替换此占位符',
      note: '需创建「浏览器端」AK 并配置 Referer 白名单；坐标自动由 GCJ-02 转 BD-09。', builtin: true },
    { id: 'tianditu', name: '天地图 4.0', engine: 'tianditu',
      sdk: 'https://api.tianditu.gov.cn/api?v=4.0&tk={key}',
      apply_url: 'https://console.tianditu.gov.cn/apikey',
      apply_text: '天地图开发平台', coord: 'CGCS2000 / EPSG:4326', key_label: 'tk',
      key_placeholder: '请到天地图开发平台申请自己的 tk 并替换此占位符',
      note: '需申请「浏览器端」key（tk）；底图瓦片由官方服务提供。', builtin: true }
  ];

  /** 拼 SDK 加载 URL。旧配置里可能残留写错点号的高德域名，这里统一纠正。 */
  NS.sdkUrl = function (provider, key, cb) {
    var u = String((provider && provider.sdk) || '');
    u = u.replace(/webapiamap\.com/gi, 'webapi.amap.com')
         .replace(/webapi\.amap\.com\.cn/gi, 'webapi.amap.com');
    u = u.replace(/\{key\}/g, encodeURIComponent(key || ''))
         .replace(/\{callback\}/g, cb || '');
    return u.replace(/([?&])callback=&/, '$1').replace(/[?&]callback=$/, '');
  };

  NS.urlHost = function (u) {
    var m = /^https?:\/\/([^/:?#]+)/i.exec(u || '');
    return m ? m[1] : '地图服务';
  };

  /**
   * 加载 SDK。成功回调不带参数；失败回调带「可执行的失败原因」。
   * 失败原因要能直接指导用户去控制台改什么，而不是只说「加载失败」。
   */
  NS.loadSdk = function (provider, key, done, fail) {
    var eng = NS.engineOf(provider.engine), cb = '__ipsenseMapReady__';
    var url = NS.sdkUrl(provider, key, cb), fired = false, tries = 0;
    function hint(kind) {
      var host = NS.urlHost(url);
      if (provider.engine === 'amap') {
        return kind === 'net'
          ? '高德 SDK 加载失败（' + host + '）：请确认能访问 webapi.amap.com，并检查浏览器扩展 / 路由器是否拦截了该域名。'
          : '高德 SDK 未就绪：KEY 无效、未绑定「Web 端 (JS API)」、域名白名单不含本站，或未配置安全密钥 jscode，都会让服务端返回纯文本而不创建 AMap。请到高德控制台核对以上四项后重试（正确域名为 ' + host + '）。';
      }
      return kind === 'net'
        ? 'SDK 加载失败：请确认能访问 ' + host
        : 'SDK 已下载但未就绪：请检查 KEY 与域名 / Referer 白名单，或确认浏览器扩展没有拦截 ' + host;
    }
    function once() { if (fired) return; fired = true; poll(); }
    function poll() {
      if (eng.ready()) { done(); return; }
      if (tries++ < 40) { setTimeout(poll, 100); return; }
      fail(hint('ready'));
    }
    if (eng.ready()) { done(); return; }
    var old = document.getElementById('tmapSdk');
    if (old && old.parentNode) old.parentNode.removeChild(old);
    var s = document.createElement('script');
    s.id = 'tmapSdk'; s.src = url; s.onload = once;
    s.onerror = function () { fail(hint('net')); };
    document.head.appendChild(s);
    if (provider.engine === 'bmapgl') { root[cb] = once; }
    setTimeout(function () { if (!fired && !eng.ready()) fail(hint('ready')); }, 12000);
  };

  /**
   * 经度归一化到 SDK 接受的 [-180,180]。
   * ★ 各家 SDK 的 LatLng 都拒绝越界经度 —— 实测腾讯 GL JS 直接抛
   *   「参数错误：LatLng.lng 取值应在 [-180, 180] 区间内」。
   *   越界经度一旦抛错，调用方就会静默回退到等距圆柱投影（与底图完全不同的
   *   坐标系），点线会飞到海面上 —— 12-10 真机「错位 / 折返」的根因。
   *   用 while 逐圈收敛而不是取模：跨世界副本的相邻采样点由调用方按屏幕距离断开，
   *   这里只负责把值收进合法区间。
   */
  function normLng(x) {
    x = Number(x) || 0;
    if (x >= -180 && x <= 180) return x;
    while (x > 180) x -= 360;
    while (x < -180) x += 360;
    return x;
  }
  NS.normLng = normLng;

  /**
   * 生成一个「经纬度 → 容器像素」的投影函数，交给 canvas 叠加层用。
   * 底图没就绪 / 投影不可用时返回 null，调用方应回退到等距投影。
   */
  NS.projectorFor = function (provider, map) {
    var eng = NS.engineOf(provider.engine);
    if (!map || !eng.project) return null;
    return function (lat, lng) {
      try {
        lng = normLng(lng);          // ★ 先收进 [-180,180]，否则 SDK 直接抛参数错误
        var p = eng.project(map, lat, lng);
        return (p && isFinite(p.x) && isFinite(p.y)) ? [p.x, p.y] : null;
      } catch (e) { return null; }
    };
  };

  NS.gcjToBd = gcjToBd;
  NS.gcjToWgs = gcjToWgs;

})(window);
