#!/bin/sh
# ipsense OpenWrt 硬件矩阵采集（只读，不改配置 / 不装包 / 不动防火墙）
# 用法：sh hw_matrix_probe.sh > matrix.json
# 在每台待测设备上跑一次，把 JSON 汇总进 build/openwrt-hardware-matrix.html。
has() { command -v "$1" >/dev/null 2>&1; }
val() { v=$("$@" 2>/dev/null | head -1); [ -n "$v" ] && printf '%s' "$v" || printf '%s' "N/A"; }
num() { v=$("$@" 2>/dev/null | head -1); case "$v" in ''|*[!0-9]*) printf '0';; *) printf '%s' "$v";; esac; }

ver=$(grep '^VERSION=' /etc/os-release 2>/dev/null | cut -d= -f2 | tr -d '"')
[ -z "$ver" ] && ver="N/A"
id=$(grep '^ID=' /etc/os-release 2>/dev/null | cut -d= -f2 | tr -d '"')
[ -z "$id" ] && id="N/A"
board=$(cat /tmp/sysinfo/board_name 2>/dev/null || echo "N/A")
model=$(cat /tmp/sysinfo/model 2>/dev/null || echo "N/A")
mem_total=$(awk '/MemTotal/{print $2}' /proc/meminfo 2>/dev/null || echo 0)
mem_free=$(awk '/MemAvailable/{print $2}' /proc/meminfo 2>/dev/null || echo 0)
disk_free=$(df -k / 2>/dev/null | tail -1 | awk '{print $4}')
[ -z "$disk_free" ] && disk_free=0

apk_v=$(apk --version 2>/dev/null | head -1 || echo "N/A")
opkg_v=$(opkg --version 2>/dev/null | head -1 || echo "N/A")
[ -z "$apk_v" ] && apk_v="N/A"
[ -z "$opkg_v" ] && opkg_v="N/A"
py_v=$(python3 -V 2>&1 | head -1 || echo "N/A")
[ -z "$py_v" ] && py_v="N/A"

conntrack=no; [ -r /proc/net/nf_conntrack ] && conntrack=yes
nfct_bin=no; has conntrack && nfct_bin=yes
logread=no; has logread && logread=yes
ubus=no; has ubus && ubus=yes
nft=no; has nft && nft=yes
sqlite=no; has sqlite3 && sqlite=yes
jq=no; has jq && jq=yes

ipv6=$(ip -6 addr show scope global 2>/dev/null | grep -c 'inet6' || echo 0)
[ -z "$ipv6" ] && ipv6=0
fw_lines=$(nft list ruleset 2>/dev/null | wc -l)
[ -z "$fw_lines" ] && fw_lines=0
ports=$(netstat -lntp 2>/dev/null | grep -E '8097|8099' | wc -l)
[ -z "$ports" ] && ports=0
installed=$( { apk list -I 2>/dev/null; opkg list-installed 2>/dev/null; } | grep -c ipsense || echo 0)
[ -z "$installed" ] && installed=0
xdb=no; [ -f /usr/lib/ipsense/data/ip2region_v4.xdb ] || [ -f /usr/share/ipsense/ip2region_v4.xdb ] && xdb=yes
data_full=no; [ -d /etc/ipsense/data-full ] && data_full=yes
data_rust=no; [ -d /etc/ipsense/data ] && data_rust=yes

printf '{\n'
printf '  "collected_at": "%s",\n' "$(date '+%Y-%m-%dT%H:%M:%S%z' 2>/dev/null || echo N/A)"
printf '  "hostname": "%s",\n' "$(hostname 2>/dev/null || echo N/A)"
printf '  "firmware_id": "%s",\n' "$id"
printf '  "firmware_version": "%s",\n' "$ver"
printf '  "board": "%s",\n' "$board"
printf '  "model": "%s",\n' "$model"
printf '  "arch": "%s",\n' "$(uname -m 2>/dev/null || echo N/A)"
printf '  "kernel": "%s",\n' "$(uname -r 2>/dev/null || echo N/A)"
printf '  "apk_version": "%s",\n' "$apk_v"
printf '  "opkg_version": "%s",\n' "$opkg_v"
printf '  "python3": "%s",\n' "$py_v"
printf '  "mem_total_kb": %s,\n' "$mem_total"
printf '  "mem_available_kb": %s,\n' "$mem_free"
printf '  "disk_free_kb": %s,\n' "$disk_free"
printf '  "nf_conntrack_readable": "%s",\n' "$conntrack"
printf '  "conntrack_cli": "%s",\n' "$nfct_bin"
printf '  "logread": "%s",\n' "$logread"
printf '  "ubus": "%s",\n' "$ubus"
printf '  "nft": "%s",\n' "$nft"
printf '  "sqlite3_cli": "%s",\n' "$sqlite"
printf '  "jq": "%s",\n' "$jq"
printf '  "global_ipv6_addresses": %s,\n' "$ipv6"
printf '  "nft_ruleset_lines": %s,\n' "$fw_lines"
printf '  "ipsense_ports_listening": %s,\n' "$ports"
printf '  "ipsense_packages_installed": %s,\n' "$installed"
printf '  "xdb_present": "%s",\n' "$xdb"
printf '  "data_dir_full": "%s",\n' "$data_full"
printf '  "data_dir_rust": "%s"\n' "$data_rust"
printf '}\n'
