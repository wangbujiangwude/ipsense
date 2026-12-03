#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Release 资产守卫：保证每个 GitHub Release 都附带 skill 包。

用户规则（2026-11-26 拍板）：以后发布 Release 必须附带
``ipsense-agent-bridge.zip``，且内容必须与仓库当前 ``skills/`` 源码一致
（现场打包，不分发 ``release/`` 下 11-23 的历史旧包——它的 SKILL.md 少 266 B）。

2026-12-03：OpenWrt 单独适配新增 ``scripts/owrt_fw.py``，已加入打包清单并做
逐字节自检；漏掉它会导致设备上 ``fw ban`` 在 OpenWrt 分支 ``import owrt_fw``
失败。``--out`` 只允许与 ``--pack-only`` 搭配，避免误覆盖线上 ``site/`` 包
（``site/`` 是 NAS 容器的 bind mount，写它等同同步网站，需单独授权）。

用法（零第三方依赖，仅标准库 + gh CLI）：
  python tools/release_skill_asset.py --tag v2.0.0 --check       # 只读检查（默认）
  python tools/release_skill_asset.py --tag v2.0.0 --upload      # 现场打包并上传/覆盖
  python tools/release_skill_asset.py --tag v2.0.0 --pack-only   # 只生成本地包，不联网
  python tools/release_skill_asset.py --pack-only --out build/x.zip  # 自定义本地路径

注意：默认输出仍是 ``site/ipsense-agent-bridge.zip``（发版链路依赖它）；
``--check`` 也会现场重打该包，这是既有行为，不是纯只读。

认证：GH_TOKEN 从 ~/.workbuddy/binaries/gh_token.py 读取后注入子进程环境，
      脚本不打印 token、不把 token 写进任何文件。
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SKILL_SRC = os.path.join(ROOT, "skills", "ipsense-agent-bridge")
OUT_ZIP = os.path.join(ROOT, "site", "ipsense-agent-bridge.zip")
ASSET_NAME = "ipsense-agent-bridge.zip"
REPO = "wangbujiangwude/ipsense-fnos"
FPK_PREFIX = "ipsense_"
FILES = [
    "SKILL.md",
    "scripts/mh.py",
    "scripts/fw.py",
    "scripts/owrt_fw.py",
    "scripts/mh",
    "scripts/fw",
    "scripts/ipsense_bridge.py",
]


def md5(data):
    return hashlib.md5(data).hexdigest()


def pack(out_zip=None):
    """从当前 skills/ 源码现场打包并做内容级自检。返回 (zip 字节, 实际路径)。"""
    out = out_zip or OUT_ZIP
    missing = [f for f in FILES if not os.path.isfile(os.path.join(SKILL_SRC, f))]
    if missing:
        raise RuntimeError("skill 源码缺失: %s" % missing)
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for f in FILES:
            z.write(os.path.join(SKILL_SRC, f), "ipsense-agent-bridge/" + f)
    data = open(out, "rb").read()
    with zipfile.ZipFile(out) as z:
        names = z.namelist()
        assert len(names) == len(FILES), names
        assert not any("__pycache__" in n or n.endswith(".pyc") for n in names), names
        assert "ipsense-agent-bridge/scripts/owrt_fw.py" in names, names
        for f in FILES:
            assert z.read("ipsense-agent-bridge/" + f) == open(
                os.path.join(SKILL_SRC, f), "rb").read(), "%s 与仓库不一致" % f
    return data, out


def gh_env():
    env = os.environ.copy()
    tok = env.get("GH_TOKEN")
    if not tok:
        helper = os.path.expanduser("~/.workbuddy/binaries/gh_token.py")
        py = shutil.which("python") or "python"
        tok = subprocess.check_output([py, helper, "get"], text=True).strip()
    env["GH_TOKEN"] = tok
    return env


def gh_bin():
    p = shutil.which("gh")
    if p:
        return p
    p = os.path.expanduser("~/.workbuddy/binaries/gh/bin/gh.exe")
    return p if os.path.isfile(p) else None


def gh(args, env):
    b = gh_bin()
    if not b:
        raise RuntimeError("找不到 gh CLI")
    r = subprocess.run([b] + args, env=env, capture_output=True,
                       text=True, cwd=ROOT)
    if r.returncode != 0:
        raise RuntimeError("gh %s 失败: %s" % (
            " ".join(args[:3]), (r.stderr or r.stdout).strip()[-400:]))
    return r.stdout.strip()


def release_assets(tag, env):
    out = gh(["api", "repos/%s/releases/tags/%s" % (REPO, tag)], env)
    d = json.loads(out)
    return {a["name"]: a for a in d.get("assets", [])}


def main():
    ap = argparse.ArgumentParser(description="Release 必附 skill 包的检查/补传工具")
    ap.add_argument("--tag", help="Release tag，如 v2.0.0")
    ap.add_argument("--out", help="自定义本地包路径（只与 --pack-only 搭配）")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--check", action="store_true", help="只读检查（默认）")
    g.add_argument("--upload", action="store_true", help="现场打包并上传/覆盖 skill 包")
    g.add_argument("--pack-only", action="store_true", help="只生成本地包，不联网")
    a = ap.parse_args()
    mode = "upload" if a.upload else ("pack-only" if a.pack_only else "check")
    if a.out and not a.pack_only:
        ap.error("--out 只能与 --pack-only 搭配（避免误覆盖线上 site/ 包）")
    if mode != "pack-only" and not a.tag:
        ap.error("--check / --upload 需要 --tag")

    data, out = pack(a.out)
    print("[1/3] 现场打包 %s" % os.path.relpath(out, ROOT))
    print("      %d B  md5=%s  (%d 文件，含 owrt_fw.py，与仓库逐字节一致)" % (
        len(data), md5(data), len(FILES)))
    if mode == "pack-only":
        print("完成（未联网、未上传 GitHub）")
        return 0

    env = gh_env()
    try:
        assets = release_assets(a.tag, env)
    except Exception as e:
        print("[FAIL] 无法读取 Release %s：%s" % (a.tag, e))
        return 2
    print("[2/3] Release %s 现有资产：%s" % (
        a.tag, ", ".join(sorted(assets)) or "(空)"))

    fpk = [n for n in assets if n.startswith(FPK_PREFIX) and n.endswith(".fpk")]
    ok = True
    if len(fpk) < 3:
        print("      [FAIL] 三架构 FPK 不齐（当前 %d 个）" % len(fpk))
        ok = False
    else:
        print("      [PASS] 三架构 FPK：%s" % ", ".join(sorted(fpk)))

    if mode == "upload":
        gh(["release", "upload", a.tag, out, "--clobber"], env)
        print("      [PASS] 已上传/覆盖 %s" % ASSET_NAME)
        assets = release_assets(a.tag, env)

    remote = assets.get(ASSET_NAME)
    if not remote:
        print("      [FAIL] 缺少 %s（用 --upload 补上）" % ASSET_NAME)
        return 2
    with tempfile.TemporaryDirectory() as td:
        gh(["release", "download", a.tag, "--pattern", ASSET_NAME,
            "--dir", td, "--clobber"], env)
        back = open(os.path.join(td, ASSET_NAME), "rb").read()
    same = (back == data) and (remote["size"] == len(data))
    print("      [%s] %s：%d B  md5=%s  %s" % (
        "PASS" if same else "FAIL", ASSET_NAME, len(back), md5(back),
        "与本地现场包逐字节一致" if same else "与本地不一致！"))
    ok = ok and same
    print("[3/3] %s" % ("PASS 该 Release 已完整附带 skill 包（三个 FPK + skill 包）"
                        if ok else "FAIL 存在缺项"))
    return 0 if ok else 2


if __name__ == "__main__":
    sys.exit(main())
