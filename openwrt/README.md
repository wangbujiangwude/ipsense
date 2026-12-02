# ipsense · OpenWrt 移植

把飞牛 fnOS 上的「IP 动态感知」移植到 OpenWrt。两套服务**并存、互不干扰**：

| 包 | 版本 | 端口 | 形态 | 适用固件 |
|---|---|---|---|---|
| `ipsense-owrt-full` | `0.3.0-r1` | **8097** | 主包 UI + 15 个 Python 模块整体复用，55 个 API | iStoreOS / OpenWrt **25.12**（apk-tools 3） |
| `ipsense-owrt` | `0.2.0-r1` | **8099** | Rust 零依赖单二进制 + 内嵌页 | 25.12（`.apk`）、**24.10**（`.ipk` / opkg） |

> 红线（与主包一致）：**只观测 · 不封禁 · 不改防火墙 · 不自动处置**。
> 只维护配置、观测数据与提交单；处置交外部 agent 的 `mh` 读提交单、`fw` 执行。

## 为什么是两套

- 25.12 起 iStoreOS 换成纯 `apk-tools 3`（ADB v3 包格式、无 opkg）；24.10 及更早用 `opkg` / `.ipk`。
- 两种包格式不兼容，因此分别出包；`.apk` 已做正式 RSA 签名，`.ipk` 走 SHA-256 校验。
- 完整移植版复用主包 `server/*.py` + `ui/*`（22 文件 / 12,030,077 B 逐字节一致），只新增
  `server/owrt_sources.py`：把 `logread` / `nf_conntrack` / `ubus` 归一化成主包的 22 字段事件，
  兼容 `LogTailer` 接口，下游一行不改；`gateway.py` 增加 `IPSENSE_TCP` 分支并保留 AF_UNIX 回退。
- Rust 版是轻量原型：运行时唯一外部命令 `logread`，JSONL + `.seen-<date>` 持久化去重，自带 19 条 IPv6 前缀表。

## 目录

```
openwrt/
├── build_apk.py / build_full_apk.py   25.12 .apk 打包（在目标机 /tmp 调 apk.static mkpkg）
├── build_ipk.py                       24.10 .ipk 打包（gzip-tar，纯 Python）
├── prepare_build_env.py               重启后重建 /tmp/apkstatic（Alpine apk-tools-static 3.0.11）
├── distribute_signing_key.py          公钥分发 + 签名信任链 / 索引 / 真机安装回归
├── deploy_apk.py                      0.2.0 部署脚本
├── keys/ipsense-signing.rsa.pub       正式签名公钥（私钥在 ~/.workbuddy/secrets，不入库）
├── feed/ipsense.adb / packages.adb    签名 feed 索引（mkndx --keys-dir）
├── ipsense-owrt/                     Rust 源码（aarch64-unknown-linux-musl，零 crate）
├── rootfs/ scripts/                  Rust 版 UCI 配置、init.d、apk 脚本
├── fullport/                         完整移植版 payload（server / ui / etc / scripts）
├── dist/                             构建产物（.gitignore 排除，走 GitHub Release 资产）
├── publish/                          上架 iStore / ASU 的物料与提交文案
├── scripts/hw_matrix_probe.sh        实体设备硬件矩阵采集脚本
├── SHA256SUMS.txt                    Release 资产校验和
└── CHANGELOG.md                      更新日志
```

## 构建

目标机：`aarch64_generic` / musl。交叉编译无需 SDK：

```bash
rustup target add aarch64-unknown-linux-musl
# .cargo/config.toml 指定 rust-lld + link-self-contained=yes
cargo build --release --offline        # 必须带 --offline，否则会卡联网
```

打包需要 Alpine `apk-tools-static-3.0.11` 的 `sbin/apk.static`（目标机自带 `apk 3.0.5` **没有 `mkpkg`**）：

```bash
python openwrt/prepare_build_env.py                    # 重启后重建 /tmp/apkstatic
python openwrt/build_full_apk.py                       # 未签名 0.3.0-r1
python openwrt/build_full_apk.py --sign-key <私钥>     # 正式签名版
python openwrt/build_apk.py --sign-key <私钥>          # Rust 0.2.0-r1 签名版
python openwrt/build_ipk.py                            # 24.10 .ipk
```

`mkpkg --info` 只认 **`depends`** 字段名；ADB v3 输出是折叠项，看依赖要 `grep -A2`。
`apk add <文件路径>` 会钉住 `/etc/apk/world`，装完补一次 `apk add <纯包名>` 解钉。

## 安装

### 25.12（apk，推荐签名版）

```sh
cp ipsense-signing.rsa.pub /etc/apk/keys/
# 方式 A：加签名源
echo 'https://raw.githubusercontent.com/wangbujiangwude/ipsense-fnos/main/openwrt/feed' >> /etc/apk/repositories
apk update && apk add ipsense-owrt-full
# 方式 B：直接装本地签名包（不需要 --allow-untrusted）
apk add ipsense-owrt-full-0.3.0-r1-signed.apk
apk add ipsense-owrt-full          # 解除 world 钉住
```

同版本号改内容必须 `apk del` + `apk add`（直接 add 只校验不替换）。

### 24.10（opkg）

```sh
opkg install ipsense-owrt_0.2.0-r1_aarch64_generic.ipk
```

> **24.10 包格式**：官方 24.10 的 `.ipk` 是 **gzip tar**（外层 `./debian-binary`、
> `./data.tar.gz`、`./control.tar.gz`），不是 Debian `ar` 归档；
> `data.tar.gz` 必须带目录条目，否则 opkg 不会创建父目录、离线库写不进去。
> 这两点由 `build/verify_openwrt_2410_ipk_v2.py` 在官方 24.10.4 真机（QEMU aarch64）实测确认，
> 最终版 16/16 断言全绿：`Installing` / `Configuring` / `OPKG_RC=0`，
> 二进制、init.d、config、xdb 四项齐备且 xdb 与源逐字节一致，防火墙行数前后不变。

## 数据隔离与回退

- 完整版数据目录 `/etc/ipsense/data-full`，Rust 版 `/etc/ipsense/data`，互不覆盖。
- 卸载 `pre-deinstall` 只停服务并保留数据；回退：`apk del ipsense-owrt-full`（Rust 版不动），
  或装回 `ipsense-owrt-0.1.0-r1.apk`（最旧回退包）。
- 卸载重装不会动防火墙；验收须屏蔽 `packets \d+ bytes \d+` 后比**归一化**哈希（counter 会随流量递增）。

## 验证状态（2026-12-02）

| 项目 | 结果 | 证据 |
|---|---|---|
| 正式签名 + 公钥分发 | **18/18** 断言全绿（含真机 `apk del` + 不带 `--allow-untrusted` 重装） | `build/_openwrt_signature_distribution_reinstall.json` |
| 15 个 POST-only 端点真实写入回归 | **33/33** 断言全绿，隔离沙箱、本地 stub 承接外发、公网零出站 | `build/_openwrt_post_only_write_regression.json` |
| 24.10 `.ipk` 真机实装 | **16/16** 断言全绿（官方 24.10.4 / QEMU aarch64 / 真实 `opkg install`；无 `Collected errors`、无 `wfopen`） | `build/_openwrt_2410_ipk_realverify_v2.json` |
| `.ipk` 结构与官方对照 | 全绿（三成员一致、目录条目、xdb 逐字节一致） | `build/_openwrt_2410_ipk_structure.json` |
| 硬件矩阵 | 仅 QEMU 虚拟环境实测，实体路由器待设备 | `build/openwrt-hardware-matrix.html` |

主包、NAS、Cloudflare、DNS、隧道、官网零改动。
