# -*- coding: utf-8 -*-
"""构建 luci-app-ipsense 0.1.0-r1 的 OpenWrt 25.12 .apk（ADB v3, arch=all）。

只在目标机 /tmp/ipsense-luci-build 下工作，不装包、不改系统：
  1. 本地组装 payload → build/_luci_apk_staging
  2. 生成 lib/apk/packages/<name>.list
  3. SFTP 上传，调 Alpine 静态 apk-tools 3.0.11 的 mkpkg
  4. 远端 adbdump / verify / depend 自检 + 本地 tar 解包逐字节核对
  5. 回拉 .apk 到 openwrt/dist/，落证据 JSON

用法：
  python openwrt/build_luci_app_apk.py
  python openwrt/build_luci_app_apk.py --sign-key <本地 RSA 私钥>
"""
import hashlib
import io
import json
import os
import pathlib
import posixpath
import shutil
import stat
import sys
import tarfile
import time

import paramiko

ROOT = pathlib.Path(__file__).resolve().parent.parent
OW = ROOT / "openwrt"
SRC = OW / "luci"
SCRIPTS = OW / "luci-scripts"      # 安装钩子：单独上传，不进 rootfs payload
DIST = OW / "dist"
BUILD = ROOT / "build"
STAGE = BUILD / "_luci_apk_staging"
CRED = pathlib.Path.home() / ".workbuddy" / "secrets" / "openwrt_cred.txt"
PUB_KEY_LOCAL = OW / "keys" / "ipsense-signing.rsa.pub"

SIGN_KEY_LOCAL = None
if "--sign-key" in sys.argv[1:]:
    _a = sys.argv[1:]
    SIGN_KEY_LOCAL = pathlib.Path(_a[_a.index("--sign-key") + 1])

NAME = "luci-app-ipsense"
VERSION = "0.1.0-r1"
ARCH = "noarch"
REMOTE_ROOT = "/tmp/ipsense-luci-build"
REMOTE_FS = REMOTE_ROOT + "/rootfs"
REMOTE_SIGN_KEY = REMOTE_ROOT + "/signing.rsa"
REMOTE_KEYS_DIR = REMOTE_ROOT + "/keys"
REMOTE_LUCI_SCRIPTS = REMOTE_ROOT + "/scripts"
APK_STATIC = "/tmp/apkstatic/sbin/apk.static"
OUT_NAME = "%s-%s%s.apk" % (NAME, VERSION, "-signed" if SIGN_KEY_LOCAL else "")
OUT = BUILD / ("_openwrt_luci_apk_build_signed.json" if SIGN_KEY_LOCAL
               else "_openwrt_luci_apk_build.json")
EXCLUDE = {"README.md"}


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
        "name": NAME, "version": VERSION, "arch": ARCH,
        "depends": ["luci-base"], "target": host,
        "signed": bool(SIGN_KEY_LOCAL),
        "remote_work": REMOTE_ROOT,
        "deploy_performed": False,
        "system_writes": "none (only /tmp staging)",
        "steps": [], "files": [],
    }

    # ---------- 1) 本地组装 ----------
    if STAGE.exists():
        shutil.rmtree(STAGE)
    STAGE.mkdir(parents=True)
    src_files = sorted(p for p in SRC.rglob("*")
                       if p.is_file() and p.relative_to(SRC).as_posix() not in EXCLUDE)
    assert src_files, "no payload under openwrt/luci"
    for p in src_files:
        rel = p.relative_to(SRC).as_posix()
        dst = STAGE / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(p.read_bytes())
        os.chmod(dst, 0o644)

    meta_dir = STAGE / "lib" / "apk" / "packages"
    meta_dir.mkdir(parents=True, exist_ok=True)
    list_name = "lib/apk/packages/%s.list" % NAME
    all_files = sorted("/" + p.relative_to(STAGE).as_posix()
                       for p in STAGE.rglob("*") if p.is_file()
                       and p.relative_to(STAGE).as_posix() != list_name)
    (meta_dir / (NAME + ".list")).write_text(
        "\n".join(all_files) + "\n", encoding="utf-8", newline="\n")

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
    print("payload: %d files, %d bytes" % (len(file_records), result["payload_bytes"]))

    # ---------- 2) 上传 ----------
    cli = paramiko.SSHClient()
    cli.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    cli.connect(host, port=port, username=user, password=pwd, timeout=15,
                allow_agent=False, look_for_keys=False)

    def run(cmd, timeout=240):
        _, o, e = cli.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        rc = o.channel.recv_exit_status()
        result["steps"].append({"cmd": cmd[:240], "exit": rc,
                                "stdout": out[-900:], "stderr": err[-400:]})
        return rc, out, err

    rc, out, _ = run("test -x %s && echo OK" % APK_STATIC, 30)
    if "OK" not in out:
        raise SystemExit("remote apk.static missing, run openwrt/prepare_build_env.py first")
    run("rm -rf %s && mkdir -p %s %s %s" %
        (REMOTE_ROOT, REMOTE_FS, REMOTE_KEYS_DIR, REMOTE_LUCI_SCRIPTS), 30)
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
        sftp.chmod(remote, 0o644)

    if SIGN_KEY_LOCAL:
        if not SIGN_KEY_LOCAL.exists() or not PUB_KEY_LOCAL.exists():
            raise SystemExit("signing key pair missing")
        sftp.put(str(SIGN_KEY_LOCAL), REMOTE_SIGN_KEY)
        sftp.chmod(REMOTE_SIGN_KEY, 0o600)
        sftp.put(str(PUB_KEY_LOCAL), REMOTE_KEYS_DIR + "/ipsense-signing.rsa.pub")
        sftp.chmod(REMOTE_KEYS_DIR + "/ipsense-signing.rsa.pub", 0o644)

    # 安装钩子单独上传：清 LuCI 菜单缓存 + 重载 rpcd，装完即可见菜单
    hook = SCRIPTS / "post-install"
    if not hook.is_file():
        raise SystemExit("luci post-install hook missing: %s" % hook)
    sftp.put(str(hook), REMOTE_LUCI_SCRIPTS + "/post-install")
    sftp.chmod(REMOTE_LUCI_SCRIPTS + "/post-install", 0o755)
    result["install_hook"] = {
        "path": str(hook.relative_to(ROOT)).replace("\\", "/"),
        "size": hook.stat().st_size,
        "sha256": sha256(hook.read_bytes()),
    }
    sftp.close()

    # ---------- 3) mkpkg ----------
    info = [
        ("name", NAME), ("version", VERSION),
        ("description", "LuCI menu entry for ipsense OpenWrt port (8097 / 8099)"),
        ("arch", ARCH), ("license", "MIT"),
        ("origin", "ipsense-luci"),
        ("url", "https://github.com/wangbujiangwude/ipsense"),
        ("maintainer", "laowang"),
        ("depends", "luci-base"),
    ]
    info_args = " ".join('--info "%s:%s"' % (k, v) for k, v in info)
    sign_arg = ('--sign-key "%s"' % REMOTE_SIGN_KEY) if SIGN_KEY_LOCAL else ""
    script_args = '--script "post-install:%s/post-install"' % REMOTE_LUCI_SCRIPTS
    out_remote = REMOTE_ROOT + "/" + OUT_NAME
    mk = ("cd %s && SOURCE_DATE_EPOCH=0 %s mkpkg %s %s %s "
          "--files \"%s\" --output \"%s\" 2>&1") % (
              REMOTE_ROOT, APK_STATIC, info_args, sign_arg, script_args,
              REMOTE_FS, out_remote)
    rc, out, err = run(mk, 300)
    result["mkpkg_output"] = (out or err)[-1600:]
    print("mkpkg rc=%s\n%s" % (rc, result["mkpkg_output"][-500:]))
    if rc != 0:
        raise SystemExit("mkpkg failed")

    verify_cmd = ("%s verify --keys-dir /etc/apk/keys %s 2>&1 | head -20" %
                  (APK_STATIC, out_remote)) if SIGN_KEY_LOCAL else \
                 ("apk verify --allow-untrusted %s 2>&1 | head -20" % out_remote)
    checks = {
        "ls": "ls -l %s" % out_remote,
        "adbdump": "%s adbdump %s 2>&1 | head -220" % (APK_STATIC, out_remote),
        "verify": verify_cmd,
        "signature": "%s adbdump %s 2>&1 | grep -i '^# sig' | head -5" %
                     (APK_STATIC, out_remote),
        "depend": "%s adbdump %s 2>&1 | grep -A2 -i '^  depends:' | head -10" %
                  (APK_STATIC, out_remote),
        "paths": "%s adbdump %s 2>&1 | grep -E 'name: (luci-app-ipsense.json|full.js|lite.js|logo.png|luci-app-ipsense.list)'" %
                 (APK_STATIC, out_remote),
        "hook_remote": "ls -l %s/post-install && head -3 %s/post-install" %
                       (REMOTE_LUCI_SCRIPTS, REMOTE_LUCI_SCRIPTS),
    }
    for k, cmd in checks.items():
        _, out2, err2 = run(cmd, 120)
        result["check_" + k] = (out2 or err2).strip()[:1800]

    # ---------- 4) 回拉 ----------
    DIST.mkdir(parents=True, exist_ok=True)
    local_out = DIST / OUT_NAME
    sftp = cli.open_sftp()
    sftp.get(out_remote, str(local_out))
    sftp.close()
    if SIGN_KEY_LOCAL:
        run("rm -f %s && echo PRIVATE_KEY_REMOVED" % REMOTE_SIGN_KEY, 30)
        result["remote_private_key_removed"] = "PRIVATE_KEY_REMOVED" in result["steps"][-1]["stdout"]
    cli.close()

    # ---------- 5) 本地解包逐字节核对 ----------
    payload_check = {"tar_opened": False, "matched": [], "mismatch": []}
    try:
        with tarfile.open(str(local_out), "r:gz") as tf:
            members = {m.name.lstrip("./"): tf.extractfile(m).read()
                       for m in tf.getmembers() if m.isfile()}
        payload_check["tar_opened"] = True
        payload_check["member_names"] = sorted(members)
        for rec in file_records:
            key = rec["path"].lstrip("/")
            if key in members and sha256(members[key]) == rec["sha256"]:
                payload_check["matched"].append(key)
            else:
                payload_check["mismatch"].append(key)
    except Exception as ex:
        payload_check["error"] = "%s: %s" % (type(ex).__name__, str(ex)[:200])
    result["payload_check"] = payload_check

    # ADB v3 不是 gzip tar，本地 tarfile 解不开；权威逐字节核对在真机安装后做。
    # 这里如实记录不适用原因，不把「跳过」当成通过。
    result["payload_check"]["note"] = (
        "ADB v3 is not a gzip tar; authoritative byte-level check is performed "
        "by openwrt/deploy_luci_app_apk.py after real installation")
    result["local_apk"] = str(local_out.relative_to(ROOT)).replace("\\", "/")
    result["apk_bytes"] = local_out.stat().st_size
    result["apk_sha256"] = sha256(local_out.read_bytes())
    result["all_passed"] = bool(
        "- luci-base" in result.get("check_depend", "")
        and "depends:" in result.get("check_depend", "")
        and "OK" in result.get("check_verify", "")
        and local_out.stat().st_size > 1000
        and len(file_records) >= 5
        and hook.is_file()
        and "--script" in mk
        and "post-install" in result.get("check_hook_remote", "")
        and all(x in result.get("check_paths", "") for x in
                ["luci-app-ipsense.json", "full.js", "lite.js",
                 "logo.png", "luci-app-ipsense.list"])
        and (not SIGN_KEY_LOCAL or
             ("# sig" in result.get("check_signature", "")
              and result.get("remote_private_key_removed")))
    )
    OUT.write_text(json.dumps(result, ensure_ascii=False, indent=2),
                   encoding="utf-8", newline="\n")
    print("\nAPK: %s (%d B) sha256=%s" % (
        local_out, result["apk_bytes"], result["apk_sha256"]))
    print("payload matched: %d/%d" % (len(payload_check["matched"]), len(file_records)))
    print("all_passed=%s  WROTE %s" % (result["all_passed"], OUT))
    return 0 if result["all_passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
