# -*- coding: utf-8 -*-
"""把主包 src/app/ui 同步到 openwrt/fullport/ui，并套用 OpenWrt 单独适配补丁。

为什么需要脚本而不是直接 cp：
  主包 app.js / index.html / style.css 有 fnOS 专属通道（penpal 桌面桥、/app-auth 授权页、
  picker-cb.html 回调页、fnOS 专有数据源开关、/vol1 路径），OpenWrt 上全部不存在，
  原样复用必然 404 或读不存在的日志。所以同步 = 以主包为基底 + 打 OpenWrt 适配补丁。

补丁清单（每条都必须命中，命中数不对就报错，绝不静默产出半成品）：
  1. SRC_NAME 增加 owrt_* 来源名
  2. legacyCopy 注释去 fnOS 化
  3. PICK 常量区增加 OWRT_DIRS_API
  4. fnosPickFolder / openPickerCard / watchPicker / consumePickerCallback 整块替换为
     应用内自绘目录浏览器（/api/dirs）
  5. summaryServiceHtml 文案与按钮改 OpenWrt 口径
  6. bindSummary 绑 owrtPickFolder
  7. 数据来源设置面板换成 owrt_* 开关
  8. 地图 Referer 提示端口 5666 → 8097
  9. filter_self_web 文案 + 数据源状态行改 owrt_mode
 10. btnCopyPath 默认路径改 /etc/ipsense/data-full
 11. 启动段不预热 penpal 桥
 12. index.html：来源下拉；关于页数据源描述（12-11 起改为断言式校验，见 patch_index_html）
 13. style.css 末尾追加 odp-* 目录浏览器样式

用法：
  python openwrt/sync_ui_from_main.py           # 生成到 openwrt/fullport/ui
  python openwrt/sync_ui_from_main.py --check   # 只校验补丁可命中，不写文件
"""
import hashlib
import io
import json
import pathlib
import re
import sys
import time

ROOT = pathlib.Path(__file__).resolve().parent.parent
MAIN_UI = ROOT / "src" / "app" / "ui"
OW_UI = ROOT / "openwrt" / "fullport" / "ui"
REPORT = ROOT / "build" / "_openwrt_ui_sync.json"

CHECK_ONLY = "--check" in sys.argv[1:]


class PatchError(SystemExit):
    pass


def apply_patch(src, old, new, name, count=1):
    """把 old 替换成 new。命中次数不等于 count 就报错。"""
    n = src.count(old)
    if n != count:
        raise PatchError("补丁 %s 命中 %d 次（期望 %d）" % (name, n, count))
    return src.replace(old, new, count)


def patch_app_js(s):
    # ---- 1. SRC_NAME ----
    s = apply_patch(s, """  var SRC_NAME = {
    local_auth: '本机 SSH', local_web: '本机 Web', local_kern: '内核日志',
    router_syslog: '路由器 syslog', router_file: '路由器文件', knock: '端口敲门',
    knock_app: '敲门网关',
    fnos_audit: 'fnOS 审计',
    lucky_web: 'Lucky 反代', lucky_sys: 'Lucky 系统'
  };""", """  var SRC_NAME = {
    owrt_conntrack: '连接跟踪', owrt_auth: 'SSH 认证', owrt_dhcp: 'DHCP',
    owrt_dns: 'DNS 查询', owrt_kernel: '内核 / 防火墙', owrt_wifi: 'WiFi 关联',
    owrt_net: '网络接口', owrt_web: 'Web 访问', owrt_samba: 'Samba 局域网',
    router_syslog: '路由器 syslog', router_file: '路由器文件',
    local_auth: '本机 SSH', local_web: '本机 Web', local_kern: '内核日志',
    knock: '端口敲门', knock_app: '敲门网关', fnos_audit: '设备登录审计',
    lucky_web: 'Lucky 反代', lucky_sys: 'Lucky 系统'
  };""", "SRC_NAME")

    # ---- 2. legacyCopy 注释 ----
    s = apply_patch(s,
                    "  // fnOS 内嵌 WebView / 页面未聚焦时 navigator.clipboard.writeText 会被拒绝，",
                    "  // 独立浏览器 / 页面未聚焦时 navigator.clipboard.writeText 会被拒绝，",
                    "legacyCopy 注释")

    # ---- 3. PICK 常量区 ----
    s = apply_patch(s,
                    "  var PICK_CARD_TITLE = '选择汇总日志保存位置';\n",
                    "  var PICK_CARD_TITLE = '选择汇总日志保存位置';\n"
                    "  // OpenWrt 单独适配：目录浏览器后端路由。飞牛版用 /app-auth/pick-file，\n"
                    "  // OpenWrt 网关没有该路由，fullport/ui 也没有 picker-cb.html —— 原样复用必然 404。\n"
                    "  var OWRT_DIRS_API = 'api/dirs';\n",
                    "OWRT_DIRS_API")

    # ---- 4. 目录选择器整块替换 ----
    # 主包区间：从 finishBridge 结尾的「NAS 绝对路径」到 saveSummaryDir 之前。
    # ⚠ 顺序敏感：finishBridge 文案补丁会把文本缩短 3 字符（「 NAS 」→「设备」），
    #   所以必须先打这条补丁、再用 index() 定位切片边界，否则 s[end:] 会切掉
    #   "  function saveSummaryDir" 的前 3 个字符（"  f"）造成语法错误。
    s = apply_patch(s,
                    "    toast('选择失败：' + (pickErrMsg(r) || '没有拿到目录路径') +\n"
                    "          '，可手动填写 NAS 绝对路径');\n",
                    "    toast('选择失败：' + (pickErrMsg(r) || '没有拿到目录路径') +\n"
                    "          '，可手动填写设备绝对路径');\n",
                    "finishBridge 文案")
    start = s.index("  function fnosPickFolder() {")
    end = s.index("  function saveSummaryDir(dir) {")
    if start >= end:
        raise PatchError("目录选择器区间异常")

    picker = '''  // ===================================================================
  // OpenWrt 单独适配：应用内目录选择器（替代 fnOS /app-auth/pick-file）
  // -------------------------------------------------------------------
  // 飞牛版目录树由桌面壳渲染，OpenWrt 是独立 TCP 顶层页面，没有父窗口、
  // 没有 /app-auth 路由、也没有 picker-cb.html，原样复用必然 404。
  // 这里改为「前端自绘卡片 + 后端 /api/dirs 只读列举」：
  //   · 只列目录，不列文件、不读内容；
  //   · 路径先过后端白名单 + realpath 复核，不跟随越界软链；
  //   · 新建文件夹只在允许的数据目录内 mkdir；
  //   · 最终保存仍走 saveSummaryDir -> /api/summary/validate 四层校验。
  // 红线：只观测、不封禁、不改防火墙、不自动处置，不碰任何系统目录。
  // ===================================================================
  var ODP = { current: '', parent: '', writable: false, roots: [], busy: false };

  function owrtPickFolder() {
    closePickerCard(false);
    var mask = document.createElement('div');
    mask.className = 'pick-mask'; mask.id = 'pickMask';
    mask.innerHTML =
      '<div class="pick-card" id="pickCard" role="dialog" aria-modal="true">' +
        '<div class="pick-card-head"><b>' + esc(PICK_CARD_TITLE) + '</b>' +
          '<button class="pick-x" type="button" id="pickClose" aria-label="关闭">×</button>' +
        '</div>' +
        '<div class="pick-card-body odp-body">' +
          '<div class="odp-top">' +
            '<button class="btn sm" type="button" id="odpUp">↑ 上级</button>' +
            '<input type="text" id="odpPath" class="odp-path" readonly value="">' +
            '<button class="btn sm" type="button" id="odpDefault">推荐目录</button>' +
          '</div>' +
          '<div class="odp-main">' +
            '<div class="odp-roots" id="odpRoots"></div>' +
            '<div class="odp-list" id="odpList"></div>' +
          '</div>' +
          '<div class="odp-new">' +
            '<input type="text" id="odpNewName" maxlength="64" ' +
              'placeholder="新建文件夹名称（字母 / 数字 / . _ -）">' +
            '<button class="btn sm" type="button" id="odpCreate">新建文件夹</button>' +
          '</div>' +
          '<div class="odp-status" id="odpStatus"></div>' +
        '</div>' +
        '<div class="pick-card-foot odp-foot">' +
          '<span>OpenWrt 应用内目录浏览器 · 只读写允许的数据目录</span>' +
          '<span style="margin-left:auto;display:flex;gap:8px">' +
            '<button class="btn sm" type="button" id="odpCancel">取消</button>' +
            '<button class="btn primary sm" type="button" id="odpChoose">使用当前目录</button>' +
          '</span>' +
        '</div>' +
      '</div>';
    document.body.appendChild(mask);
    try { window.__ipsensePickerOpen = { via: 'owrt-modal', api: OWRT_DIRS_API }; }
    catch (e0) {}
    $('pickClose').onclick = function () { closePickerCard(true); };
    $('odpCancel').onclick = function () { closePickerCard(true); };
    mask.onclick = function (e) { if (e.target === mask) closePickerCard(true); };
    document.addEventListener('keydown', pickerKeyHandler);
    $('odpUp').onclick = function () { if (ODP.parent) odpLoad(ODP.parent); };
    $('odpDefault').onclick = function () { odpLoad(''); };
    $('odpCreate').onclick = odpCreate;
    $('odpChoose').onclick = function () {
      if (!ODP.current) { toast('请先进入一个目录'); return; }
      closePickerCard(false);
      saveSummaryDir(ODP.current);
      setTimeout(renderSummaryStatus, 900);
    };
    $('odpNewName').onkeydown = function (e) {
      if (e.key === 'Enter') { e.preventDefault(); odpCreate(); }
    };
    odpLoad(currentSummaryDir() || '');
  }

  // 兼容旧入口 / 离线预览探针：OpenWrt 上一律走自绘目录浏览器。
  function fnosPickFolder() { return owrtPickFolder(); }
  function openPickerCard(reason) {
    try { window.__ipsensePickerOpen = { via: 'owrt-modal', reason: reason || '' }; }
    catch (e0) {}
    return owrtPickFolder();
  }
  function pickerKeyHandler(e) {
    if (e.key === 'Escape') closePickerCard(true);
  }
  function closePickerCard(byUser) {
    var mask = $('pickMask');
    if (mask && mask.parentNode) mask.parentNode.removeChild(mask);
    document.removeEventListener('keydown', pickerKeyHandler);
    pickerWatcher = null;
    if (byUser) toast('已取消选择');
  }

  function odpStatus(msg, bad) {
    var el = $('odpStatus'); if (!el) return;
    el.textContent = msg || '';
    el.className = 'odp-status' + (bad ? ' bad' : '');
  }

  function odpLoad(path) {
    if (ODP.busy) return;
    ODP.busy = true;
    odpStatus('正在读取目录…');
    api(OWRT_DIRS_API + '?path=' + encodeURIComponent(path || '')).then(function (r) {
      ODP.busy = false;
      if (!r || !r.ok) {
        odpStatus('读取失败：' + ((r && r.reason) || '未知原因'), true);
        return;
      }
      ODP.current = r.path || '';
      ODP.parent = r.parent || '';
      ODP.writable = !!r.writable;
      ODP.roots = r.roots || [];
      var pi = $('odpPath'); if (pi) pi.value = ODP.current;
      var up = $('odpUp'); if (up) up.disabled = !ODP.parent;
      var roots = $('odpRoots');
      if (roots) {
        roots.innerHTML = '<div class="odp-roots-title">快捷位置</div>' +
          (ODP.roots.length ? ODP.roots.map(function (x) {
            return '<button class="odp-root' + (x === ODP.current ? ' on' : '') +
              '" type="button" data-p="' + esc(x) + '">' + esc(x) + '</button>';
          }).join('') : '<div class="odp-empty">（暂无可用根目录）</div>');
        Array.prototype.forEach.call(roots.querySelectorAll('.odp-root'), function (b) {
          b.onclick = function () { odpLoad(b.getAttribute('data-p')); };
        });
      }
      var list = $('odpList');
      if (list) {
        if (!r.entries || !r.entries.length) {
          list.innerHTML = '<div class="odp-empty">此目录下没有可选的子目录</div>';
        } else {
          list.innerHTML = r.entries.map(function (x) {
            return '<button class="odp-item' + (x.writable ? '' : ' ro') +
              '" type="button" data-p="' + esc(x.path) + '">' +
              '<span class="odp-folder">▸</span><span>' + esc(x.name) + '</span>' +
              (x.writable ? '' : '<span class="odp-tag">只读</span>') + '</button>';
          }).join('');
          Array.prototype.forEach.call(list.querySelectorAll('.odp-item'), function (b) {
            b.onclick = function () { odpLoad(b.getAttribute('data-p')); };
          });
        }
      }
      odpStatus(r.path ? ('当前目录：' + r.path +
                          (r.writable ? ' · 可写 ✓' : ' · 不可写')) : '', !r.writable);
      if (r.truncated) {
        odpStatus('目录项过多，只显示前 ' + (r.entries || []).length + ' 个', true);
      }
    }).catch(function (e) {
      ODP.busy = false;
      odpStatus('读取失败：' + e.message, true);
    });
  }

  function odpCreate() {
    var el = $('odpNewName');
    var name = el ? String(el.value || '').trim() : '';
    if (!name) { odpStatus('请先填写文件夹名称', true); return; }
    if (!ODP.current) { odpStatus('请先进入一个目录', true); return; }
    api(OWRT_DIRS_API + '/create', 'POST',
        { path: ODP.current, name: name }).then(function (r) {
      if (!r || !r.ok) {
        odpStatus('新建失败：' + ((r && r.reason) || '未知原因'), true); return;
      }
      if (el) el.value = '';
      odpLoad(r.path || ODP.current);
      odpStatus('已新建：' + (r.path || name));
    }).catch(function (e) { odpStatus('新建失败：' + e.message, true); });
  }
'''
    s = s[:start] + picker + s[end:]

    # ---- 4b. consumePickerCallback → 空实现 ----
    cb_start = s.index("  function consumePickerCallback() {")
    cb_end = s.index("  function summaryRangeOptions() {")
    if cb_start >= cb_end:
        raise PatchError("consumePickerCallback 区间异常")
    s = (s[:cb_start] +
         "  // OpenWrt 单独适配：飞牛 /app-auth 授权页的整页回跳在 OpenWrt 不存在。\n"
         "  // 保留同名空实现以兼容历史链接与启动调用，不做 postMessage / sessionStorage。\n"
         "  function consumePickerCallback() { return false; }\n\n" +
         s[cb_end:])

    # ---- 5. summaryServiceHtml ----
    s = apply_patch(s,
                    "      '<button class=\"btn primary sm\" type=\"button\" id=\"btnPickFolder\">选择文件夹（飞牛原生）</button>' +",
                    "      '<button class=\"btn primary sm\" type=\"button\" id=\"btnPickFolder\">浏览目录</button>' +",
                    "btnPickFolder 文案")
    s = apply_patch(s,
                    "      '<div class=\"field\"><label>手动填写 NAS 绝对路径（兜底）</label>' +\n"
                    "      '<input type=\"text\" data-k=\"summary_dir\" id=\"cfgSummaryDir\" value=\"' + esc(d) +\n"
                    "      '\" placeholder=\"/vol1/1000/…\"></div>' +",
                    "      '<div class=\"field\"><label>手动填写设备绝对路径（兜底）</label>' +\n"
                    "      '<input type=\"text\" data-k=\"summary_dir\" id=\"cfgSummaryDir\" value=\"' + esc(d) +\n"
                    "      '\" placeholder=\"/etc/ipsense/data-full/summaries\"></div>' +",
                    "summary_dir 手填兜底")
    old_hint = """      '<p class="hint">点「选择文件夹」会在 <b>当前应用窗口内</b>弹出飞牛原生文件夹选择卡片' +
      '（我的文件 / 他人共享 / 我的收藏 + 目录树 + 新建文件夹 + 取消 / 选择），' +
      '由飞牛桌面直接渲染，<b>不新开浏览器窗口、当前页面不跳走</b>，选好后自动回填并保存。' +
      '桌面通道不可用时（例如独立浏览器直连）自动切换为应用内嵌的飞牛原生授权页，同样不新开窗口；' +
      '也可手动填写路径。只允许 /vol、/home、/mnt、/media 下的数据目录，' +
      '应用目录与系统目录会被拒绝；目录还要通过真实可写测试。</p>' +"""
    new_hint = """      '<p class="hint">点「浏览目录」会在 <b>当前应用窗口内</b>打开 OpenWrt 目录浏览器' +
      '（快捷位置 + 目录列表 + 上级 / 新建文件夹 + 使用当前目录），' +
      '由应用自身渲染，<b>不依赖飞牛桌面、不新开窗口、当前页面不跳走</b>，选好后自动回填并保存。' +
      '未选择时默认写到应用自有数据目录 <code>' + esc('/etc/ipsense/data-full/summaries') + '</code>；' +
      '也可手动填写路径。只允许 /etc/ipsense、/overlay、/mnt、/media、/tmp/ipsense 下的数据目录，' +
      '系统目录会被拒绝；目录还要通过真实可写测试。</p>' +"""
    s = apply_patch(s, old_hint, new_hint, "summary 提示文案")

    # ---- 6. bindSummary ----
    s = apply_patch(s, "    $('btnPickFolder').onclick = fnosPickFolder;",
                    "    $('btnPickFolder').onclick = owrtPickFolder;",
                    "bindSummary 绑定")

    # ---- 7. 数据来源面板 ----
    old_pane = """      sw('source_local_auth', '本机日志 · SSH 认证', '/var/log/auth.log，需 root 读取') +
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
      ' · 局域网设备 ' + num(sources && sources.lan ? sources.lan.count : 0) + ' 条</p>' +"""
    new_pane = """      '<p class="hint">OpenWrt 版按目标机真实通道采集：连接跟踪、系统日志（logread）、ubus 与网卡计数器。' +
      'fnOS 专有的 auth.log / nginx combined / TRIMEVENT 在本机不存在，对应开关已移除。' +
      '只观测，不改防火墙、不改 dnsmasq 配置。</p>' +
      sw('owrt_conntrack', '连接跟踪 · /proc/net/nf_conntrack', '只读 IPv4 / IPv6 连接表，同一连接 5 分钟内只记一次') +
      sw('owrt_logread', '系统日志 · logread', '解析 dropbear / dnsmasq / kernel / hostapd / netifd 等事件') +
      sw('owrt_samba', 'Samba 局域网事件', 'nmbd / smbd 广播日志，默认关闭以免污染公网排名') +
      sw('owrt_ubus', 'ubus 结构化补充', '只读 system / network.interface / sysfs 计数器，不产生访问事件') +
      sw('source_router_syslog', '路由器日志 · Syslog 接收', 'UDP 监听，默认 5514，默认关闭') +
      fld('syslog_port', 'Syslog UDP 端口', 'number') +
      fld('inbox_dir', '路由器日志导入目录', 'text', '放入 .log / .txt 文件即自动解析；OpenWrt 默认 /etc/ipsense/inbox') +
      fld('owrt_web_log', 'Web 访问日志路径（可选）', 'text', '若设备上另有 combined 格式日志可填绝对路径；留空则不启用 Web 源。') +
      sw('lan_separate', '内网设备单独归类', '局域网访问不计入公网排名与地图，但仍保留在记录表') +
      '<p class="hint">数据源由 OpenWrt 采集适配层提供，配置保存后自动重载。' +
      ' · 局域网设备 ' + num(sources && sources.lan ? sources.lan.count : 0) + ' 条</p>' +"""
    s = apply_patch(s, old_pane, new_pane, "数据来源面板")

    # ---- 8. 地图 Referer 提示端口 ----
    s = apply_patch(s,
                    "      '（如 ' + esc(location.host || 'http://设备IP:5666') + '）；③ 浏览器或插件拦截了地图服务域名；' +",
                    "      '（如 ' + esc(location.host || 'http://设备IP:8097') + '）；③ 浏览器或插件拦截了地图服务域名；' +",
                    "地图 Referer 端口")

    # ---- 9. filter_self_web + 数据源状态行 ----
    s = apply_patch(s,
                    "      sw('filter_self_web', '过滤软件自身访问',\n"
                    "         '1.1.30：丢弃 /app/ipsense/ 页面与 API 轮询，避免污染访问统计') +",
                    "      sw('filter_self_web', '过滤软件自身访问',\n"
                    "         '1.1.30：丢弃应用自身页面与 API 轮询，避免污染访问统计') +",
                    "filter_self_web 文案")
    s = apply_patch(s,
                    "      '<p class=\"hint\">当前数据源状态：' +\n"
                    "      (sources && sources.syslog_ok ? 'Syslog 端口 ' + sources.syslog_port + ' 监听中' : 'Syslog 未监听') +\n"
                    "      ' · 端口敲门 ' + (sources && sources.knock_installed ? '已安装' : '未安装（预留）') +\n"
                    "      ' · 敲门网关 ' + (sources && sources.knock_app_enabled ? '已接入' : '未接入') + '</p>' + src +",
                    "      '<p class=\"hint\">当前数据源状态：' +\n"
                    "      (sources && sources.owrt_mode\n"
                    "        ? 'OpenWrt 采集适配层（只读：连接跟踪 / 系统日志 / ubus）'\n"
                    "        : (sources && sources.syslog_ok\n"
                    "          ? 'Syslog 端口 ' + sources.syslog_port + ' 监听中' : 'Syslog 未监听')) +\n"
                    "      ' · 局域网设备 ' + num(sources && sources.lan ? sources.lan.count : 0) + ' 条</p>' + src +",
                    "数据源状态行")

    # ---- 10. btnCopyPath ----
    s = apply_patch(s,
                    "      var pth = (S.orders && S.orders.path) || '/vol1/@appdata/ipsense/orders.json';",
                    "      var pth = (S.orders && S.orders.path) || '/etc/ipsense/data-full/orders.json';",
                    "btnCopyPath 默认路径")

    # ---- 11. 启动段不预热 penpal ----
    s = apply_patch(s,
                    "    // 1.1.11：尽早与飞牛桌面建立 penpal 桥（父窗口 connectToChild 只有 60s 握手窗口）。\n"
                    "    // 失败不报错，点击「选择文件夹」时会再试一次，仍失败则降级为应用内原生卡片。\n"
                    "    getBridge().catch(function () {});\n"
                    "    // 1.1.9：处理 fnOS 原生文件夹选择器的回跳（必须在 bind 之后，\n"
                    "    // 回调里会重新打开设置抽屉并绑定事件）。\n"
                    "    consumePickerCallback();\n",
                    "    // OpenWrt 单独适配：不预热飞牛桌面 penpal 桥（顶层窗口没有父壳，必然失败）。\n"
                    "    // 汇总日志目录改由应用内目录浏览器与推荐目录提供，无需任何桌面通道。\n"
                    "    // consumePickerCallback 保留空实现以兼容历史链接，这里仍调用一次做 no-op。\n"
                    "    consumePickerCallback();\n",
                    "启动段 penpal")

    return s


def patch_index_html(s):
    # ---- 12a. 来源下拉 ----
    old = ('          <select id="fSource"><option value="">全部来源</option>'
           '<option value="local_auth">本机 SSH</option><option value="local_web">本机 Web</option>'
           '<option value="fnos_audit">fnOS 审计</option>'
           '<option value="router_syslog">路由器 syslog</option>'
           '<option value="router_file">路由器文件</option>'
           '<option value="knock">端口敲门</option><option value="knock_app">敲门网关</option>'
           '<option value="lucky_web">Lucky 反代</option><option value="lucky_sys">Lucky 系统</option></select>')
    new = ('          <select id="fSource"><option value="">全部来源</option>'
           '<option value="owrt_conntrack">连接跟踪</option><option value="owrt_auth">SSH 认证</option>'
           '<option value="owrt_dhcp">DHCP</option><option value="owrt_dns">DNS 查询</option>'
           '<option value="owrt_kernel">内核 / 防火墙</option><option value="owrt_wifi">WiFi 关联</option>'
           '<option value="owrt_net">网络接口</option><option value="owrt_web">Web 访问</option>'
           '<option value="owrt_samba">Samba 局域网</option>'
           '<option value="router_syslog">路由器 syslog</option>'
           '<option value="router_file">路由器文件</option></select>')
    s = apply_patch(s, old, new, "fSource 下拉")

    # ---- 12b. 关于页数据源描述 ----
    # 12-11 上午主包把页脚 #footInfo 从 1500 字精简到 190 字，
    # 「· 数据源：本机日志 / fnOS 结构化审计 / … ·」那句已随之删除，
    # 原来的「替换成 OpenWrt 口径」补丁失去目标（命中 0 次）。
    # 补丁目的 = 关于页/页脚不出现 fnOS 专属数据源说法；主包删掉后该目的
    # 已自动满足，OpenWrt 侧同步后天然不含这句话。
    # 这里改为**断言式校验**（count 必须为 0），而不是放宽匹配：
    # 万一主包以后又写回这句，脚本立刻报错提醒补回替换补丁。
    _fnos_src = "· 数据源：本机日志 / fnOS 结构化审计 / SSH 轮转日志 / 路由器日志 / 端口敲门 ·"
    if s.count(_fnos_src) != 0:
        raise PatchError(
            "关于页数据源：主包又出现 fnOS 数据源描述（命中 %d 次），"
            "需要把这条替换补丁补回 patch_index_html" % s.count(_fnos_src))
    return s


ODP_CSS = """
/* ---- OpenWrt 应用内目录浏览器（odp-*） ---- */
.odp-body{display:flex;flex-direction:column;padding:14px 18px;gap:10px;background:#fff;color:#1f2733}
.odp-top{display:flex;gap:8px;align-items:center}
.odp-path{flex:1;min-width:0;padding:7px 10px;border:1px solid #d8dee8;border-radius:8px;background:#f7f9fc;color:#1f2733;font:13px/1.5 Consolas,Monaco,monospace}
.odp-main{flex:1 1 auto;min-height:0;display:flex;gap:12px}
.odp-roots{width:190px;flex:0 0 190px;border-right:1px solid #e6ebf2;padding-right:10px;overflow:auto}
.odp-roots-title{font-size:12px;color:#6b7686;margin:2px 0 8px}
.odp-root{display:block;width:100%;text-align:left;border:0;background:transparent;color:#2f6fed;padding:7px 8px;border-radius:7px;cursor:pointer;font:12px/1.4 Consolas,Monaco,monospace;word-break:break-all}
.odp-root:hover{background:#eef3ff}
.odp-root.on{background:#e3ecff;font-weight:600}
.odp-list{flex:1 1 auto;min-width:0;overflow:auto;border:1px solid #e6ebf2;border-radius:9px}
.odp-item{display:flex;align-items:center;gap:8px;width:100%;text-align:left;border:0;border-bottom:1px solid #f0f3f8;background:#fff;color:#1f2733;padding:9px 12px;cursor:pointer;font-size:13px}
.odp-item:hover{background:#f4f7fc}
.odp-item.ro{color:#8a93a3}
.odp-folder{color:#2f6fed}
.odp-tag{margin-left:auto;font-size:11px;color:#8a93a3}
.odp-empty{padding:18px;color:#8a93a3;font-size:13px}
.odp-new{display:flex;gap:8px}
.odp-new input{flex:1;min-width:0;padding:7px 10px;border:1px solid #d8dee8;border-radius:8px;font-size:13px}
.odp-status{min-height:20px;font-size:12px;color:#6b7686}
.odp-status.bad{color:#c0392b}
.odp-foot{gap:10px;color:#6b7686;font-size:12px}
@media(max-width:820px){.odp-roots{display:none}}
"""


def main():
    result = {"generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
              "check_only": CHECK_ONLY, "files": [], "patches": "见脚本 docstring"}

    app = (MAIN_UI / "app.js").read_text(encoding="utf-8")
    idx = (MAIN_UI / "index.html").read_text(encoding="utf-8")
    css = (MAIN_UI / "style.css").read_text(encoding="utf-8")

    app2 = patch_app_js(app)
    idx2 = patch_index_html(idx)
    css2 = css + ODP_CSS

    # 产出后必须仍含关键新代码（12-09/12-10 主包改动）
    must = {
        "app.js": ["globeArcAt", "GPULSE", "gEaseIn", "bindMapSync", "syncCanvas",
                   "function mapOn", "owrtPickFolder", "OWRT_DIRS_API", "odpLoad",
                   "owrt_conntrack: '连接跟踪'",
                   # 切片边界守卫：一旦偏移就会只剩 "unction saveSummaryDir"
                   "\n  function saveSummaryDir(dir) {"],
        "index.html": ["/*__MAP_JS__*/", 'data-mode="globe"', "owrt_conntrack"],
        "style.css": [".map-wrap.tmap-on", ".odp-body"],
    }
    for name, keys in must.items():
        src = {"app.js": app2, "index.html": idx2, "style.css": css2}[name]
        miss = [k for k in keys if k not in src]
        if miss:
            raise PatchError("%s 缺少关键标记: %s" % (name, miss))

    # OpenWrt 上绝不能残留的 fnOS 专属运行时依赖
    banned = ["location.origin + '/app-auth/pick-file", "getBridge().catch(function () {});",
              "back.pathname = base + '/picker-cb.html'", "watchPicker(state)"]
    for b in banned:
        if b in app2:
            raise PatchError("残留 fnOS 专属调用: %s" % b)

    for name, src, base in (("app.js", app2, app), ("index.html", idx2, idx),
                            ("style.css", css2, css)):
        result["files"].append({
            "name": name,
            "base_bytes": len(base.encode("utf-8")),
            "out_bytes": len(src.encode("utf-8")),
            "base_sha256": hashlib.sha256(base.encode("utf-8")).hexdigest()[:16],
            "out_sha256": hashlib.sha256(src.encode("utf-8")).hexdigest()[:16],
        })

    if CHECK_ONLY:
        print("CHECK OK：全部补丁可命中，产物关键标记齐备")
        print(json.dumps(result["files"], ensure_ascii=False, indent=2))
        return 0

    OW_UI.mkdir(parents=True, exist_ok=True)
    (OW_UI / "app.js").write_text(app2, encoding="utf-8", newline="\n")
    (OW_UI / "index.html").write_text(idx2, encoding="utf-8", newline="\n")
    (OW_UI / "style.css").write_text(css2, encoding="utf-8", newline="\n")

    # 地图模块 + 陆地署名：整目录复制（OpenWrt gateway 会按 MAP_FILES 内联）
    import shutil
    dst_map = OW_UI / "map"
    if dst_map.exists():
        shutil.rmtree(dst_map)
    shutil.copytree(MAIN_UI / "map", dst_map)
    shutil.copy2(MAIN_UI / "LAND_DATA_NOTICE.txt", OW_UI / "LAND_DATA_NOTICE.txt")
    # 图片目录整目录镜像：新增 wechat-qr.png / 动画图标等一并同步，不留旧残留
    src_img = MAIN_UI / "images"
    dst_img = OW_UI / "images"
    if src_img.is_dir():
        if dst_img.exists():
            shutil.rmtree(dst_img)
        shutil.copytree(src_img, dst_img)
        result["images"] = sorted(p.name for p in dst_img.iterdir() if p.is_file())

    result["map_files"] = sorted(p.name for p in dst_map.glob("*.js"))
    REPORT.parent.mkdir(parents=True, exist_ok=True)
    REPORT.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print("同步完成 → %s" % OW_UI)
    print(json.dumps(result["files"], ensure_ascii=False, indent=2))
    print("map/: %s" % ", ".join(result["map_files"]))
    print("WROTE %s" % REPORT)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
