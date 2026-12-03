# -*- coding: utf-8 -*-
"""OpenWrt 完整移植版「飞牛特性单独适配」专项自测（离线，不连真机）。

覆盖：
  A. 前端 404 链路已拆除 / 新目录浏览器已接上
  B. 后端路径白名单已是 OpenWrt 口径（/vol 已移除）
  C. 目录浏览器后端：只读列举、隐藏项、越界拒绝、受控新建
  D. gateway / settings / init.d / diag 的 OpenWrt 适配
  E. 主包零回归（src/app/ 的飞牛选择器与 /vol 口径原样保留）
  F. 红线（不封禁 / 不改防火墙 / 不代执行）

用法：python openwrt/scripts/selftest_owrt_adapter.py
输出：build/_owrt_adapter_selftest.json
"""
import io
import json
import os
import py_compile
import shutil
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
FP = os.path.join(ROOT, "openwrt", "fullport")
SERVER = os.path.join(FP, "server")
UI = os.path.join(FP, "ui")
MAIN_SERVER = os.path.join(ROOT, "src", "app", "server")
MAIN_UI = os.path.join(ROOT, "src", "app", "ui")
BUILD = os.path.join(ROOT, "build")

CHECKS = []


def check(name, cond, detail=""):
    CHECKS.append({"name": name, "ok": bool(cond), "detail": str(detail)[:300]})


def rd(path):
    with io.open(path, "r", encoding="utf-8", newline="") as f:
        return f.read()


APP = rd(os.path.join(UI, "app.js"))
CSS = rd(os.path.join(UI, "style.css"))
INDEX = rd(os.path.join(UI, "index.html"))
GW = rd(os.path.join(SERVER, "gateway.py"))
SETTINGS = rd(os.path.join(SERVER, "settings.py"))
SUMMARY = rd(os.path.join(SERVER, "summary.py"))
DIAG = rd(os.path.join(SERVER, "diag.py"))
INITD = rd(os.path.join(FP, "etc", "init.d", "ipsense-full"))
MAIN_SUMMARY = rd(os.path.join(MAIN_SERVER, "summary.py"))
MAIN_APP = rd(os.path.join(MAIN_UI, "app.js"))

# ---------------------------------------------------------------- A. 前端
check("A01 不再拼接 /app-auth/pick-file iframe URL",
      "var src = location.origin + '/app-auth/pick-file?'" not in APP)
check("A02 不再把 src 赋给 iframe", "fr.src = src" not in APP)
check("A03 不再拼接 picker-cb.html 回跳地址",
      "back.pathname = base + '/picker-cb.html'" not in APP)
check("A04 不再启动 watchPicker 5 分钟轮询", "watchPicker(state);" not in APP)
check("A05 启动不再预热飞牛 penpal 桥", "getBridge().catch(function () {});" not in APP)
check("A06 新增 owrtPickFolder 入口", "function owrtPickFolder()" in APP)
check("A07 新增 odpLoad / odpCreate / odpStatus",
      all(("function odpLoad(" in APP, "function odpCreate(" in APP,
           "function odpStatus(" in APP)))
check("A08 目录列举走 /api/dirs", "api(OWRT_DIRS_API + '?path='" in APP)
check("A09 新建目录走 POST /api/dirs/create",
      "api(OWRT_DIRS_API + '/create', 'POST'" in APP)
check("A10 按钮绑定改为 owrtPickFolder",
      "$('btnPickFolder').onclick = owrtPickFolder;" in APP)
check("A11 旧入口 fnosPickFolder 收敛为别名",
      "function fnosPickFolder() { return owrtPickFolder(); }" in APP)
check("A12 consumePickerCallback 为空实现",
      "function consumePickerCallback() { return false; }" in APP)
check("A13 closePickerCard 不再回调 watchPicker", "w.finish('cancel')" not in APP)
check("A14 按钮文案改「浏览目录」", "id=\"btnPickFolder\">浏览目录" in APP)
check("A15 placeholder 改 OpenWrt 路径",
      "placeholder=\"/etc/ipsense/data-full/summaries\"" in APP)
check("A16 说明文案列出 OpenWrt 白名单",
      "/etc/ipsense、/overlay、/mnt、/media、/tmp/ipsense" in APP)
check("A17 不再出现 /vol1/1000 placeholder", "placeholder=\"/vol1/1000/" not in APP)
check("A18 不再宣传飞牛原生选择卡片", "飞牛原生文件夹选择卡片" not in APP)
check("A19 手填标签改「设备绝对路径」", "手动填写设备绝对路径（兜底）" in APP)
check("A20 汇总区块仍保留四层校验入口", "api('api/summary/validate', 'POST'" in APP)
check("A21 订单路径改 OpenWrt 数据目录",
      "'/etc/ipsense/data-full/orders.json'" in APP)
check("A22 style.css 含目录浏览器样式", ".odp-body{" in CSS and ".odp-item{" in CSS)
check("A23 index.html 仍内联 CSS/JS",
      "/*__CSS__*/" in INDEX and "/*__JS__*/" in INDEX)
check("A24 fullport/ui 不需要 picker-cb.html",
      not os.path.isfile(os.path.join(UI, "picker-cb.html")))
_OWRT_PICKER = APP.split("// OpenWrt 单独适配：应用内目录选择器")[1].split(
    "  function saveSummaryDir(dir) {")[0]
check("A25 目录浏览器段为同源模态、不新开窗口",
      "document.body.appendChild(mask)" in _OWRT_PICKER
      and "window.open(" not in _OWRT_PICKER)

# ------------------------------------------------- B. 白名单（纯字符串）
sys.path.insert(0, SERVER)
import summary as S  # noqa: E402

check("B01 ALLOWED_ROOTS 为 OpenWrt 五目录",
      S.ALLOWED_ROOTS == ("/etc/ipsense", "/overlay", "/mnt", "/media", "/tmp/ipsense"),
      repr(S.ALLOWED_ROOTS))
check("B02 已移除 _VOL_RE 飞牛卷匹配", not hasattr(S, "_VOL_RE"))
check("B03 /etc/ipsense/data-full/summaries 允许",
      S.path_allowed("/etc/ipsense/data-full/summaries"))
check("B04 /overlay/summaries 允许", S.path_allowed("/overlay/summaries"))
check("B05 /mnt/usb/logs 允许", S.path_allowed("/mnt/usb/logs"))
check("B06 /media/sda1 允许", S.path_allowed("/media/sda1"))
check("B07 /tmp/ipsense/summaries 允许", S.path_allowed("/tmp/ipsense/summaries"))
check("B08 飞牛 /vol1/1000 已拒绝", not S.path_allowed("/vol1/1000/AIlogs"))
check("B09 飞牛 /home 已拒绝", not S.path_allowed("/home/user/logs"))
check("B10 系统 /etc/config 拒绝", not S.path_allowed("/etc/config"))
check("B11 系统 /etc/passwd 拒绝", not S.path_allowed("/etc/passwd"))
check("B12 系统 /usr/share 拒绝", not S.path_allowed("/usr/share"))
check("B13 只读 /rom 拒绝", not S.path_allowed("/rom/etc"))
check("B14 .. 穿越到 /etc 被拒", not S.path_allowed("/etc/ipsense/../../etc/passwd"))
check("B15 .. 折叠到系统目录被拒", not S.path_allowed("/mnt/../etc/config"))
check("B15b .. 折叠后仍落在允许根内按既有归一化规则放行",
      S.path_allowed("/mnt/../etc/ipsense"))
check("B16 相对路径被拒", not S.path_allowed("etc/ipsense"))
check("B17 飞牛应用目录被拒", not S.path_allowed("/vol1/@appdata/ipsense"))
check("B18 _is_denied 放行 /etc/ipsense", not S._is_denied("/etc/ipsense/data-full"))
check("B19 _is_denied 拒绝 /etc/config", S._is_denied("/etc/config"))
check("B20 汇总正文改 OpenWrt 口径", "OpenWrt 设备的访问汇总日志" in SUMMARY)
check("B21 错误指引不再提飞牛文件管理器", "飞牛文件管理器" not in SUMMARY)
check("B22 错误指引不再提应用访问权限页", "访问权限」里授权" not in SUMMARY)

# --------------------------------- C. 目录浏览器后端（真实文件系统沙箱）
TMP = tempfile.mkdtemp(prefix="ipsense-owrt-adapter-")
try:
    root = TMP.replace("\\", "/").rstrip("/")

    def _allow(p):
        q = str(p).replace("\\", "/").rstrip("/")
        return q == root or q.startswith(root + "/")

    saved = {k: getattr(S, k) for k in
             ("path_allowed", "REALPATH", "_norm", "DEFAULT_SUMMARY_DIR",
              "VAR_DIR", "BROWSE_ROOTS")}
    S.path_allowed = _allow
    S.REALPATH = lambda p: os.path.normpath(p).replace("\\", "/")
    S._norm = lambda p: str(p).replace("\\", "/").rstrip("/") or "/"
    S.DEFAULT_SUMMARY_DIR = root
    S.VAR_DIR = root
    S.BROWSE_ROOTS = (root,)

    os.mkdir(os.path.join(TMP, "AIlogs"))
    os.mkdir(os.path.join(TMP, ".hidden"))
    with io.open(os.path.join(TMP, "readme.txt"), "w", encoding="utf-8") as f:
        f.write("x")

    r = S.list_dirs(root)
    check("C01 list_dirs 成功", r.get("ok") is True, r.get("reason"))
    check("C02 只列目录不列文件",
          [x["name"] for x in r["entries"]] == ["AIlogs"],
          repr([x["name"] for x in r["entries"]]))
    check("C03 隐藏目录被跳过", ".hidden" not in [x["name"] for x in r["entries"]])
    check("C04 返回 default 推荐目录", r.get("default") == root)
    check("C05 返回 writable 标记", r.get("writable") is True)
    check("C06 browse_roots 含白名单根", root in S.browse_roots())
    check("C07 越界路径被拒", S.list_dirs("/etc/config").get("ok") is False)
    check("C08 .. 路径被拒", S.list_dirs(root + "/../../etc").get("ok") is False)
    check("C09 不存在目录被拒", S.list_dirs(root + "/nope").get("ok") is False)

    c = S.create_dir(root, "IPlog")
    check("C10 受控新建成功", c.get("ok") is True, c.get("reason"))
    check("C11 新建目录真实落盘", os.path.isdir(os.path.join(TMP, "IPlog")))
    check("C12 新建后列表可见",
          "IPlog" in [x["name"] for x in S.list_dirs(root)["entries"]])
    check("C13 同名重复被拒", S.create_dir(root, "IPlog").get("ok") is False)
    check("C14 名称含 .. 被拒", S.create_dir(root, "../evil").get("ok") is False)
    check("C15 名称含 / 被拒", S.create_dir(root, "a/b").get("ok") is False)
    check("C16 空名称被拒", S.create_dir(root, "").get("ok") is False)
    check("C17 名称首字符为点被拒", S.create_dir(root, ".x").get("ok") is False)
    check("C18 系统目录内新建被拒", S.create_dir("/etc", "evil").get("ok") is False)
    check("C19 ensure_default_dir 幂等", S.ensure_default_dir() is True)
    check("C20 未在系统目录留下痕迹",
          not os.path.isdir(os.path.join(TMP, "..", "evil")))
finally:
    for k, v in saved.items():
        setattr(S, k, v)
    shutil.rmtree(TMP, ignore_errors=True)

# ------------------------------------------- D. gateway / settings / init.d
check("D01 新增 GET /api/dirs", 'if path == "/api/dirs":' in GW)
check("D02 新增 POST /api/dirs/create",
      'if path == "/api/dirs/create" and method == "POST":' in GW)
check("D03 gateway 引入 OpenWrt 目录浏览器",
      "list_dirs as owrt_list_dirs" in GW and "create_dir as owrt_create_dir" in GW)
check("D04 启动时准备推荐目录", "owrt_ensure_default_dir()" in GW)
check("D05 只在未设置时填推荐目录",
      'not str(\n                self.settings.get("summary_dir", "") or "").strip()' in GW)
check("D06 原 /api/summary/validate 仍在", "/api/summary/validate" in GW)
check("D07 原 /api/health 仍在", "/api/health" in GW)
check("D08 gateway docstring 改 OpenWrt 口径", "OpenWrt 完整移植版后端" in GW)
check("D09 BOOL_KEYS 补 5 个 owrt 开关",
      all(k in SETTINGS.split("BOOL_KEYS =")[1].split("INT_KEYS =")[0]
          for k in ("owrt_mode", "owrt_conntrack", "owrt_logread",
                    "owrt_samba", "owrt_ubus")))
check("D10 STR_KEYS 补 owrt_web_log", '"owrt_web_log"' in SETTINGS)
check("D11 summary_dir 仍由 gateway 启动迁移",
      '"summary_dir": ""' in SETTINGS and "应用内目录浏览器" in SETTINGS)
check("D12 init.d 预建 summaries 目录", '"$vardir/summaries"' in INITD)
check("D13 diag 不再引用飞牛 /vol1 路径", "/vol1/@appdata/ipsense" not in DIAG)
check("D14 diag 输出 TCP 监听端点", "IPSENSE_TCP" in DIAG and "监听端点" in DIAG)
check("D15 diag 提示改 OpenWrt 版本", "OpenWrt 版本" in DIAG)
check("D16 diag 日志清单改数据目录", 'os.path.join(var, "ipsense.log")' in DIAG)

# ------------------------------------------------------- E. 主包零回归
check("E01 主包 summary 仍保留 /vol 卷口径", "_VOL_RE" in MAIN_SUMMARY)
check("E02 主包仍用飞牛原生选择器", "'/app-auth/pick-file?'" in MAIN_APP)
check("E03 主包 picker-cb.html 仍在",
      os.path.isfile(os.path.join(MAIN_UI, "picker-cb.html")))
check("E04 主包仍保留 penpal 启动预热", "getBridge().catch(function () {});" in MAIN_APP)

# ------------------------------------------------------------- F. 红线
_new_backend = SUMMARY.split("# ---------------- OpenWrt 单独适配")[1].split(
    "# ---------------- Markdown 生成")[0]
check("F01 新后端不调外部命令",
      "os.system(" not in _new_backend and "subprocess" not in _new_backend)
check("F02 新后端不碰防火墙 / 封禁",
      not any(k in _new_backend for k in ("iptables", "nft ", "ban ", "drop ", "uci set")))
check("F03 新后端只 mkdir 自有数据目录", "os.mkdir(target, 0o755)" in _new_backend)
check("F04 前端目录浏览器段无 window.open", "window.open(" not in _OWRT_PICKER)

# --------------------------------------------------------- G. 语法可编译
try:
    for name in sorted(x for x in os.listdir(SERVER) if x.endswith(".py")):
        py_compile.compile(os.path.join(SERVER, name), doraise=True)
    check("G01 fullport/server/*.py 全部 py_compile 通过", True)
except Exception as e:
    check("G01 fullport/server/*.py 全部 py_compile 通过", False, repr(e))
try:
    py_compile.compile(os.path.join(BUILD, "apply_owrt_adapter.py"), doraise=True)
    check("G02 补丁脚本自身可编译", True)
except Exception as e:
    check("G02 补丁脚本自身可编译", False, repr(e))

# ------------------------------- H. 网关 API 层端到端（直接调 api，不启动服务）
TMP2 = tempfile.mkdtemp(prefix="ipsense-owrt-api-")
try:
    root2 = TMP2.replace("\\", "/").rstrip("/")

    def _allow2(p):
        q = str(p).replace("\\", "/").rstrip("/")
        return q == root2 or q.startswith(root2 + "/")

    saved2 = {k: getattr(S, k) for k in
              ("path_allowed", "REALPATH", "_norm", "DEFAULT_SUMMARY_DIR",
               "VAR_DIR", "BROWSE_ROOTS")}
    S.path_allowed = _allow2
    S.REALPATH = lambda p: os.path.normpath(p).replace("\\", "/")
    S._norm = lambda p: str(p).replace("\\", "/").rstrip("/") or "/"
    S.DEFAULT_SUMMARY_DIR = root2
    S.VAR_DIR = root2
    S.BROWSE_ROOTS = (root2,)
    os.mkdir(os.path.join(TMP2, "logs"))

    import urllib.parse as _up
    import gateway as G
    G.path_allowed = _allow2

    class _FakeSettings(object):
        def get(self, k, d=None):
            return {"chart_range": "24h"}.get(k, d)

    class _FakeGeo(object):
        ready = True

    class _FakeApp(object):
        settings = _FakeSettings()
        started = 0.0
        geo = _FakeGeo()

    fa = _FakeApp()
    st, pl = G.api(fa, "GET", "/api/dirs",
                   "path=" + _up.quote(root2, safe=""), b"")
    check("H01 GET /api/dirs 返回 200 + ok", st == 200 and pl.get("ok") is True,
          repr(pl)[:200])
    check("H02 GET /api/dirs 列出子目录",
          "logs" in [x["name"] for x in pl.get("entries", [])])
    st2, pl2 = G.api(fa, "GET", "/api/dirs", "path=%2Fetc%2Fconfig", b"")
    check("H03 GET /api/dirs 拒绝越界路径", st2 == 200 and pl2.get("ok") is False)
    body = json.dumps({"path": root2, "name": "AIlogs"}).encode("utf-8")
    st3, pl3 = G.api(fa, "POST", "/api/dirs/create", "", body)
    check("H04 POST /api/dirs/create 新建成功",
          st3 == 200 and pl3.get("ok") is True, repr(pl3)[:200])
    check("H05 新建目录真实落盘", os.path.isdir(os.path.join(TMP2, "AIlogs")))
    bad = json.dumps({"path": root2, "name": "../evil"}).encode("utf-8")
    st4, pl4 = G.api(fa, "POST", "/api/dirs/create", "", bad)
    check("H06 POST /api/dirs/create 拒绝非法名称",
          st4 == 200 and pl4.get("ok") is False)
    vb = json.dumps({"path": root2}).encode("utf-8")
    st5, pl5 = G.api(fa, "POST", "/api/summary/validate", "", vb)
    check("H07 POST /api/summary/validate 四层校验仍可用",
          st5 == 200 and pl5.get("ok") is True, repr(pl5)[:200])
    vb2 = json.dumps({"path": "/etc/config"}).encode("utf-8")
    st6, pl6 = G.api(fa, "POST", "/api/summary/validate", "", vb2)
    check("H08 POST /api/summary/validate 拒绝系统目录",
          st6 == 200 and pl6.get("ok") is False)
    st7, pl7 = G.api(fa, "GET", "/api/health", "", b"")
    check("H09 既有 /api/health 未回退", st7 == 200 and pl7.get("ok") is True)
    st8, pl8 = G.api(fa, "GET", "/api/__nope__", "", b"")
    check("H10 未知接口仍返回 404", st8 == 404 and pl8.get("ok") is False)
finally:
    for k, v in saved2.items():
        setattr(S, k, v)
    G.path_allowed = S.path_allowed
    shutil.rmtree(TMP2, ignore_errors=True)

passed = sum(1 for x in CHECKS if x["ok"])
total = len(CHECKS)
out = {"all_passed": passed == total, "passed": passed, "total": total,
       "checks": CHECKS,
       "scope": "openwrt/fullport 本地离线自测；主包零回归；不连真机"}
os.makedirs(BUILD, exist_ok=True)
with io.open(os.path.join(BUILD, "_owrt_adapter_selftest.json"), "w",
             encoding="utf-8", newline="\n") as f:
    json.dump(out, f, ensure_ascii=False, indent=2)
for x in CHECKS:
    if not x["ok"]:
        print("FAIL %s  %s" % (x["name"], x["detail"]))
print("%d/%d PASS  all_passed=%s" % (passed, total, out["all_passed"]))
sys.exit(0 if out["all_passed"] else 1)
