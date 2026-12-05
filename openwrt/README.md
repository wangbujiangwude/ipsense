# ipsense · OpenWrt 移植

把飞牛 fnOS 上的「IP 动态感知」移植到 OpenWrt。两套服务**并存、互不干扰**：

| 包 | 版本 | 端口 | 形态 | 适用固件 |
|---|---|---|---|---|
| `ipsense-owrt-full` | `0.3.1-r1` | **8097** | 复用主包 UI / 服务端骨架 + OpenWrt 单独适配，**57 个 API** | iStoreOS / OpenWrt **25.12**（apk-tools 3） |
| `ipsense-owrt` | `0.2.0-r1` | **8099** | Rust 零依赖单二进制 + 内嵌页 | 25.12（`.apk`）、**24.10**（`.ipk` / opkg） |
| `luci-app-ipsense` | `0.1.0-r1` | — | `noarch` 菜单包：服务 → IP 动态感知，点开跳 8097 / 8099 | 25.12（LuCI JS 架构） |

> 红线（与主包一致）：**只观测 · 不封禁 · 不改防火墙 · 不自动处置**。
> 只维护配置、观测数据与提交单；处置交外部 agent 的 `mh` 读提交单、`fw` 执行。

## 为什么是两套

- 25.12 起 iStoreOS 换成纯 `apk-tools 3`（ADB v3 包格式、无 opkg）；24.10 及更早用 `opkg` / `.ipk`。
- 两种包格式不兼容，因此分别出包；`.apk` 已做正式 RSA 签名，`.ipk` 走 SHA-256 校验。
- 完整移植版以主包 `server/*.py` + `ui/*` 为骨架（初版 22 文件 / 12,030,077 B 复用），
  只新增 `server/owrt_sources.py`：把 `logread` / `nf_conntrack` / `ubus` 归一化成主包的 22 字段事件，
  兼容 `LogTailer` 接口，下游一行不改；`gateway.py` 增加 `IPSENSE_TCP` 分支并保留 AF_UNIX 回退。
  **2026-12-03 起不再宣称「全部逐字节一致」**：路径体系、目录选择器、诊断包、配置归一化等
  模块已做 OpenWrt 单独适配，详见下一节对照表。
- Rust 版是轻量原型：运行时唯一外部命令 `logread`，JSONL + `.seen-<date>` 持久化去重，自带 19 条 IPv6 前缀表。
- LuCI 菜单包是独立的第三个包（改菜单不必重签主包），只释放静态文件；
  `post-install` 仅清 LuCI 菜单缓存并重载 `rpcd`，不启服务、不改配置、不碰防火墙。

## 目录

```
openwrt/
├── build_apk.py / build_full_apk.py   25.12 .apk 打包（在目标机 /tmp 调 apk.static mkpkg）
├── build_ipk.py                       24.10 .ipk 打包（gzip-tar，纯 Python）
├── build_luci_app_apk.py              LuCI 菜单包 .apk（未签名 / --sign-key 两版）
├── deploy_luci_app_apk.py             菜单包真机安装 + 24 项验收
├── prepare_build_env.py               重启后重建 /tmp/apkstatic（Alpine apk-tools-static 3.0.11）
├── distribute_signing_key.py          公钥分发 + 签名信任链 / 索引 / 真机安装回归
├── deploy_apk.py                      0.2.0 部署脚本
├── keys/ipsense-signing.rsa.pub       正式签名公钥（私钥在 ~/.workbuddy/secrets，不入库）
├── feed/ipsense.adb / packages.adb    签名 feed 索引（mkndx --keys-dir）
├── ipsense-owrt/                     Rust 源码（aarch64-unknown-linux-musl，零 crate）
├── rootfs/ scripts/                  Rust 版 UCI 配置、init.d、apk 脚本
├── fullport/                         完整移植版 payload（server / ui / etc / scripts）
├── luci/                             LuCI 菜单包源码（menu.d / acl.d / view / 图标）
├── dist/                             构建产物（.gitignore 排除，走 GitHub Release 资产）
├── publish/                          上架 iStore / ASU 的物料与提交文案
│   ├── app-meta-ipsense/             app-meta Makefile + logo.png
│   ├── app_meta_pr_body.md           元数据仓库 PR 文案
│   └── istore_pr_body.md             软件包仓库 PR 文案
├── scripts/hw_matrix_probe.sh        实体设备硬件矩阵采集脚本
├── SHA256SUMS.txt                    Release 资产校验和
└── CHANGELOG.md                      更新日志
```

## OpenWrt 单独适配：飞牛特性逐项对照

飞牛版有一批依赖 **fnOS 桌面壳 / NAS 路径体系** 的特性，直接搬到 OpenWrt 会失效。
最典型的是「软件汇总日志 → 保存位置」：飞牛走 `penpal` 桌面桥 → `/app-auth/pick-file`
iframe → `picker-cb.html` 回跳；OpenWrt 是独立 TCP 顶层页面，没有父窗口、没有 `/app-auth`
路由、`fullport/ui/` 也没有 `picker-cb.html`，点按钮必然弹一个 `404: Not Found` 空白卡片。
本次给 OpenWrt **单独做一套应用内目录浏览器**，并把其余飞牛口径逐项换掉。

| 飞牛特性 | 飞牛实现 | OpenWrt 单独适配 | 状态 |
|---|---|---|---|
| 汇总日志保存位置 | 桌面壳 `pickFile` + `/app-auth/pick-file` iframe + 回跳页 | `owrtPickFolder()` 自绘模态卡片 + `GET /api/dirs` | ✅ 已适配 |
| 目录树 / 新建文件夹 | 桌面壳渲染（`creatable: true`） | 后端只读列举 + `POST /api/dirs/create` 受控 `mkdir` | ✅ 已适配 |
| 路径白名单 | `/vol\d+`、`/home`、`/mnt`、`/media` | `/etc/ipsense`、`/overlay`、`/mnt`、`/media`、`/tmp/ipsense` | ✅ 已适配 |
| 四层校验 | 绝对路径 / 归一化 / 真实目录 / 写探针 | 保留四层，错误指引改 `mkdir -p`、`ls -ld` 等 OpenWrt 操作 | ✅ 已适配 |
| 默认保存位置 | 必须用户先选，未选则不生成 | 启动准备 `/etc/ipsense/data-full/summaries`，仅未设置时填 | ✅ 已适配 |
| 事件数据源 | TRIMEVENT / auth.log / nginx combined | `OwrtPoller`（`logread` / `nf_conntrack` / `ubus` / sysfs） | ✅ 此前已适配 |
| 配置布尔归一化 | `BOOL_KEYS` 只含 fnOS 源 | 补 `owrt_mode` 等 5 个开关与 `owrt_web_log` | ✅ 已适配 |
| 诊断包 `/api/diag/export` | `/var/log/apps/`、`/vol1/@appdata/`、`app.sock` | 应用数据目录 + `IPSENSE_TCP` 监听端点 | ✅ 已适配 |
| 开机自启 / 日志保留 | fnOS 应用中心 | procd + UCI `keep_days=30`，卸载不删数据 | ✅ 此前已适配 |
| 桌面入口 / 统一鉴权 | fnOS 应用中心 + 网关票据 | LuCI 菜单包 `luci-app-ipsense`（服务 → IP 动态感知） | ✅ 此前已适配 |
| 密钥授权 / 提交单 | `keyauth.py` / `orders.py` | 后端 API 齐备，目录走 `IPSENSE_VAR` | ✅ 此前已适配 |
| 处置通道 `fw` | NAS 上执行封禁 | **明确不适用**：只观测、不封禁、不改防火墙、不自动处置 | ⛔ 红线 |
| agent CLI `mh` | AF_UNIX `app.sock` | `transport=tcp` 直连 8097 + `--platform/--fw-backend` 分派 | ✅ 已适配 |
| 8097 鉴权 | fnOS 网关票据 | 裸 TCP、局域网内无鉴权 | ⚠️ 已知风险，未改（改动会破坏 LuCI 跳转） |

目录浏览器安全边界：**只列目录名、不列文件、不读内容、不跟随越界软链**；每个路径先过
`path_allowed` + `realpath` 复核；新建只在白名单数据目录内 `mkdir`，名称限
`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`；最终保存仍走 `/api/summary/validate` 四层校验。

```bash
python build/apply_owrt_adapter.py                 # 幂等补丁，输出 build/_owrt_adapter_patch.json
python openwrt/scripts/selftest_owrt_adapter.py    # 离线专项自测，输出 build/_owrt_adapter_selftest.json
```

> 当前状态：**已真机部署**（2026-12-03，24/24 部署回归 + 22/22 端点 + 12/12 页面实点全绿）。
> 包版本已滚至 `0.3.1-r1`；自测 104/104 PASS（含 10 条直接调用网关 `api()` 的端到端断言），
> 主包 `src/app/` 零改动，skill 包随本次发版一并更新。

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
python openwrt/build_full_apk.py                       # 未签名 0.3.1-r1
python openwrt/build_full_apk.py --sign-key <私钥>     # 正式签名版
python openwrt/build_apk.py --sign-key <私钥>          # Rust 0.2.0-r1 签名版
python openwrt/build_luci_app_apk.py                   # 菜单包未签名（上架用）
python openwrt/build_luci_app_apk.py --sign-key <私钥> # 菜单包签名版（Release / 真机用）
python openwrt/build_ipk.py                            # 24.10 .ipk
```

`mkpkg --info` 只认 **`depends`** 字段名；ADB v3 输出是折叠项，看依赖要 `grep -A2`。
`apk add <文件路径>` 会钉住 `/etc/apk/world`，装完补一次 `apk add <纯包名>` 解钉。
**架构无关包在 apk-tools 3 里必须写 `noarch`**；写 opkg 的 `all` 会被判 `uninstallable`
（`all` 只是 iStore 仓库的分类目录名，不是包内 arch 字段）。

## 安装

### 25.12（apk，推荐签名版）

```sh
cp ipsense-signing.rsa.pub /etc/apk/keys/
# 方式 A：加签名源
echo 'https://raw.githubusercontent.com/wangbujiangwude/ipsense/main/openwrt/feed' >> /etc/apk/repositories
apk update && apk add ipsense-owrt-full
# 方式 B：直接装本地签名包（不需要 --allow-untrusted）
apk add ipsense-owrt-full-0.3.1-r1-signed.apk
apk add ipsense-owrt-full          # 解除 world 钉住
```

**装完先打开界面**：主包 `apk add` 的终端输出会打印
`打开入口  http://<LAN-IP>:8097/`，浏览器直接访问即可（用 `uci get network.lan.ipaddr`
可查 LAN 地址）；不需要 LuCI、不需要重启设备。

加 LuCI 菜单（服务 → IP 动态感知）：

```sh
apk add luci-app-ipsense-0.1.0-r1-signed.apk
apk add luci-app-ipsense          # 解 world 钉住
```

菜单包内置 `post-install` 钩子，会自动执行
`rm -f /tmp/luci-indexcache.*.json` 与 `/etc/init.d/rpcd reload`；
**退出并重新登录 LuCI** 后即可在「服务 → IP 动态感知」看到入口。
若仍不显示，手动补一次：

```sh
rm -f /tmp/luci-indexcache.*.json   # 让 LuCI 重建合并菜单树
/etc/init.d/rpcd reload             # 加载新的 ACL group
# 浏览器无痕窗口重新登录 LuCI
```

菜单首项「完整版 · 8097」点开直接跳 8097，同级「轻量版 · 8099」跳 8099；
两个 view 都用整页跳转而非 iframe，不受 `X-Frame-Options` / 同源限制，并保留手动链接兜底。

同版本号改内容必须 `apk del` + `apk add`（直接 add 只校验不替换）。
签名 feed 目前收录两个主包；菜单包请从 Release 直接安装，或等 iStore 上架后由商店分发。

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

## iStore 上架

真实流程是**两个官方 PR**（见 `publish/`），2026-12-03 已实际提交：

- 元数据 [istoreos/openwrt-app-meta#759](https://github.com/istoreos/openwrt-app-meta/pull/759) → `main`
- 软件包 [istoreos/istore-repo#869](https://github.com/istoreos/istore-repo/pull/869) → `pending`

两个 PR 均线上复核为 `open`、非 draft；**商店显示需上游合并 PR 并刷新索引**，
合并与审核由上游维护者控制，本项目不代劳、不伪造审核状态。

| 仓库 | 目标分支 | 内容 |
|---|---|---|
| `istoreos/istore-repo` | `pending` | 上传 3 个未签名 `.apk`：`bin/apks/all/nas_luci/`（菜单包）、`bin/apks/aarch64_generic/nas/`（两个主包） |
| `istoreos/openwrt-app-meta` | `main` | 新增 `applications/app-meta-ipsense/` 的 `Makefile` + `logo.png` |

- 元数据用 `META_DEPENDS:=+ipsense-owrt-full +ipsense-owrt +luci-app-ipsense` 装齐三个包，
  `META_LUCI_ENTRY` 指向 `/cgi-bin/luci/admin/services/ipsense`。
- 上架用**未签名**包：由 iStore 仓库索引签名后分发，避免用户设备缺我方公钥时报 `UNTRUSTED`；
  签名版与公钥留在本项目 Release 供手动安装。
- 合并前商店不显示应用；PR 合并与索引刷新由上游维护者执行，不由本项目控制。

## 验证状态（2026-12-03）

| 项目 | 结果 | 证据 |
|---|---|---|
| 正式签名 + 公钥分发 | **18/18** 断言全绿（含真机 `apk del` + 不带 `--allow-untrusted` 重装） | `build/_openwrt_signature_distribution_reinstall.json` |
| 15 个 POST-only 端点真实写入回归 | **33/33** 断言全绿，隔离沙箱、本地 stub 承接外发、公网零出站 | `build/_openwrt_post_only_write_regression.json` |
| 24.10 `.ipk` 真机实装 | **16/16** 断言全绿（官方 24.10.4 / QEMU aarch64 / 真实 `opkg install`；无 `Collected errors`、无 `wfopen`） | `build/_openwrt_2410_ipk_realverify_v2.json` |
| `.ipk` 结构与官方对照 | 全绿（三成员一致、目录条目、xdb 逐字节一致） | `build/_openwrt_2410_ipk_structure.json` |
| LuCI 菜单包真机部署 | **24/24** 断言全绿（签名安装、6 文件逐字节、菜单树 `satisfied=true`、view / 路由 200、双服务与防火墙不变） | `build/_openwrt_luci_deploy_verify.json` |
| 硬件矩阵 | 仅 QEMU 虚拟环境实测，实体路由器待设备 | `build/openwrt-hardware-matrix.html` |

主包、NAS、Cloudflare、DNS、隧道、官网零改动。
