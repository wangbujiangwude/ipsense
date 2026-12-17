# 上架 iStore · 提交状态

## 已提交（2026-12-03）· 2026-12-04 同步到 0.3.1-r1 · 2026-12-17 同步到 2.0.2 / 0.3.0-r1 / 0.1.1-r1

iStore 的真实上架路径是**两个官方 PR**；本次均用账号 `wangbujiangwude` fork 后提交，线上复核为 `open`、非 draft：

| 仓库 | PR | 目标分支 | 内容 |
|---|---|---|---|
| `istoreos/openwrt-app-meta` | [#759](https://github.com/istoreos/openwrt-app-meta/pull/759) | `main` | `applications/app-meta-ipsense/` 的 `Makefile` + `logo.png` |
| `istoreos/istore-repo` | [#869](https://github.com/istoreos/istore-repo/pull/869) | `pending` | 3 个未签名 `.apk`（菜单包 + 两个主包） |

上传路径遵循仓库 README：`bin/apks/all/nas_luci/` 放 `noarch` 菜单包，
`bin/apks/aarch64_generic/nas/` 放两个主包；文件名带版本号、仓库内无重名。
PR 正文按官方模板填写，附开源仓库地址、验证数据与另一个 PR 的链接。

> **边界**：PR 提交 ≠ 已上架。商店要等上游维护者合并 PR、生成并签名索引后才显示应用；
> 合并与审核由上游控制，本项目不代劳、也不伪造审核状态。

## 物料清单

| 物料 | 位置 | 状态 |
|---|---|---|
| 应用元数据 | `app-meta-ipsense/Makefile`、`logo.png` | 已按官方字段提交（256px / 3,610 B 图标） |
| 元数据 PR 正文 | `app_meta_pr_body.md` | 已提交，正文已回填软件包 PR 号 |
| 软件包 PR 正文 | `istore_pr_body.md` | 已提交，正文已回填元数据 PR 链接 |
| 通用 PR 说明（旧） | `PR_BODY.md` | 保留作背景说明，实际提交以上面两份为准 |
| 元数据模板（旧） | `app-meta.json` | 早期占位模板，已被官方 Makefile 取代 |
| 签名包与校验和 | GitHub Release `v2.0.2`（旧 `openwrt-0.3.1-r1` 保留） | `SHA256SUMS.txt` 9 条，可 `sha256sum -c` |
| 签名公钥 | `../keys/ipsense-signing.rsa.pub` | 手动安装签名版前导入 `/etc/apk/keys/` |
| 签名源 | `../feed/packages.adb` | 收录两个主包；菜单包走 Release 或商店 |
| 界面截图 | `../../build/openwrt-fullport-ui-real.png` | 25.12 真机 5 tab 实拍（旧图 4 tab） |
| 硬件矩阵脚本 / 报告 | `../scripts/hw_matrix_probe.sh`、`../../build/openwrt-hardware-matrix.html` | 实测环境 2 个均为 QEMU，实体路由器 0 台 |

## 为什么上传未签名包

iStore 仓库用自己的 `istore-apk.pem` 对索引签名后分发。若上传我方签名包而用户设备没有
`/etc/apk/keys/ipsense-signing.rsa.pub`，`apk add` 会报 `UNTRUSTED`。因此商店侧统一用未签名构建，
签名版与公钥留在本项目 Release 供手动安装与信任链验证。

## 尚未做 / 不由本项目控制

1. **上游合并与索引刷新**：两个 PR 目前 `open`，需维护者审核合并；合并后商店才会出现卡片。
2. **ASU**：它是「把包打进固件镜像」的构建服务，不是应用商店；需上游 packages feed 收录
   `ipsense-owrt`，本次未提交、未上架。
3. **实体设备矩阵**：实测环境 2 个均为 QEMU 虚拟机，实体路由器 0 台；接入设备后跑
   `hw_matrix_probe.sh` 补数据。
4. **签名源**：`openwrt/feed` 已入 `main`，但仓库未配置 GitHub Pages / CDN；
   正式大规模分发建议换成商店源或自建源地址。
5. **LinkEase 桌面注册**：`/usr/share/linkease/apps.d/` 的新规范仍在迁移中，
   本包未注册桌面清单；商店入口由 `META_LUCI_ENTRY` 提供。

## 2026-12-04 版本同步（0.3.0-r1 → 0.3.1-r1）

两个 PR 仍 `open`、上游零评论。本次把软件包 PR 里的完整版主包换成重新构建的
`ipsense-owrt-full-0.3.1-r1.apk`（未签名，4,662,953 B，sha256 `37f33d70435e0325`），
元数据 `Makefile` 的 `PKG_VERSION` 同步为 `0.3.1`，两个 PR 正文与本地物料统一到
0.3.1-r1 与 57 API 口径。

未签名包基于当前 `main`（`6c38396`，含仓库改名后的链接修正），与 Release
`0.3.1-r1-signed.apk` 文件清单完全一致（27 文件），仅 `diag.py` / `rtlog.py` /
`ui/index.html` 三个文件的仓库链接文案不同，24/27 逐字节一致；版本号、依赖
（`python3`）与文件数相同。

> 首次提交脚本 `../../build/submit_istore_prs.py` 仍写死 `0.3.0-r1`，仅作历史记录，
> 不要重复执行；0.3.1-r1 同步用 `../../build/sync_istore_prs_031r1.py`，
> 本次 2.0.2 同步用 `../../build/sync_istore_prs_202.py`。

## 2026-12-17 版本同步（拆包 + 2.0.2）

两个 PR 仍 `open`、上游零评论。本次同步内容：

- 软件包 PR 里的三个未签名包整体换新：`ipsense-owrt-full-2.0.2.apk`（5,151,183 B）、
  `ipsense-owrt-0.3.0-r1.apk`（4,578,124 B）、`luci-app-ipsense-0.1.1-r1.apk`（6,151 B），
  旧的 `0.3.1-r1` / `0.2.0-r1` / `0.1.0-r1` 三个包从 PR 删除。
- 元数据 `Makefile`：`PKG_VERSION` 同步为 `2.0.2`，`META_DEPENDS` 去掉 `luci-app-ipsense`
  （两个主包已各自自带 LuCI 菜单），`META_LUCI_ENTRY` 改为 `/cgi-bin/luci/admin/services/ipsense-full`。
- 两个 PR 正文与本地物料统一到 2.0.2 / 0.3.0-r1 / 0.1.1-r1 与 61 API 口径。
- 完整版与轻量版彻底拆包：各自带 LuCI 菜单 / ACL / 服务控制页，可单独或并存安装。

