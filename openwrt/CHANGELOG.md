## LuCI 菜单包

**0.1.0-r1（当前版本）**

- 🆕 新增 `luci-app-ipsense`，服务菜单点开直达 `8097` 完整版
- 🆕 同级提供「轻量版 · `8099`」入口，view 带手动链接兜底
- 🆕 提供 `app-meta-ipsense` 元数据与 256px 图标，供 iStore 上架
- 🧩 架构改用 `noarch`，写 `all` 会被 apk 判 `uninstallable`
- 🧩 菜单独立成包，不重签主包、不动双服务与数据目录

## OpenWrt 移植

**0.3.0-r1（当前版本）**

- 🆕 主包 UI 与 55 个 API 完整移植，独立端口 `8097`
- 🆕 `OwrtPoller` 归一化 `logread` / `nf_conntrack` / `ubus` 事件
- 🆕 正式 RSA 签名与公钥分发，附签名 feed 索引 `ipsense.adb`
- 🆕 15 个 POST-only 端点完成隔离沙箱真实写入回归
- 🧩 数据目录隔离为 `/etc/ipsense/data-full`，与 Rust 版并存
- 🧩 `gateway.py` 增加 `IPSENSE_TCP` 分支并保留 AF_UNIX 回退
- 🐛 修复顶部误显示「0 路数据源」与设置页来源口径

**0.2.0-r1**

- 🆕 Rust 零依赖单二进制原型，独立端口 `8099` 与内嵌页
- 🆕 增加 `logread` 事件源与 19 条 IPv6 前缀表
- 🆕 新增 24.10 `opkg` 的 `.ipk` 打包链路
- 🐛 JSONL 加 `.seen-<date>` 持久化去重，修「重启后事件重复」
- 🐛 24.10 真机实测把 `.ipk` 从 `ar` 改为官方 gzip tar 格式
- 🐛 `data.tar.gz` 补目录条目，离线 IP 库可正常落盘
- 🧩 签名链路改用 `mkpkg --sign-key`，索引用 `mkndx --keys-dir`

**0.1.0-r1**

- 仅 conntrack 一路的最小原型，留作最旧回退包。
