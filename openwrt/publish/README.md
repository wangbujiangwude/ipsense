# 上架 iStore / ASU · 物料与边界

## 已备好的物料

| 物料 | 位置 | 状态 |
|---|---|---|
| 应用元数据模板 | `app-meta.json` | 已填通用字段，`store_id` / 图标 CDN 地址需按目标商店要求补 |
| PR / 提交说明 | `PR_BODY.md` | 可直接粘贴，含红线声明与验证数据 |
| 图标 | `../fullport/ui/images/icon_256.png`、`icon_64.png` | 现成，256/64 各一张 |
| 界面截图 | `../../build/openwrt-fullport-ui-real.png` | 25.12 真机 4 tab 实拍 |
| 签名包与校验和 | GitHub Release `openwrt-0.3.0-r1` | `SHA256SUMS.txt` 可 `sha256sum -c` |
| 签名公钥 | `../keys/ipsense-signing.rsa.pub` | 安装前必须导入 `/etc/apk/keys/` |
| 签名源 | `../feed/packages.adb` | 可直接作为 apk repositories 目录 |
| 硬件矩阵采集脚本 | `../scripts/hw_matrix_probe.sh` | 实体设备到手后一条命令出 JSON |
| 硬件矩阵报告 | `../../build/openwrt-hardware-matrix.html` | 已生成：实测环境 2 个（均为 QEMU）、实体路由器 0 台、判定标准与待补清单 |

## 还需要你拍板 / 由你操作

1. **目标仓库与账号**：iStore 应用商店与 OpenWrt packages feed / ASU 是不同体系，
   提交要用你自己的账号 fork + PR；我不能直接向第三方仓库发 PR。
2. **包名与分类**：iStore 侧通常要求应用名、分类、多语言简介、图标 URL、安装前依赖检查；
   `app-meta.json` 里的 `store_id` / `category` 需按商店最新模板对齐（不猜格式）。
3. **ASU**：它是「把包打进固件镜像」的构建服务，不是应用商店；
   需要上游 packages feed 收录 `ipsense-owrt`，再由 ASU 构建，当前不在本仓库能完成的范围内。
4. **签名公钥分发**：上架前要确认商店的安装脚本会导入公钥，否则用户装签名包会报 `UNTRUSTED`。
5. **实体设备矩阵**：实测环境 2 个均为 QEMU 虚拟机，**实体路由器 0 台**；上架前建议至少补 2 台（见硬件矩阵报告与判定标准）。
6. **签名源 URL 已生效**：`openwrt/` 已入 `main`，`README.md` 里的 `raw.githubusercontent.com/.../openwrt/feed` 现在可访问；但本仓库未配置 GitHub Pages / CDN，正式上架仍建议换成商店或自建源地址。

## 建议顺序

本地 Release → 自托管签名源可用 → 用小范围内网设备验证 → 再向 iStore / packages feed 提交 PR → 商店审核。

> 本目录只放物料与说明，**不代表已提交上架**；没有账号代为提交、没有伪造审核状态。
