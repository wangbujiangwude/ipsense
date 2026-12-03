# -*- coding: utf-8 -*-
"""在 25.12 真机部署 luci-app-ipsense 并做只读验收。

验收要点：
  * 签名包不带 --allow-untrusted 安装成功（信任链）
  * 6 个释放文件与本地源码逐字节一致
  * LuCI 索引缓存里出现 admin/services/ipsense 且 satisfied=true（菜单真的出现）
  * view 静态资源可取、含跳转端口；登录态菜单路由 200
  * 双服务 PID / HTTP / 数据文件数 / 防火墙归一化哈希全部不变
"""
import hashlib
import http.cookiejar
import json
import pathlib
import time
import urllib.parse
import urllib.request

import paramiko

ROOT = pathlib.Path(__file__).resolve().parent.parent
OW = ROOT / "openwrt"
SRC = OW / "luci"
DIST = OW / "dist"
BUILD = ROOT / "build"
CRED = pathlib.Path.home() / ".workbuddy" / "secrets" / "openwrt_cred.txt"
OUT = BUILD / "_openwrt_luci_deploy_verify.json"
APK_LOCAL = DIST / "luci-app-ipsense-0.1.0-r1-signed.apk"
REMOTE = "/tmp/ipsense-luci-deploy"
REMOTE_APK = REMOTE + "/" + APK_LOCAL.name
PAYLOAD = [
    "usr/share/luci/menu.d/luci-app-ipsense.json",
    "usr/share/rpcd/acl.d/luci-app-ipsense.json",
    "www/luci-static/resources/view/ipsense/full.js",
    "www/luci-static/resources/view/ipsense/lite.js",
    "www/luci-static/resources/ipsense/logo.png",
]


def sha256(b):
    return hashlib.sha256(b).hexdigest()


def main():
    cfg = dict(l.split("=", 1) for l in CRED.read_text(encoding="utf-8").splitlines()
               if "=" in l)
    host, port = cfg["OPENWRT_HOST"], int(cfg["OPENWRT_PORT"])
    user, pwd = cfg["OPENWRT_USER"], cfg["OPENWRT_PASS"]
    res = {"generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
           "target": host, "apk": APK_LOCAL.name,
           "apk_sha256": sha256(APK_LOCAL.read_bytes()),
           "checks": [], "steps": []}
    checks = res["checks"]

    def check(name, cond, detail=""):
        checks.append({"name": name, "passed": bool(cond),
                       "detail": str(detail)[:400]})
        print("  %-46s %s" % (name, "PASS" if cond else "FAIL"))

    cli = paramiko.SSHClient()
    cli.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    cli.connect(host, port=port, username=user, password=pwd, timeout=15,
                allow_agent=False, look_for_keys=False)

    def ssh(cmd, timeout=90):
        _, o, e = cli.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        rc = o.channel.recv_exit_status()
        res["steps"].append({"cmd": cmd[:220], "rc": rc,
                             "out": out[-700:], "err": err[-250:]})
        return out.strip(), err.strip(), rc

    cj = http.cookiejar.CookieJar()
    op = urllib.request.build_opener(urllib.request.ProxyHandler({}),
                                     urllib.request.HTTPCookieProcessor(cj))
    base = "http://%s/cgi-bin/luci/" % host

    def http_get(path):
        try:
            r = op.open(base + path, timeout=12)
            return r.status, r.read().decode("utf-8", "replace")
        except Exception as ex:
            return getattr(ex, "code", -1), str(ex)[:200]

    def root_get(path):
        try:
            r = op.open("http://%s/%s" % (host, path.lstrip("/")), timeout=12)
            return r.status, r.read().decode("utf-8", "replace")
        except Exception as ex:
            return getattr(ex, "code", -1), str(ex)[:200]

    def local_status(port_no):
        try:
            r = op.open("http://%s:%d/" % (host, port_no), timeout=8)
            return r.status
        except Exception as ex:
            return getattr(ex, "code", -1)

    # ---------- 0) 前置快照 ----------
    before_world, _, _ = ssh("grep -i ipsense /etc/apk/world 2>/dev/null")
    before_pid, _, _ = ssh("ps w 2>/dev/null | grep -E 'ipsense-owrt|gateway.py' "
                           "| grep -v grep | awk '{print $1}' | sort | tr '\\n' ' '")
    before_data, _, _ = ssh("find /etc/ipsense/data /etc/ipsense/data-full "
                            "-type f 2>/dev/null | wc -l")
    before_fw, _, _ = ssh("nft list ruleset 2>/dev/null | "
                          "sed -E 's/packets [0-9]+ bytes [0-9]+/packets N bytes N/g' "
                          "| sha256sum | awk '{print $1}'")
    before_http = {p: local_status(p) for p in (8097, 8099)}
    menu_absent, _, _ = ssh("test ! -e /usr/share/luci/menu.d/luci-app-ipsense.json "
                            "&& echo ABSENT || echo PRESENT")
    res["before"] = {"world": before_world, "pids": before_pid,
                     "data_files": before_data, "fw_hash": before_fw,
                     "http": before_http, "menu": menu_absent}
    check("pre_main_packages_installed",
          "ipsense-owrt" in before_world and "ipsense-owrt-full" in before_world)
    check("pre_dual_service_http_200",
          before_http == {8097: 200, 8099: 200}, before_http)
    check("pre_luci_menu_not_yet_present", menu_absent == "ABSENT", menu_absent)

    # ---------- 1) 上传 + 签名验证 ----------
    ssh("mkdir -p %s" % REMOTE)
    sftp = cli.open_sftp()
    sftp.put(str(APK_LOCAL), REMOTE_APK)
    sftp.close()
    remote_hash, _, _ = ssh("sha256sum %s | awk '{print $1}'" % REMOTE_APK)
    check("uploaded_apk_byte_identical",
          remote_hash == res["apk_sha256"], remote_hash)
    verify_out, _, _ = ssh("/tmp/apkstatic/sbin/apk.static verify "
                           "--keys-dir /etc/apk/keys %s 2>&1" % REMOTE_APK)
    check("signature_verified_with_published_key", ": OK" in verify_out,
          verify_out[:160])

    # ---------- 2) 安装（不带 --allow-untrusted） ----------
    add_out, add_err, add_rc = ssh("apk add %s 2>&1; echo RC=$?" % REMOTE_APK, 180)
    res["apk_add_output"] = add_out[-900:]
    check("apk_add_without_allow_untrusted", "RC=0" in add_out and
          "UNTRUSTED" not in (add_out + add_err), add_out[-220:])
    check("no_install_errors", "ERROR" not in add_out, add_out[-160:])

    # 解钉：apk add <文件路径> 会在 world 里钉住路径，改成纯包名
    ssh("sed -i 's|^/tmp/.*/luci-app-ipsense-.*\\.apk$|luci-app-ipsense|' "
        "/etc/apk/world")
    after_world, _, _ = ssh("grep -i ipsense /etc/apk/world 2>/dev/null")
    check("world_unpinned", "luci-app-ipsense" in after_world and
          "/tmp/" not in after_world, after_world.replace("\n", " | "))

    # ---------- 3) 释放文件逐字节核对 ----------
    paths = " ".join("/" + p for p in PAYLOAD)
    sum_out, _, _ = ssh("sha256sum %s 2>&1" % paths)
    remote_sums = {}
    for line in sum_out.splitlines():
        if "  /" in line:
            h, p = line.split("  /", 1)
            remote_sums[p] = h.strip()
    mismatched = []
    for rel in PAYLOAD:
        local_h = sha256((SRC / rel).read_bytes())
        if remote_sums.get(rel) != local_h:
            mismatched.append(rel)
    check("payload_files_byte_identical", not mismatched,
          "mismatch=%s" % mismatched)
    check("apk_package_registered",
          "luci-app-ipsense" in ssh("apk info -e luci-app-ipsense 2>/dev/null")[0])

    # ---------- 4) LuCI 菜单：清缓存 → 登录触发重建 → 读合并后的菜单树 ----------
    ssh("rm -f /tmp/luci-indexcache.*.json && echo CACHE_CLEARED")
    login_data = urllib.parse.urlencode(
        {"luci_username": "root", "luci_password": pwd}).encode()
    try:
        lr = op.open(urllib.request.Request(base, data=login_data), timeout=12)
        login_status = lr.status
        lr.read()
    except Exception as ex:
        login_status = getattr(ex, "code", -1)
    svc_status, _ = http_get("admin/services/")
    check("luci_login_and_services_page", login_status == 200 and svc_status == 200,
          "login=%s services=%s" % (login_status, svc_status))
    time.sleep(1)
    cache_out, _, _ = ssh("cat /tmp/luci-indexcache.*.json 2>/dev/null")
    tree = None
    try:
        tree = json.loads(cache_out)
    except Exception as ex:
        res["menu_cache_error"] = str(ex)[:200]
    node = None
    if isinstance(tree, dict):
        try:
            node = tree["children"]["admin"]["children"]["services"]["children"]["ipsense"]
        except (KeyError, TypeError):
            node = None
    check("luci_indexcache_has_ipsense_node", node is not None,
          "cache_bytes=%d" % len(cache_out))
    if node:
        res["menu_node"] = node
        check("menu_node_satisfied", node.get("satisfied") is True,
              "satisfied=%s" % node.get("satisfied"))
        check("menu_title_is_chinese", node.get("title") == "IP 动态感知",
              node.get("title"))
        kids = node.get("children", {})
        check("menu_has_full_and_lite_children",
              set(["full", "lite"]).issubset(set(kids)) and
              kids.get("full", {}).get("satisfied") is True and
              kids.get("lite", {}).get("satisfied") is True,
              sorted(kids))
    else:
        check("menu_node_satisfied", False, "node missing")
        check("menu_title_is_chinese", False, "node missing")
        check("menu_has_full_and_lite_children", False, "node missing")

    # ---------- 5) view 资源与菜单路由 ----------
    full_status, full_body = root_get("luci-static/resources/view/ipsense/full.js")
    lite_status, lite_body = root_get("luci-static/resources/view/ipsense/lite.js")
    check("full_view_served_with_8097",
          full_status == 200 and ":8097/" in full_body,
          "status=%s bytes=%d" % (full_status, len(full_body)))
    check("lite_view_served_with_8099",
          lite_status == 200 and ":8099/" in lite_body,
          "status=%s bytes=%d" % (lite_status, len(lite_body)))
    route_status, route_body = http_get("admin/services/ipsense/full")
    check("menu_route_reachable_authenticated", route_status == 200,
          "status=%s bytes=%d" % (route_status, len(route_body)))
    json_ok, _, _ = ssh("python3 -m json.tool /usr/share/luci/menu.d/luci-app-ipsense.json "
                        ">/dev/null && echo JSON_OK; "
                        "python3 -m json.tool /usr/share/rpcd/acl.d/luci-app-ipsense.json "
                        ">/dev/null && echo ACL_OK")
    check("menu_and_acl_json_valid",
          "JSON_OK" in json_ok and "ACL_OK" in json_ok, json_ok)

    # ---------- 6) 双服务与系统不变 ----------
    after_pid, _, _ = ssh("ps w 2>/dev/null | grep -E 'ipsense-owrt|gateway.py' "
                          "| grep -v grep | awk '{print $1}' | sort | tr '\\n' ' '")
    after_data, _, _ = ssh("find /etc/ipsense/data /etc/ipsense/data-full "
                           "-type f 2>/dev/null | wc -l")
    after_fw, _, _ = ssh("nft list ruleset 2>/dev/null | "
                         "sed -E 's/packets [0-9]+ bytes [0-9]+/packets N bytes N/g' "
                         "| sha256sum | awk '{print $1}'")
    after_http = {p: local_status(p) for p in (8097, 8099)}
    res["after"] = {"world": after_world, "pids": after_pid,
                    "data_files": after_data, "fw_hash": after_fw,
                    "http": after_http}
    check("production_pids_unchanged", after_pid == before_pid,
          "%s -> %s" % (before_pid, after_pid))
    check("dual_service_http_still_200",
          after_http == {8097: 200, 8099: 200}, after_http)
    check("data_files_unchanged", after_data == before_data,
          "%s -> %s" % (before_data, after_data))
    check("firewall_normalized_hash_unchanged",
          bool(before_fw) and after_fw == before_fw,
          "%s -> %s" % (before_fw, after_fw))
    check("main_packages_still_installed",
          "ipsense-owrt" in after_world and "ipsense-owrt-full" in after_world)

    cli.close()
    res["passed"] = sum(1 for c in checks if c["passed"])
    res["failed"] = sum(1 for c in checks if not c["passed"])
    res["all_passed"] = res["failed"] == 0
    OUT.write_text(json.dumps(res, ensure_ascii=False, indent=2),
                   encoding="utf-8", newline="\n")
    print("\n%d/%d PASS  WROTE %s" % (res["passed"], len(checks), OUT))
    if res["failed"]:
        for c in checks:
            if not c["passed"]:
                print("  FAILED:", c["name"], c["detail"])
    return 0 if res["all_passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
