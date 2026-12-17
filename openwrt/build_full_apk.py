# -*- coding: utf-8 -*-
"""阶段 3.4 · 把完整移植版打成 OpenWrt 25.12 的 .apk (ADB v3)。

与 0.2.0-r1 的 Rust 单二进制不同，本包：
  * 复用主包 15 个 Python 模块 + 新增 owrt_sources.py
  * 复用主包前端静态资源（index.html / style.css / app.js / images）
  * 自带 ip2region xdb
  * depends: python3（安装时由 apk 拉起 22 个 Python 包）
  * procd / UCI 独立端口 8097，与 0.2.0-r1 的 8099 并存

流程（只在目标机 /tmp/ipsense-full-build 下工作，不装包、不启服务、不改系统）：
  1. 本地组装 payload → build/_full_apk_staging
  2. 生成 lib/apk/packages/<name>.list / .conffiles_static
  3. SFTP 上传，chmod
  4. 调 Alpine 静态 apk-tools 3.0.11 的 mkpkg
  5. 远端 adbdump / verify / depend 自检，回拉 .apk 到 openwrt/dist/
  6. 落证据 JSON

产物未签名，部署时用 `apk add --allow-untrusted <file>`（需用户单独授权）。
"""
import hashlib
import json
import os
import pathlib
import posixpath
import shutil
import stat
import sys
import time

import paramiko

ROOT = pathlib.Path(__file__).resolve().parent.parent
OW = ROOT / "openwrt"
BUILD = ROOT / "build"
DIST = OW / "dist"
FP = OW / "fullport"
STAGE = BUILD / "_full_apk_staging"
OUT = BUILD / "_openwrt_full_apk_build.json"
CRED = pathlib.Path.home() / ".workbuddy" / "secrets" / "openwrt_cred.txt"

# 正式签名：python openwrt/build_full_apk.py --sign-key <本地 RSA 私钥>
# 私钥只在 /tmp 参与 mkpkg，回拉后立即删除，绝不落 dist/ 或仓库。
SIGN_KEY_LOCAL = None
if "--sign-key" in sys.argv[1:]:
    _a = sys.argv[1:]
    SIGN_KEY_LOCAL = pathlib.Path(_a[_a.index("--sign-key") + 1])
PUB_KEY_LOCAL = OW / "keys" / "ipsense-signing.rsa.pub"
REMOTE_SIGN_KEY = "/tmp/ipsense-full-build/signing.rsa"
REMOTE_KEYS_DIR = "/tmp/ipsense-full-build/keys"
if SIGN_KEY_LOCAL:
    OUT = BUILD / "_openwrt_full_apk_build_signed.json"

_NAME = "ipsense-owrt-full"
_VERSION = "2.0.2"
_ARCH = "aarch64_generic"
REMOTE_ROOT = "/tmp/ipsense-full-build"
REMOTE_FS = REMOTE_ROOT + "/rootfs"
REMOTE_SCRIPTS = REMOTE_ROOT + "/scripts"
REMOTE_APK_STATIC = "/tmp/apkstatic/sbin/apk.static"
OUT_NAME = "%s-%s%s.apk" % (_NAME, _VERSION, "-signed" if SIGN_KEY_LOCAL else "")

MODES = {
    "/etc/init.d/ipsense-full": 0o755,
    "/usr/lib/ipsense/gateway.py": 0o644,
}


def sha256(b):
    return hashlib.sha256(b).hexdigest()


def main():
    cfg = dict(l.split("=", 1) for l in CRED.read_text(encoding="utf-8").splitlines()
               if "=" in l)
    host = cfg["OPENWRT_HOST"]
    port = int(cfg["OPENWRT_PORT"])
    user, pwd = cfg["OPENWRT_USER"], cfg["OPENWRT_PASS"]

    result = {
        "generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "name": _NAME, "version": _VERSION, "arch": _ARCH,
        "depends": ["python3"], "target": host,
        "signed": bool(SIGN_KEY_LOCAL),
        "remote_work": REMOTE_ROOT,
        "deploy_performed": False,
        "system_writes": "none (only /tmp staging)",
        "steps": [], "files": [],
    }

    if not (FP / "server" / "gateway.py").is_file():
        raise SystemExit("fullport payload missing: %s" % FP)

    # ---------- 1) 本地组装 ----------
    if STAGE.exists():
        shutil.rmtree(STAGE)
    STAGE.mkdir(parents=True)

    def put(rel, data, mode=0o644):
        p = STAGE / rel.lstrip("/")
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
        os.chmod(p, mode)
        return "/" + rel.lstrip("/")

    for p in sorted((FP / "server").glob("*.py")):
        put("usr/lib/ipsense/" + p.name, p.read_bytes(), 0o644)
    xdb = FP / "server" / "data" / "ip2region_v4.xdb"
    assert xdb.is_file(), "xdb missing"
    put("usr/lib/ipsense/data/ip2region_v4.xdb", xdb.read_bytes(), 0o644)
    for p in sorted((FP / "ui").rglob("*")):
        if p.is_file():
            rel = p.relative_to(FP / "ui").as_posix()
            put("usr/lib/ipsense/ui/" + rel, p.read_bytes(), 0o644)
    put("etc/config/ipsense-full", (FP / "etc" / "config" / "ipsense-full").read_bytes(), 0o644)
    put("etc/init.d/ipsense-full", (FP / "etc" / "init.d" / "ipsense-full").read_bytes(), 0o755)

    # ---- LuCI 入口随主包一起发（装一个包就有菜单 + 服务控制页）----
    # 文件名故意用 ipsense-owrt-full.* 而不是 luci-app-ipsense.*，
    # 这样与独立菜单包 luci-app-ipsense 零路径冲突，两包可共存。
    luci_root = FP / "luci"
    luci_files = 0
    if luci_root.is_dir():
        for p in sorted(luci_root.rglob("*")):
            if p.is_file():
                rel = p.relative_to(luci_root).as_posix()
                put(rel, p.read_bytes(), 0o644)
                luci_files += 1
    result["luci_files"] = luci_files
    assert luci_files >= 3, "LuCI 入口文件缺失（menu.d / acl.d / view）"

    # ---------- 2) apk 元数据 ----------
    meta_dir = STAGE / "lib" / "apk" / "packages"
    meta_dir.mkdir(parents=True, exist_ok=True)
    conf_path = "/etc/config/ipsense-full"
    conf_hash = sha256((STAGE / "etc/config/ipsense-full").read_bytes())
    (meta_dir / (_NAME + ".conffiles_static")).write_text(
        "%s %s\n" % (conf_path, conf_hash), encoding="utf-8")
    list_name = "lib/apk/packages/%s.list" % _NAME
    all_files = sorted("/" + p.relative_to(STAGE).as_posix()
                       for p in STAGE.rglob("*") if p.is_file()
                       and p.relative_to(STAGE).as_posix() != list_name)
    (meta_dir / (_NAME + ".list")).write_text(
        "\n".join(all_files) + "\n", encoding="utf-8")

    file_records = []
    for p in sorted(STAGE.rglob("*")):
        if not p.is_file():
            continue
        rel = "/" + p.relative_to(STAGE).as_posix()
        b = p.read_bytes()
        file_records.append({
            "path": rel, "size": len(b), "sha256": sha256(b),
            "mode": oct(stat.S_IMODE(p.stat().st_mode)),
        })
    result["files"] = file_records
    result["payload_bytes"] = sum(f["size"] for f in file_records)
    print("payload: %d files, %.2f MiB" % (
        len(file_records), result["payload_bytes"] / 1048576))

    # ---------- 3) 上传 ----------
    cli = paramiko.SSHClient()
    cli.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    cli.connect(host, port=port, username=user, password=pwd, timeout=15,
                allow_agent=False, look_for_keys=False)

    def run(cmd, timeout=240):
        _, o, e = cli.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        rc = o.channel.recv_exit_status()
        result["steps"].append({"cmd": cmd[:220], "exit": rc,
                                "stdout": out[-900:], "stderr": err[-400:]})
        return rc, out, err

    rc, _, _ = run("test -x %s && echo OK" % REMOTE_APK_STATIC, 30)
    if "OK" not in result["steps"][-1]["stdout"]:
        raise SystemExit("remote apk.static missing: %s" % REMOTE_APK_STATIC)

    run("rm -rf %s && mkdir -p %s %s" % (REMOTE_ROOT, REMOTE_FS, REMOTE_SCRIPTS), 30)
    sftp = cli.open_sftp()

    def ensure_dir(d):
        try:
            sftp.stat(d)
        except IOError:
            cur = ""
            for part in d.strip("/").split("/"):
                cur += "/" + part
                try:
                    sftp.stat(cur)
                except IOError:
                    sftp.mkdir(cur)

    for rec in file_records:
        rel = rec["path"].lstrip("/")
        remote = REMOTE_FS + "/" + rel
        ensure_dir(posixpath.dirname(remote))
        sftp.put(str(STAGE / rel), remote)
        sftp.chmod(remote, MODES.get(rec["path"], 0o644))
    for p in sorted((FP / "scripts").iterdir()):
        if p.is_file():
            remote = REMOTE_SCRIPTS + "/" + p.name
            sftp.put(str(p), remote)
            sftp.chmod(remote, 0o755)
    if SIGN_KEY_LOCAL:
        if not SIGN_KEY_LOCAL.exists():
            raise SystemExit("sign key missing: %s" % SIGN_KEY_LOCAL)
        if not PUB_KEY_LOCAL.exists():
            raise SystemExit("public key missing: %s" % PUB_KEY_LOCAL)
        run("mkdir -p %s" % REMOTE_KEYS_DIR, 30)
        sftp.put(str(SIGN_KEY_LOCAL), REMOTE_SIGN_KEY)
        sftp.chmod(REMOTE_SIGN_KEY, 0o600)
        sftp.put(str(PUB_KEY_LOCAL), REMOTE_KEYS_DIR + "/ipsense-signing.rsa.pub")
        sftp.chmod(REMOTE_KEYS_DIR + "/ipsense-signing.rsa.pub", 0o644)
    sftp.close()

    # ---------- 4) mkpkg ----------
    info = [
        ("name", _NAME), ("version", _VERSION),
        ("description", "ipsense OpenWrt full UI/feature port (observe-only)"),
        ("arch", _ARCH), ("license", "MIT"),
        ("origin", "ipsense-openwrt-fullport"),
        ("url", "https://github.com/wangbujiangwude/ipsense"),
        ("maintainer", "laowang"),
        ("depends", "python3"),
    ]
    info_args = " ".join('--info "%s:%s"' % (k, v) for k, v in info)
    scripts = [("post-install", "post-install"),
               ("post-upgrade", "post-upgrade"),
               ("pre-deinstall", "pre-deinstall")]
    script_args = " ".join('--script "%s:%s/%s"' % (h, REMOTE_SCRIPTS, f)
                           for h, f in scripts)
    out_remote = REMOTE_ROOT + "/" + OUT_NAME
    sign_arg = ('--sign-key "%s"' % REMOTE_SIGN_KEY) if SIGN_KEY_LOCAL else ""
    mk = ("cd %s && SOURCE_DATE_EPOCH=0 %s mkpkg %s %s %s "
          "--files \"%s\" --output \"%s\" 2>&1") % (
              REMOTE_ROOT, REMOTE_APK_STATIC, info_args, sign_arg, script_args,
              REMOTE_FS, out_remote)
    rc, out, err = run(mk, 300)
    result["mkpkg_output"] = (out or err)[-1600:]
    print("mkpkg rc=%s\n%s" % (rc, result["mkpkg_output"][-600:]))
    if rc != 0:
        raise SystemExit("mkpkg failed")

    # ---------- 5) 远端自检 ----------
    verify_cmd = ("%s verify --keys-dir %s %s 2>&1 | head -20" %
                  (REMOTE_APK_STATIC, REMOTE_KEYS_DIR, out_remote)) if SIGN_KEY_LOCAL else \
                 ("apk verify --allow-untrusted %s 2>&1 | head -20" % out_remote)
    checks = {
        "ls": "ls -l %s" % out_remote,
        "adbdump": "apk adbdump %s 2>&1 | head -45" % out_remote,
        "verify": verify_cmd,
        "signature": "%s adbdump %s 2>&1 | grep -i '^# sig' | head -5" %
                     (REMOTE_APK_STATIC, out_remote),
        "depend": "apk adbdump %s 2>&1 | grep -A2 -i '^  depends:' | head -10" % out_remote,
        "filecount": "apk adbdump %s 2>&1 | grep -c '^      - name:'" % out_remote,
    }
    for k, cmd in checks.items():
        rc, out, err = run(cmd, 120)
        result["check_" + k] = (out or err).strip()[-1800:]

    # ---------- 6) 回拉 ----------
    DIST.mkdir(parents=True, exist_ok=True)
    local_out = DIST / OUT_NAME
    sftp = cli.open_sftp()
    sftp.get(out_remote, str(local_out))
    sftp.close()
    if SIGN_KEY_LOCAL:
        run("rm -f %s && echo PRIVATE_KEY_REMOVED" % REMOTE_SIGN_KEY, 30)
        result["remote_private_key_removed"] = "PRIVATE_KEY_REMOVED" in result["steps"][-1]["stdout"]
    cli.close()

    result["local_apk"] = str(local_out.relative_to(ROOT)).replace("\\", "/")
    result["apk_bytes"] = local_out.stat().st_size
    result["apk_sha256"] = sha256(local_out.read_bytes())
    result["all_passed"] = bool(
        "- python3" in result.get("check_depend", "")
        and "depends:" in result.get("check_adbdump", "")
        and "OK" in result.get("check_verify", "")
        and local_out.stat().st_size > 1000000
        and (not SIGN_KEY_LOCAL or
             ("# sig" in result.get("check_signature", "")
              and result.get("remote_private_key_removed")))
    )
    OUT.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print("\nAPK: %s (%d B) sha256=%s" % (
        local_out, local_out.stat().st_size, result["apk_sha256"]))
    print("depend check: %s" % result["check_depend"][:200])
    print("verify check: %s" % result["check_verify"][:200])
    print("all_passed=%s  WROTE %s" % (result["all_passed"], OUT))
    return 0 if result["all_passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
