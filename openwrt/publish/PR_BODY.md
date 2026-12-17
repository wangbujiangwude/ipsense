# ipsense for OpenWrt — 收录申请

## 应用是什么

「IP 动态感知」的 OpenWrt 移植版：把设备上的 `logread` / `nf_conntrack` / `ubus` 事件
归一化成统一记录，离线 `ip2region` 判定归属地，提供 5 个 tab 的地图与统计界面。
沿用主包前端与全部 61 个 API（2.0.2 起），下游无需改动。

## 红线（请在审核时一并确认）

- **只观测 · 不封禁 · 不改防火墙 · 不自动处置**。
- 不写 `nft` / `iptables` 规则，不调 `fw`，不改 dnsmasq，不自动执行处置。
- 预警通道为纯外发，只读观测数据；提交单由外部 agent 通过 `mh` 读取，处置由 `fw` 执行。
- 不联网做归属裁决（离线库随包自带），`ip.sb` 仅作参考，不依赖公网回调。

## 包与版本

| 包 | 版本 | 端口 | 适用固件 |
|---|---|---|---|
| `ipsense-owrt-full` | `2.0.2` | 8097 | 25.12 / apk-tools 3 |
| `ipsense-owrt` | `0.3.0-r1` | 8099 | 25.12（`.apk`）、24.10（`.ipk`） |

两个主包已彻底拆包：各自自带 LuCI 菜单 / ACL / 服务控制页，路径零冲突，可单独或并存安装；
`luci-app-ipsense` 仅保留为旧安装的兼容入口（`0.1.1-r1`，非必需）。
两者可并存，数据目录分别为 `/etc/ipsense/data-full` 与 `/etc/ipsense/data`。
卸载只停服务、保留观测数据。

## 安装

```sh
cp ipsense-signing.rsa.pub /etc/apk/keys/
apk add ipsense-owrt-full-2.0.2-signed.apk
apk add ipsense-owrt-full          # 解 world 钉住
# 轻量版（可选）
apk add ipsense-owrt-0.3.0-r1-signed.apk
apk add ipsense-owrt
```

24.10：`opkg install ipsense-owrt_0.3.0-r1_aarch64_generic.ipk`。

## 验证情况（2026-12-17）

- 真机（OpenWrt 25.12，aarch64）三个包并存安装成功：部署回归 54 项断言全绿（post 37/37 PASS），
  双服务 8097 / 8099 均 HTTP 200，`/api/health` 返回 `VERSION = "2.0.2"`，`/api/net/*` 四个只读接口均 200。
- 正式签名 + 公钥分发：18/18 断言，含真机 `apk del` 后不带 `--allow-untrusted` 重装成功。
- 15 个 POST-only 端点：33/33 断言，隔离沙箱真实写入，公网零出站，防火墙归一化哈希不变。
- 24.10：官方 24.10.4（QEMU aarch64）用真实 `opkg install` 实装成功，最终版 **16/16** 断言
  （无 `Collected errors`、无 `wfopen`、xdb 逐字节一致、防火墙行数不变）；
  期间修正了两处打包格式问题（`ar` → gzip tar、`data.tar.gz` 缺目录条目）。
- 此前一轮 55 个 API 中 40 个 GET 逐端点实测非 404、15 个 POST-only 已做真实写入回归；
  0.3.1-r1 新增 2 个目录浏览 API（共 57），2.0.2 新增 4 个连接与流量只读接口（共 61）。
- 硬件矩阵：实测环境 2 个均为 QEMU 虚拟机，**实体路由器 0 台**；已附采集脚本与逐项判定标准，待补设备。

## 附件

Release `v2.0.2`：fnOS 主包 `ipsense_2.0.2_all.fpk`、OpenWrt 完整版 / 轻量版签名 `.apk`、
兼容入口 `.apk`、24.10 `.ipk`、签名索引、公钥、`SHA256SUMS.txt`、skill 包 `ipsense-agent-bridge.zip`。

> 本文件是提交文案模板，需由仓库所有者在目标商店 / packages feed 仓库实际发起 PR。
