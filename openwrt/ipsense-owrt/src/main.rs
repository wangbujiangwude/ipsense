// ipsense-owrt 0.2.0 — OpenWrt 移植 B 路线垂直切片原型
//
// 设计约束（与主包红线一致）：
//   * 只观测：仅只读 /proc/net/nf_conntrack 与 logread 输出，绝不写入防火墙 /
//     nftables / iptables，不封禁、不处置、不修改任何系统配置。
//   * 零外部 crate、零 C 依赖：纯 Rust 标准库，静态 musl aarch64 二进制。
//   * 完全离线：归属查询只用随包的 ip2region v4 xdb，不联网、无在线回源。
//   * 合规：中国香港 / 中国澳门 / 中国台湾一律归入「中国」，不作为国家或境外展示。
//
// 0.2.0 增量（六项待拍板里的 ① ② ③）：
//   * ① UI 维持独立端口内嵌页（不引入 LuCI / lua 依赖），页面补「事件来源」列。
//   * ② 新增只读日志事件源：logread 中的 dropbear 认证 / dnsmasq 事件；
//     IPv6 归属由 5 段前缀扩展为前缀表（仍是粗判，非完整库）。
//   * ③ 去重集合持久化到按天 .seen 文件，重启/升级不再重复写库；存储仍是 JSONL。
//
// 命令参数由 /etc/init.d/ipsense 从 UCI 读入后传入，本程序不依赖任何配置文件格式。

use std::collections::HashSet;
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const VERSION: &str = "0.2.0";
const INDEX_LEN: usize = 14;
const HEADER_LEN: usize = 256;
const SEEN_MAX_KEYS: usize = 200000;

// ---------------------------------------------------------------- 配置

#[derive(Clone, Debug)]
struct Config {
    bind: String,
    port: u16,
    data_dir: String,
    xdb_path: String,
    interval: u64,
    keep_days: u32,
    log_sources: bool,
    once: bool,
    check: bool,
    verbose: bool,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            bind: "0.0.0.0".into(),
            port: 8099,
            data_dir: "/etc/ipsense/data".into(),
            xdb_path: "/usr/share/ipsense/ip2region_v4.xdb".into(),
            interval: 30,
            keep_days: 30,
            log_sources: true,
            once: false,
            check: false,
            verbose: false,
        }
    }
}

fn parse_args() -> Config {
    let mut c = Config::default();
    let mut it = env::args().skip(1);
    while let Some(a) = it.next() {
        match a.as_str() {
            "--port" => if let Some(v) = it.next() { c.port = v.parse().unwrap_or(8099); },
            "--bind" => if let Some(v) = it.next() { c.bind = v; },
            "--data" => if let Some(v) = it.next() { c.data_dir = v; },
            "--xdb" => if let Some(v) = it.next() { c.xdb_path = v; },
            "--interval" => if let Some(v) = it.next() { c.interval = v.parse().unwrap_or(30).max(1); },
            "--keep-days" => if let Some(v) = it.next() { c.keep_days = v.parse().unwrap_or(30); },
            "--no-log" => c.log_sources = false,
            "--once" => c.once = true,
            "--check" => c.check = true,
            "--verbose" | "-v" => c.verbose = true,
            "--version" | "-V" => { println!("ipsense-owrt {}", VERSION); std::process::exit(0); }
            "--help" | "-h" => { print_usage(); std::process::exit(0); }
            other => eprintln!("unknown arg: {}", other),
        }
    }
    c
}

fn print_usage() {
    println!("ipsense-owrt {} — observe-only conntrack/IP geo collector for OpenWrt", VERSION);
    println!("  --port N          HTTP port (default 8099, avoids uhttpd 80/443)");
    println!("  --bind ADDR       listen address (default 0.0.0.0)");
    println!("  --data DIR        daily JSONL store (default /etc/ipsense/data)");
    println!("  --xdb FILE        ip2region v4 xdb (default /usr/share/ipsense/ip2region_v4.xdb)");
    println!("  --interval SEC    conntrack poll interval (default 30)");
    println!("  --keep-days N     retention window for daily files (default 30)");
    println!("  --no-log          disable read-only logread event sources (default: enabled)");
    println!("  --once            collect one round then exit (no HTTP)");
    println!("  --check           self-check environment + geo lookups, then exit");
    println!("  --verbose         log each collected event");
}

// ---------------------------------------------------------------- 时间（Asia/Shanghai 固定 +8，无 DST）

fn now_secs() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() as i64
}

/// Howard Hinnant civil_from_days：把「自 1970-01-01 的天数」换成 (年,月,日)。
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    (y + if m <= 2 { 1 } else { 0 }, m, d)
}

fn local_parts() -> (i64, i32, u32, u32, u32, u32, u32) {
    let s = now_secs();
    let l = s + 8 * 3600;
    let days = l.div_euclid(86400);
    let rem = l.rem_euclid(86400);
    let (y, m, d) = civil_from_days(days);
    (s, y as i32, m as u32, d as u32,
     (rem / 3600) as u32, ((rem % 3600) / 60) as u32, (rem % 60) as u32)
}

fn date_str() -> String {
    let (_, y, m, d, _, _, _) = local_parts();
    format!("{:04}-{:02}-{:02}", y, m, d)
}

fn ts_str() -> String {
    let (_, y, m, d, h, mi, s) = local_parts();
    format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}", y, m, d, h, mi, s)
}

// ---------------------------------------------------------------- JSON 小工具

fn jesc(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 8);
    for ch in s.chars() {
        match ch {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            '\r' => o.push_str("\\r"),
            '\t' => o.push_str("\\t"),
            c if (c as u32) < 0x20 => o.push_str(&format!("\\u{:04x}", c as u32)),
            c => o.push(c),
        }
    }
    o
}

fn jstr(s: &str) -> String { format!("\"{}\"", jesc(s)) }
fn jopt(v: Option<f64>) -> String { match v { Some(x) => format!("{:.4}", x), None => "null".into() } }

// ---------------------------------------------------------------- IP 工具

fn parse_v4(ip: &str) -> Option<u32> {
    let mut n: u32 = 0;
    let mut cnt = 0;
    for p in ip.split('.') {
        if p.is_empty() { return None; }
        let v: u32 = p.parse().ok()?;
        if v > 255 { return None; }
        n = (n << 8) | v;
        cnt += 1;
    }
    if cnt == 4 { Some(n) } else { None }
}

fn is_ipv6(s: &str) -> bool { s.contains(':') }

/// 私网 / 回环 / 链路本地 / 组播 / 保留地址 —— 这些不是「外部访客」，不入库。
fn is_private(ip: &str) -> bool {
    if is_ipv6(ip) {
        let l = ip.to_ascii_lowercase();
        if l == "::1" || l == "::" { return true; }
        let h = l.trim_start_matches(':');
        let head = &h[..h.len().min(4)];
        if head.starts_with("fc") || head.starts_with("fd") { return true; } // ULA fc00::/7
        if head.starts_with("fe8") || head.starts_with("fe9")
            || head.starts_with("fea") || head.starts_with("feb") { return true; } // fe80::/10
        if head.starts_with("ff") { return true; } // 组播
        if l.starts_with("2001:db8") { return true; } // 文档保留
        return false;
    }
    match parse_v4(ip) {
        None => true,
        Some(n) => {
            let a = (n >> 24) as u8;
            let b = (n >> 16) as u8;
            if a == 10 || a == 127 || a == 0 || a == 255 { return true; }
            if a == 192 && b == 168 { return true; }
            if a == 172 && (16..=31).contains(&b) { return true; }
            if a == 169 && b == 254 { return true; }
            if a == 100 && (64..=127).contains(&b) { return true; } // CGNAT
            if (224..=239).contains(&a) { return true; } // 组播
            false
        }
    }
}

// ---------------------------------------------------------------- 归属数据（精简坐标表）

static PROV: &[(&str, f64, f64)] = &[
    ("北京市", 39.90, 116.41), ("天津市", 39.08, 117.20), ("上海市", 31.23, 121.47),
    ("重庆市", 29.56, 106.55), ("河北省", 38.04, 114.51), ("山西省", 37.87, 112.55),
    ("辽宁省", 41.80, 123.43), ("吉林省", 43.82, 125.32), ("黑龙江省", 45.80, 126.53),
    ("江苏省", 32.06, 118.80), ("浙江省", 30.27, 120.15), ("安徽省", 31.82, 117.23),
    ("福建省", 26.07, 119.30), ("江西省", 28.68, 115.86), ("山东省", 36.65, 117.12),
    ("河南省", 34.75, 113.63), ("湖北省", 30.58, 114.30), ("湖南省", 28.23, 112.94),
    ("广东省", 23.13, 113.26), ("海南省", 20.04, 110.20), ("四川省", 30.57, 104.07),
    ("贵州省", 26.65, 106.63), ("云南省", 25.04, 102.71), ("陕西省", 34.34, 108.94),
    ("甘肃省", 36.06, 103.83), ("青海省", 36.62, 101.78),
    ("内蒙古自治区", 40.84, 111.75), ("广西壮族自治区", 22.82, 108.32),
    ("西藏自治区", 29.65, 91.13), ("宁夏回族自治区", 38.49, 106.23),
    ("新疆维吾尔自治区", 43.83, 87.62),
    ("中国香港", 22.32, 114.17), ("中国澳门", 22.20, 113.54), ("中国台湾", 23.70, 120.96),
];

static COUNTRY: &[(&str, f64, f64)] = &[
    ("中国", 35.86, 104.20), ("美国", 39.83, -98.58), ("日本", 36.20, 138.25),
    ("韩国", 36.50, 127.90), ("德国", 51.17, 10.45), ("英国", 54.00, -2.00),
    ("法国", 46.60, 2.50), ("荷兰", 52.13, 5.29), ("俄罗斯", 61.52, 105.32),
    ("新加坡", 1.35, 103.82), ("印度", 22.00, 79.00), ("加拿大", 56.13, -106.35),
    ("澳大利亚", -25.27, 133.78), ("巴西", -14.24, -51.93), ("意大利", 42.83, 12.57),
    ("西班牙", 40.46, -3.75), ("乌克兰", 48.38, 31.17), ("土耳其", 38.96, 35.24),
    ("越南", 16.00, 107.50), ("泰国", 15.87, 100.99), ("印度尼西亚", -2.55, 118.02),
    ("马来西亚", 4.21, 101.98), ("菲律宾", 12.88, 121.77), ("巴基斯坦", 30.38, 69.35),
    ("南非", -30.56, 22.94), ("埃及", 26.82, 30.80), ("瑞典", 60.13, 18.64),
];

/// IPv6 归属前缀表（②）：只做国家级 / 运营商级粗判，**不是完整归属库**。
/// 顺序即优先级（长前缀在前）；未命中一律标「境外·IPv6」，不臆造具体国家。
/// 若要升级为完整库，见报告 ④：随包引入 ip2region v6 xdb 或 GeoLite2 mmdb。
static V6_PREFIX: &[(&str, &str, &str)] = &[
    ("2001:da8", "中国", "教育网 CERNET2"),
    ("2001:250", "中国", "中国科技网"),
    ("2001:cc0", "中国", "中国科技网"),
    ("2408", "中国", "中国移动"),
    ("2409", "中国", "中国联通"),
    ("240a", "中国", "中国电信"),
    ("240d", "中国", "中国广电"),
    ("240e", "中国", "中国电信"),
    ("240c", "中国", "中国教育网"),
    ("2001:4860", "美国", "Google"),
    ("2606:4700", "美国", "Cloudflare"),
    ("2a00", "境外", "欧洲 RIPE"),
    ("2a01", "境外", "欧洲 RIPE"),
    ("2a02", "境外", "欧洲 RIPE"),
    ("2600", "境外", "北美 ARIN"),
    ("2601", "境外", "北美 ARIN"),
    ("2607", "境外", "北美 ARIN"),
    ("2800", "境外", "拉美 LACNIC"),
    ("2c00", "境外", "非洲 AfriNIC"),
];

/// xdb 的 ISO 列 / 英文名归一为中文；港澳台一律属中国。
fn norm_country(raw: &str, iso: &str) -> String {
    let iso = iso.trim().to_ascii_uppercase();
    let c = match iso.as_str() {
        "CN" => "中国", "US" => "美国", "JP" => "日本", "KR" => "韩国", "DE" => "德国",
        "GB" => "英国", "FR" => "法国", "NL" => "荷兰", "RU" => "俄罗斯", "SG" => "新加坡",
        "IN" => "印度", "CA" => "加拿大", "AU" => "澳大利亚", "BR" => "巴西", "IT" => "意大利",
        "ES" => "西班牙", "UA" => "乌克兰", "TR" => "土耳其", "VN" => "越南", "TH" => "泰国",
        "ID" => "印度尼西亚", "MY" => "马来西亚", "PH" => "菲律宾", "PK" => "巴基斯坦",
        "ZA" => "南非", "EG" => "埃及", "SE" => "瑞典",
        "HK" | "MO" | "TW" => "中国",
        _ => "",
    };
    if !c.is_empty() { return c.into(); }
    let l = raw.to_ascii_lowercase();
    let alias = match l.as_str() {
        "china" => "中国", "united states" => "美国", "united kingdom" => "英国",
        "japan" => "日本", "south korea" | "korea" => "韩国", "germany" => "德国",
        "france" => "法国", "netherlands" => "荷兰", "russia" => "俄罗斯",
        "singapore" => "新加坡", "india" => "印度", "canada" => "加拿大",
        "australia" => "澳大利亚", "brazil" => "巴西", "hong kong" | "hongkong" | "香港" | "香港特别行政区" => "中国香港",
        "macao" | "macau" | "澳门" | "澳门特别行政区" => "中国澳门",
        "taiwan" | "台湾" | "台湾省" => "中国台湾",
        _ => "",
    };
    if !alias.is_empty() { return alias.into(); }
    raw.trim().to_string()
}

fn province_key(name: &str) -> String {
    let n = name.trim();
    if n.is_empty() { return String::new(); }
    for &(k, _, _) in PROV { if k == n { return k.into(); } }
    for &(k, _, _) in PROV {
        let short = k.replace("省", "").replace("市", "").replace("自治区", "")
            .replace("壮族", "").replace("回族", "").replace("维吾尔", "").replace("特别行政", "");
        let q = n.replace("省", "").replace("市", "");
        if q.starts_with(&short) || short.starts_with(&q) { return k.into(); }
    }
    n.into()
}

// ---------------------------------------------------------------- xdb 只读查询

struct Xdb {
    buf: Vec<u8>,
    start: usize,
    count: usize,
}

impl Xdb {
    fn open(path: &str) -> io::Result<Xdb> {
        let buf = fs::read(path)?;
        if buf.len() < HEADER_LEN + INDEX_LEN { return Err(io::Error::new(io::ErrorKind::InvalidData, "xdb too small")); }
        let u32le = |o: usize| -> u32 {
            u32::from_le_bytes([buf[o], buf[o + 1], buf[o + 2], buf[o + 3]])
        };
        let start = u32le(8) as usize;
        let end = u32le(12) as usize;
        if end <= start || end > buf.len() || (end - start) % INDEX_LEN != 0 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "bad xdb index range"));
        }
        Ok(Xdb { buf, start, count: (end - start) / INDEX_LEN })
    }

    fn version(&self) -> u16 {
        u16::from_le_bytes([self.buf[0], self.buf[1]])
    }

    fn search_raw(&self, ip: &str) -> Option<String> {
        let n = parse_v4(ip)?;
        let mut lo: usize = 0;
        let mut hi: usize = self.count.saturating_sub(1);
        while lo <= hi {
            let mid = (lo + hi) / 2;
            let off = self.start + mid * INDEX_LEN;
            if off + INDEX_LEN > self.buf.len() { return None; }
            let b = &self.buf;
            let sip = u32::from_le_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]]);
            let eip = u32::from_le_bytes([b[off + 4], b[off + 5], b[off + 6], b[off + 7]]);
            let dlen = u16::from_le_bytes([b[off + 8], b[off + 9]]) as usize;
            let dptr = u32::from_le_bytes([b[off + 10], b[off + 11], b[off + 12], b[off + 13]]) as usize;
            if n < sip {
                if mid == 0 { break; }
                hi = mid - 1;
            } else if n > eip {
                lo = mid + 1;
            } else {
                if dptr + dlen > b.len() { return None; }
                return Some(String::from_utf8_lossy(&b[dptr..dptr + dlen]).into_owned());
            }
        }
        None
    }
}

#[derive(Clone, Debug)]
struct GeoInfo {
    country: String,
    province: String,
    city: String,
    isp: String,
    scope: String,
    label: String,
    lat: Option<f64>,
    lng: Option<f64>,
    ipver: u8,
    source: String,
}

impl GeoInfo {
    fn empty(ip: &str) -> Self {
        let p = is_private(ip);
        GeoInfo {
            country: String::new(), province: String::new(), city: String::new(), isp: String::new(),
            scope: if p { "private" } else { "unknown" }.into(),
            label: if p { "内网地址" } else { "未知归属" }.into(),
            lat: None, lng: None, ipver: if is_ipv6(ip) { 6 } else { 4 },
            source: if p { "private" } else { "none" }.into(),
        }
    }
}

struct Geo { xdb: Option<Xdb> }

impl Geo {
    fn open(path: &str) -> Geo {
        match Xdb::open(path) {
            Ok(x) => { println!("[geo] xdb loaded: {} (v{}, {} index entries)", path, x.version(), x.count); Geo { xdb: Some(x) } }
            Err(e) => { println!("[geo] xdb unavailable ({}): {}, geo lookups degraded", path, e); Geo { xdb: None } }
        }
    }

    fn lookup(&self, ip: &str) -> GeoInfo {
        if is_private(ip) { return GeoInfo::empty(ip); }
        if is_ipv6(ip) {
            let l = ip.to_ascii_lowercase();
            let hit = V6_PREFIX.iter().find(|(p, _, _)| l.starts_with(*p));
            let (country, isp) = match hit {
                Some((_, c, i)) => (*c, *i),
                None => ("境外", ""),
            };
            let is_cn = country == "中国";
            let (lat, lng) = if is_cn { (35.86, 104.20) }
                else if country == "美国" { (39.83, -98.58) }
                else { (20.0, 0.0) };
            let label = if is_cn && !isp.is_empty() { format!("中国·{}", isp) }
                else if !isp.is_empty() && country != "境外" { format!("{}·{}", country, isp) }
                else { "境外·IPv6（粗判）".into() };
            return GeoInfo {
                country: country.into(), province: String::new(), city: String::new(), isp: isp.into(),
                scope: if is_cn { "cn" } else { "overseas" }.into(),
                label, lat: Some(lat), lng: Some(lng), ipver: 6,
                source: "v6-prefix-table".into(),
            };
        }
        let raw = self.xdb.as_ref().and_then(|x| x.search_raw(ip));
        let has_raw = raw.is_some();
        let (mut country, mut province, city, isp, iso, district) = match raw {
            Some(r) => {
                let mut p: Vec<&str> = r.split('|').collect();
                while p.len() < 6 { p.push(""); }
                let clean = |s: &str| -> String { let t = s.trim(); if t.is_empty() || t == "0" || t == "内网IP" { String::new() } else { t.into() } };
                (clean(p[0]), clean(p[1]), clean(p[2]), clean(p[3]), clean(p[4]).to_ascii_uppercase(), clean(p[5]))
            }
            None => (String::new(), String::new(), String::new(), String::new(), String::new(), String::new()),
        };
        country = norm_country(&country, &iso);
        // 港澳台：作为中国的省级标注，绝不作为国家
        if matches!(country.as_str(), "中国香港" | "中国澳门" | "中国台湾" | "香港" | "澳门" | "台湾") {
            let c = match country.as_str() { "香港" | "中国香港" => "中国香港", "澳门" | "中国澳门" => "中国澳门", _ => "中国台湾" };
            province = c.into();
            country = "中国".into();
        }
        if !province.is_empty() { province = province_key(&province); }
        let is_cn = iso == "CN" || country == "中国";
        if is_cn { country = "中国".into(); }
        let (scope, lat, lng, label) = if is_cn {
            let (la, ln) = PROV.iter().find(|(k, _, _)| *k == province.as_str())
                .map(|(_, a, b)| (*a, *b)).unwrap_or((35.86, 104.20));
            let parts: Vec<&str> = ["中国", province.as_str(), city.as_str(), district.as_str()]
                .iter().filter(|s| !s.is_empty()).copied().collect();
            ("cn", Some(la), Some(ln), parts.join("·"))
        } else {
            let (la, ln) = COUNTRY.iter().find(|(k, _, _)| *k == country.as_str())
                .map(|(_, a, b)| (*a, *b)).unwrap_or((20.0, 0.0));
            let parts: Vec<&str> = [if country.is_empty() { "境外" } else { country.as_str() },
                                   province.as_str(), city.as_str(), district.as_str()]
                .iter().filter(|s| !s.is_empty()).copied().collect();
            ("overseas", Some(la), Some(ln), parts.join("·"))
        };
        GeoInfo {
            country: if country.is_empty() { "未知".into() } else { country },
            province, city, isp, scope: scope.into(), label, lat, lng, ipver: 4,
            source: if has_raw { "xdb" } else { "none" }.into(),
        }
    }
}

impl GeoInfo {
    fn to_json(&self) -> String {
        format!("{{\"country\":{},\"province\":{},\"city\":{},\"isp\":{},\"scope\":{},\"label\":{},\"lat\":{},\"lng\":{},\"ipver\":{},\"source\":{}}}",
                jstr(&self.country), jstr(&self.province), jstr(&self.city), jstr(&self.isp),
                jstr(&self.scope), jstr(&self.label), jopt(self.lat), jopt(self.lng),
                self.ipver, jstr(&self.source))
    }
}

// ---------------------------------------------------------------- conntrack 采集

#[derive(Debug)]
struct Conn {
    ip: String,
    direction: String,
    proto: String,
    dport: u16,
    state: String,
    ipver: u8,
    src: String,     // 事件来源：conntrack / auth / dns / dhcp
    detail: String,  // 简短说明（仅展示，绝不触发处置）
}

fn parse_conntrack(text: &str) -> Vec<Conn> {
    let mut out = Vec::new();
    for line in text.lines() {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() < 6 { continue; }
        let proto = f[2].to_string();
        let mut src = "";
        let mut dst = "";
        let mut dport: u16 = 0;
        let mut state = "";
        for t in &f[4..] {
            if let Some(v) = t.strip_prefix("src=") { src = v; }
            else if let Some(v) = t.strip_prefix("dst=") { dst = v; }
            else if let Some(v) = t.strip_prefix("dport=") { dport = v.parse().unwrap_or(0); }
            else if matches!(*t, "ESTABLISHED" | "SYN_SENT" | "SYN_RECV" | "FIN_WAIT" |
                                   "CLOSE_WAIT" | "LAST_ACK" | "TIME_WAIT" | "CLOSE" |
                                   "UNREPLIED" | "ASSURED") { state = t; }
        }
        if src.is_empty() || dst.is_empty() { continue; }
        let (ip, direction) = if !is_private(src) && is_private(dst) {
            (src.to_string(), "in")
        } else if is_private(src) && !is_private(dst) {
            (dst.to_string(), "out")
        } else if !is_private(src) && !is_private(dst) {
            (src.to_string(), "transit")
        } else {
            continue; // 两端都私网，忽略
        };
        out.push(Conn {
            ipver: if is_ipv6(&ip) { 6 } else { 4 },
            ip, direction: direction.into(), proto, dport, state: state.into(),
            src: "conntrack".into(), detail: String::new(),
        });
    }
    out
}

/// 只读解析 logread 输出（②）：dropbear 认证 / dnsmasq DNS / DHCP 事件。
/// 绝不写日志、不触发任何动作；每行只取第一个合法 IP，靠 seen 集合去重。
fn looks_like_ip(s: &str) -> bool {
    if s.contains(':') {
        // IPv6：必须含 "::" 或是完整多段，避免把 "12:00:00" 时间戳误判成地址
        (s.contains("::") || s.matches(':').count() >= 5)
            && s.chars().all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.')
            && s.chars().filter(|c| c.is_ascii_hexdigit()).count() >= 4
    } else {
        parse_v4(s).is_some()
    }
}

fn parse_log_events(text: &str) -> Vec<Conn> {
    let mut out = Vec::new();
    for line in text.lines() {
        let lower = line.to_ascii_lowercase();
        let (src, proto, detail) = if lower.contains("dropbear") && lower.contains("password auth succeeded") {
            ("auth", "ssh", "SSH 登录成功")
        } else if lower.contains("dropbear")
            && (lower.contains("bad password") || lower.contains("login attempt")
                || lower.contains("auth fail") || lower.contains("failed password")) {
            ("auth", "ssh", "SSH 认证失败")
        } else if lower.contains("dnsmasq-dhcp") || lower.contains("dhcp") {
            ("dhcp", "dhcp", "DHCP 事件")
        } else if lower.contains("dnsmasq") && (lower.contains("query") || lower.contains("reply")) {
            ("dns", "dns", "DNS 查询")
        } else {
            continue;
        };
        for tok in line.split_whitespace() {
            let t = tok.trim_matches(|c: char| c == ',' || c == '(' || c == ')' || c == '\'');
            let colons = t.matches(':').count();
            let ip = if colons >= 2 {
                t.to_string()                                   // IPv6 原样
            } else if colons == 1 {
                t.rsplit_once(':').map(|(h, _)| h.to_string()).unwrap_or_default() // 去掉端口
            } else {
                t.to_string()
            };
            if !looks_like_ip(&ip) { continue; }
            out.push(Conn {
                ipver: if is_ipv6(&ip) { 6 } else { 4 },
                ip, direction: "log".into(), proto: proto.into(), dport: 0,
                state: String::new(), src: src.into(), detail: detail.into(),
            });
            break;
        }
    }
    out
}

// ---------------------------------------------------------------- 事件与存储

fn ev_json(c: &Conn, g: &GeoInfo, ts: &str, secs: i64) -> String {
    format!("{{\"ts\":{},\"epoch\":{},\"ip\":{},\"direction\":{},\"proto\":{},\"dport\":{},\"state\":{},\"ipver\":{},\"src\":{},\"detail\":{},\"geo\":{}}}",
            jstr(ts), secs, jstr(&c.ip), jstr(&c.direction), jstr(&c.proto), c.dport,
            jstr(&c.state), c.ipver, jstr(&c.src), jstr(&c.detail), g.to_json())
}

struct Store {
    dir: PathBuf,
    seen: Mutex<HashSet<String>>,
    seen_day: Mutex<String>,
}

impl Store {
    fn new(dir: &str) -> io::Result<Store> {
        fs::create_dir_all(dir)?;
        let day = date_str();
        let p = PathBuf::from(dir).join(format!(".seen-{}", day));
        let mut seen = HashSet::new();
        if let Ok(f) = File::open(&p) {
            for l in BufReader::new(f).lines().flatten() {
                if !l.trim().is_empty() { seen.insert(l); }
            }
        }
        println!("[store] restored {} persisted dedup key(s) for {}", seen.len(), day);
        Ok(Store { dir: PathBuf::from(dir), seen: Mutex::new(seen), seen_day: Mutex::new(day) })
    }

    fn seen_len(&self) -> usize { self.seen.lock().unwrap().len() }

    fn cleanup(&self, keep_days: u32) {
        let keep = keep_days.max(1) as i64;
        let cutoff = (now_secs() + 8 * 3600).div_euclid(86400) - keep;
        let mut removed = 0;
        if let Ok(rd) = fs::read_dir(&self.dir) {
            for e in rd.flatten() {
                let n = e.file_name().to_string_lossy().into_owned();
                let rest = n.strip_prefix("events-").and_then(|s| s.strip_suffix(".jsonl"))
                    .or_else(|| n.strip_prefix(".seen-"));
                if let Some(rest) = rest {
                    if let Ok((y, m, d)) = parse_ymd(rest) {
                        let days = days_from_civil(y, m, d);
                        if days < cutoff {
                            if fs::remove_file(e.path()).is_ok() { removed += 1; }
                        }
                    }
                }
            }
        }
        if removed > 0 { println!("[store] retention: removed {} file(s) older than {} days", removed, keep_days); }
    }

    fn append(&self, c: &Conn, g: &GeoInfo, verbose: bool) -> bool {
        let day = date_str();
        // ③ 跨天：把 seen 集合切换到当天（并从当天 .seen 文件恢复）
        {
            let mut d = self.seen_day.lock().unwrap();
            if *d != day {
                let mut s = self.seen.lock().unwrap();
                s.clear();
                let p = self.dir.join(format!(".seen-{}", day));
                if let Ok(f) = File::open(&p) {
                    for l in BufReader::new(f).lines().flatten() {
                        if !l.trim().is_empty() { s.insert(l); }
                    }
                }
                *d = day.clone();
                println!("[store] day rollover -> {}, {} dedup key(s)", day, s.len());
            }
        }
        let key = format!("{}|{}|{}|{}", c.src, c.ip, c.proto, c.dport);
        {
            let mut s = self.seen.lock().unwrap();
            if !s.insert(key.clone()) { return false; }
            if s.len() > SEEN_MAX_KEYS {
                s.clear();
                s.insert(key.clone());
            }
        }
        let (secs, _, _, _, _, _, _) = local_parts();
        let line = ev_json(c, g, &ts_str(), secs);
        let path = self.dir.join(format!("events-{}.jsonl", day));
        match OpenOptions::new().create(true).append(true).open(&path) {
            Ok(mut f) => {
                if writeln!(f, "{}", line).is_ok() {
                    // ③ 去重键落盘：与当天 JSONL 同生命周期，重启后不重复写库
                    let sp = self.dir.join(format!(".seen-{}", day));
                    if let Ok(mut sf) = OpenOptions::new().create(true).append(true).open(&sp) {
                        let _ = writeln!(sf, "{}", key);
                    }
                    if verbose { println!("[event] [{}] {} {} {} -> {}", c.src, c.direction, c.ip, g.label, g.country); }
                    return true;
                }
            }
            Err(e) => eprintln!("[store] append failed: {}", e),
        }
        false
    }

    fn recent(&self, limit: usize) -> Vec<String> {
        let mut files: Vec<PathBuf> = fs::read_dir(&self.dir).ok()
            .map(|rd| rd.flatten().map(|e| e.path())
                 .filter(|p| p.file_name().map(|n| n.to_string_lossy().starts_with("events-")).unwrap_or(false))
                 .collect()).unwrap_or_default();
        files.sort();
        files.reverse();
        let mut out: Vec<String> = Vec::new();
        for p in files {
            if out.len() >= limit { break; }
            if let Ok(f) = File::open(&p) {
                for l in BufReader::new(f).lines().flatten() {
                    if !l.trim().is_empty() { out.push(l); }
                }
            }
        }
        out.reverse();
        out.truncate(limit);
        out.reverse();
        out
    }

    fn total(&self) -> u64 {
        fs::read_dir(&self.dir).ok().map(|rd| rd.flatten().map(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            if !(n.starts_with("events-") && n.ends_with(".jsonl")) { return 0u64; }
            File::open(e.path()).ok().map(|f| BufReader::new(f).lines().count() as u64).unwrap_or(0)
        }).sum()).unwrap_or(0)
    }
}

fn parse_ymd(s: &str) -> Result<(i64, i64, i64), ()> {
    let p: Vec<&str> = s.split('-').collect();
    if p.len() != 3 { return Err(()); }
    Ok((p[0].parse().map_err(|_| ())?, p[1].parse().map_err(|_| ())?, p[2].parse().map_err(|_| ())?))
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = m + if m > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

// ---------------------------------------------------------------- 应用状态

struct AppState {
    cfg: Config,
    geo: Geo,
    store: Store,
    started: i64,
    rounds: AtomicU64,
    events: AtomicU64,
    last_error: Mutex<String>,
}

fn collect_round(st: &AppState, verbose: bool) -> usize {
    st.rounds.fetch_add(1, Ordering::Relaxed);
    let mut conns: Vec<Conn> = Vec::new();

    // 源 1：conntrack —— 只读 /proc，绝不写 conntrack / nftables
    match fs::read_to_string("/proc/net/nf_conntrack") {
        Ok(t) => conns.extend(parse_conntrack(&t)),
        Err(e) => {
            *st.last_error.lock().unwrap() = format!("conntrack read failed: {}", e);
            eprintln!("[collect] {}", e);
        }
    }

    // 源 2：logread —— 只读系统日志（dropbear / dnsmasq），绝不写日志、不触发动作
    if st.cfg.log_sources {
        match Command::new("logread").output() {
            Ok(o) if o.status.success() => {
                let text = String::from_utf8_lossy(&o.stdout);
                let tail: Vec<&str> = text.lines().rev().take(400).collect();
                let tail: String = tail.into_iter().rev().collect::<Vec<_>>().join("\n");
                conns.extend(parse_log_events(&tail));
            }
            Ok(o) => {
                *st.last_error.lock().unwrap() = format!("logread rc={:?}", o.status.code());
            }
            Err(e) => {
                *st.last_error.lock().unwrap() = format!("logread unavailable: {}", e);
            }
        }
    }

    let mut n = 0;
    for c in &conns {
        let g = st.geo.lookup(&c.ip);
        if st.store.append(c, &g, verbose) {
            n += 1;
            st.events.fetch_add(1, Ordering::Relaxed);
        }
    }
    st.store.cleanup(st.cfg.keep_days);
    n
}

fn status_json(st: &AppState) -> String {
    let up = now_secs() - st.started;
    let err = st.last_error.lock().unwrap().clone();
    let sources = if st.cfg.log_sources {
        "[\"conntrack\",\"auth\",\"dns\",\"dhcp\"]"
    } else {
        "[\"conntrack\"]"
    };
    format!("{{\"version\":{},\"started\":{},\"uptime_sec\":{},\"rounds\":{},\"events_written\":{},\"events_in_store\":{},\"dedup_keys\":{},\"conntrack_present\":{},\"xdb_loaded\":{},\"data_dir\":{},\"port\":{},\"interval\":{},\"keep_days\":{},\"sources\":{},\"storage\":{},\"ui\":{},\"last_error\":{},\"policy\":{}}}",
            jstr(VERSION), st.started, up,
            st.rounds.load(Ordering::Relaxed), st.events.load(Ordering::Relaxed), st.store.total(),
            st.store.seen_len(),
            Path::new("/proc/net/nf_conntrack").exists(), st.geo.xdb.is_some(),
            jstr(&st.cfg.data_dir), st.cfg.port, st.cfg.interval, st.cfg.keep_days,
            sources, jstr("jsonl-daily+persisted-dedup"), jstr("standalone-port-8099"),
            jstr(&err), jstr("observe-only: no firewall writes, no blocking, no auto-action"))
}

// ---------------------------------------------------------------- HTTP 服务

const INDEX_HTML: &str = r#"<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ipsense · OpenWrt 观测</title>
<style>
:root{--bg:#f6f8fb;--card:#fff;--line:#e3e8ef;--txt:#1f2937;--sub:#6b7280;--blue:#2f6fed;--red:#d64545}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.wrap{max-width:1080px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:22px;margin:0 0 4px}h1 small{font-size:12px;color:var(--sub);font-weight:400;margin-left:8px}
.sub{color:var(--sub);font-size:13px;margin-bottom:18px}
.bar{background:#eef4ff;border:1px solid #d5e3ff;color:#254a9c;border-radius:8px;padding:10px 14px;font-size:13px;margin-bottom:18px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:20px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.card b{display:block;font-size:22px;color:var(--blue);font-variant-numeric:tabular-nums}
.card span{color:var(--sub);font-size:12px}
.panel{background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
.panel h2{font-size:15px;margin:0;padding:14px 16px;border-bottom:1px solid var(--line);border-left:4px solid var(--blue);background:#fbfcfe}
table{width:100%;border-collapse:collapse;font-size:13px}th,td{padding:9px 12px;text-align:left;border-bottom:1px solid #f0f2f6;white-space:nowrap}
th{background:#fafbfd;color:var(--sub);font-weight:500}tr:last-child td{border-bottom:0}
.tag{display:inline-block;padding:1px 8px;border-radius:10px;font-size:12px}
.tag.cn{background:#fff1f0;color:var(--red)}.tag.overseas{background:#eef4ff;color:var(--blue)}
.foot{color:var(--sub);font-size:12px;margin-top:16px;line-height:1.8}
code{background:#f1f3f7;padding:1px 5px;border-radius:4px;font-family:Consolas,Monaco,monospace}
</style></head><body><div class="wrap">
<h1>ipsense · OpenWrt 观测 <small id="ver"></small></h1>
<div class="sub">从 conntrack 与系统日志读取外部 IP，离线库查归属，按天留存。纯观测原型。</div>
<div class="bar">只观测 · 不封禁 · 不改防火墙 · 不自动处置 —— 本页面只呈现数据，不提供任何处置动作。</div>
<div class="cards" id="cards"></div>
<div class="panel"><h2>最近事件</h2><table><thead><tr><th>时间</th><th>外部 IP</th><th>来源</th><th>方向</th><th>协议/端口</th><th>归属</th><th>范围</th></tr></thead><tbody id="tb"></tbody></table></div>
<div class="foot">状态接口 <code>/api/status</code> · 事件接口 <code>/api/events?limit=100</code> · 归属调试 <code>/api/geo?ip=8.8.8.8</code> · 健康检查 <code>/health</code><br>
数据来源（全部只读）：<code>/proc/net/nf_conntrack</code>、<code>logread</code>（dropbear / dnsmasq）+ 随包 <code>ip2region_v4.xdb</code>（离线）。IPv6 按前缀表做国家级粗判，非完整归属库。去重键按天持久化，重启不重复写库。</div>
</div><script>
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function load(){
 fetch('/api/status').then(r=>r.json()).then(s=>{
  document.getElementById('ver').textContent='v'+s.version;
  document.getElementById('cards').innerHTML=[
   ['运行时间',Math.floor(s.uptime_sec/60)+' min'],['采集轮次',s.rounds],
   ['本次写入',s.events_written],['库内事件',s.events_in_store],
   ['去重键',s.dedup_keys],['事件源',(s.sources||[]).length],
   ['离线库',s.xdb_loaded?'已加载':'缺失'],['监听端口',s.port]
  ].map(x=>'<div class="card"><b>'+esc(x[1])+'</b><span>'+esc(x[0])+'</span></div>').join('');
 });
 fetch('/api/events?limit=60').then(r=>r.json()).then(a=>{
  document.getElementById('tb').innerHTML=a.slice().reverse().map(function(e){
   var g=e.geo||{};var cls=g.scope==='cn'?'cn':'overseas';
   return '<tr><td>'+esc(e.ts)+'</td><td>'+esc(e.ip)+'</td><td>'+esc(e.src||'conntrack')+'</td><td>'+esc(e.direction)+'</td><td>'+esc(e.proto)+'/'+e.dport+'</td><td>'+esc(g.label||'')+'</td><td><span class="tag '+cls+'">'+esc(g.scope||'')+'</span></td></tr>';
  }).join('')||'<tr><td colspan="7" style="color:#6b7280">暂无事件，等待下一轮采集…</td></tr>';
 });
}
load();setInterval(load,5000);
</script></body></html>"#;

fn respond(mut s: TcpStream, code: u16, ctype: &str, body: &str) {
    let reason = if code == 200 { "OK" } else { "Not Found" };
    let head = format!("HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
                       code, reason, ctype, body.as_bytes().len());
    let _ = s.write_all(head.as_bytes());
    let _ = s.write_all(body.as_bytes());
    let _ = s.flush();
}

fn handle_conn(s: TcpStream, st: Arc<AppState>) {
    let mut r = BufReader::new(s);
    let mut line = String::new();
    if r.read_line(&mut line).is_err() { return; }
    let req: Vec<&str> = line.trim_end().split_whitespace().collect();
    if req.len() < 2 { return; }
    let target = req[1].to_string();
    // 丢弃请求头
    loop {
        let mut h = String::new();
        match r.read_line(&mut h) {
            Ok(0) | Err(_) => break,
            Ok(_) => if h == "\r\n" || h == "\n" { break; },
        }
    }
    let s = r.into_inner();
    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p, q),
        None => (target.as_str(), ""),
    };
    let qval = |k: &str| -> Option<String> {
        for kv in query.split('&') {
            if let Some((a, b)) = kv.split_once('=') { if a == k { return Some(b.to_string()); } }
        }
        None
    };
    match path {
        "/" => respond(s, 200, "text/html; charset=utf-8", INDEX_HTML),
        "/health" => respond(s, 200, "text/plain; charset=utf-8", "ok\n"),
        "/api/status" => respond(s, 200, "application/json; charset=utf-8", &status_json(&st)),
        "/api/events" => {
            let limit = qval("limit").and_then(|v| v.parse::<usize>().ok()).unwrap_or(100).min(2000);
            let body = format!("[{}]", st.store.recent(limit).join(","));
            respond(s, 200, "application/json; charset=utf-8", &body);
        }
        "/api/geo" => {
            let ip = qval("ip").unwrap_or_default();
            let g = st.geo.lookup(&ip);
            let body = format!("{{\"ip\":{},\"geo\":{}}}", jstr(&ip), g.to_json());
            respond(s, 200, "application/json; charset=utf-8", &body);
        }
        _ => respond(s, 404, "text/plain; charset=utf-8", "404\n"),
    }
}

fn serve(st: Arc<AppState>) -> io::Result<()> {
    let addr = format!("{}:{}", st.cfg.bind, st.cfg.port);
    let l = TcpListener::bind(&addr)?;
    println!("[http] listening on http://{}", addr);
    for s in l.incoming() {
        match s {
            Ok(stream) => {
                let st2 = st.clone();
                thread::spawn(move || handle_conn(stream, st2));
            }
            Err(e) => eprintln!("[http] accept: {}", e),
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- 自检

fn self_check(cfg: &Config, geo: &Geo) -> i32 {
    println!("=== ipsense-owrt {} self-check ===", VERSION);
    println!("  arch            : {}", env::consts::ARCH);
    println!("  timezone        : Asia/Shanghai (+08:00, fixed)");
    println!("  local time      : {}", ts_str());
    let ct = Path::new("/proc/net/nf_conntrack");
    let ct_ok = ct.exists();
    println!("  conntrack file  : {} ({})", ct.display(), if ct_ok { "present" } else { "MISSING" });
    if ct_ok {
        match fs::read_to_string(ct) {
            Ok(t) => {
                let n = t.lines().count();
                let cs = parse_conntrack(&t);
                println!("  conntrack rows  : {} lines, {} external conns parsed", n, cs.len());
                for c in cs.iter().take(5) { println!("      {} {} {}/{}", c.direction, c.ip, c.proto, c.dport); }
            }
            Err(e) => println!("  conntrack read  : FAILED {}", e),
        }
    }
    println!("  xdb             : {} ({})", cfg.xdb_path, if geo.xdb.is_some() { "loaded" } else { "MISSING - degraded" });
    // ② 事件源：logread 只读可用性
    match Command::new("logread").output() {
        Ok(o) if o.status.success() => {
            let t = String::from_utf8_lossy(&o.stdout);
            let tail: Vec<&str> = t.lines().rev().take(400).collect();
            let tail = tail.into_iter().rev().collect::<Vec<_>>().join("\n");
            let evs = parse_log_events(&tail);
            println!("  logread source  : present ({} lines, {} parsed events, read-only)", t.lines().count(), evs.len());
            for c in evs.iter().take(3) { println!("      [{}] {} {} {}", c.src, c.ip, c.proto, c.detail); }
        }
        Ok(o) => println!("  logread source  : rc={:?} (degraded)", o.status.code()),
        Err(e) => println!("  logread source  : UNAVAILABLE ({})", e),
    }
    println!("  log sources     : {}", if cfg.log_sources { "enabled" } else { "disabled (--no-log)" });
    for ip in ["8.8.8.8", "114.114.114.114", "223.5.5.5", "1.1.1.1",
               "2408:8207:78cc::1", "2409:8000::1", "2606:4700::1", "192.168.3.1"] {
        let g = geo.lookup(ip);
        println!("  geo {:<20} -> {:<28} scope={} source={}", ip, g.label, g.scope, g.source);
    }
    // ③ 持久化去重
    match Store::new(&cfg.data_dir) {
        Ok(s) => println!("  data dir        : {} (writable), persisted dedup keys={}", cfg.data_dir, s.seen_len()),
        Err(e) => { println!("  data dir        : FAILED {}", e); return 1; }
    }
    println!("  storage         : daily JSONL + persisted .seen (no SQLite, zero-crate)");
    println!("  policy          : observe-only (no firewall writes / no blocking / no auto-action)");
    println!("=== self-check done ===");
    0
}

// ---------------------------------------------------------------- 主流程

fn main() {
    let cfg = parse_args();
    println!("[boot] ipsense-owrt {} starting (observe-only)", VERSION);
    println!("[boot] port={} data={} xdb={} interval={}s keep_days={} log_sources={}",
             cfg.port, cfg.data_dir, cfg.xdb_path, cfg.interval, cfg.keep_days, cfg.log_sources);
    let geo = Geo::open(&cfg.xdb_path);
    if cfg.check { std::process::exit(self_check(&cfg, &geo)); }

    let store = match Store::new(&cfg.data_dir) {
        Ok(s) => s,
        Err(e) => { eprintln!("[fatal] cannot create data dir {}: {}", cfg.data_dir, e); std::process::exit(1); }
    };
    store.cleanup(cfg.keep_days);
    let st = Arc::new(AppState {
        cfg: cfg.clone(), geo, store, started: now_secs(),
        rounds: AtomicU64::new(0), events: AtomicU64::new(0),
        last_error: Mutex::new(String::new()),
    });

    if cfg.once {
        let n = collect_round(&st, true);
        println!("[once] collected {} new event(s)", n);
        return;
    }

    // 启动即采一轮，随后按间隔轮询
    let n0 = collect_round(&st, cfg.verbose);
    println!("[collect] first round: {} new event(s)", n0);
    {
        let s2 = st.clone();
        let v = cfg.verbose;
        let iv = cfg.interval;
        thread::spawn(move || loop {
            thread::sleep(Duration::from_secs(iv));
            collect_round(&s2, v);
        });
    }

    if let Err(e) = serve(st) {
        eprintln!("[fatal] http server: {}", e);
        std::process::exit(1);
    }
}
