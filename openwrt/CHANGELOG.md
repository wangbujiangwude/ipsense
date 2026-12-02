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
