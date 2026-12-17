'use strict';
'require view';
'require rpc';
'require uci';
'require ui';

/*
 * IP 动态感知 · OpenWrt 服务控制页
 * ------------------------------------------------------------------
 * 历史上的实现是 setTimeout(60ms) 直接 window.location.replace 跳到 8097/8099，
 * 结果：① LuCI 里点一下就被弹走，没有任何「停止 / 重启 / 开机自启」入口；
 *      ② 服务挂了也看不出来，只能干瞪眼。
 * 这里改为真正的服务管理页：
 *   · 运行状态 / 开机自启 / 端口 / 数据目录 实时读取
 *   · 启动 / 停止 / 重启 / 启用自启 / 禁用自启 按钮
 *   · 「打开界面」是新标签页的普通链接，页面本身绝不自动跳转
 *
 * 接口（12-10 真机实测 iStoreOS 25.12.6）：
 *   · procd 的 `service` 对象只有 set/add/list/delete/signal/state 等内部方法，
 *     没有 start/stop/enable/disable —— 早期实现用错对象，方法根本不存在。
 *   · 外部管理必须走 `rc` 对象（LuCI 官方 startup.js 同款）：
 *       rc list {"name":"x"}                → { "x": {start,stop,enabled,running} }
 *       rc init {"name":"x","action":"..."} → start|stop|restart|reload|enable|disable
 *   · 因此本页不申请任何 file exec / stat 权限，权限面最小。
 *
 * 红线不变：只观测 · 不封禁 · 不改防火墙 · 不自动处置。本页只操作 ipsense 自己的
 * 本包自带的 ipsense-full 服务；轻量版自带独立菜单与页面，两者互不依赖。
 */

var SERVICES = [
	{
		key: 'full',
		name: 'ipsense-full',
		title: '完整版（Python 全功能）',
		desc: '界面与功能对齐 fnOS 主包 2.0.2，含地图 / 3D 地球 / 连接与流量 / 汇总日志 / 提交单',
		uciConfig: 'ipsense-full',
		defaultPort: '8097',
		defaultData: '/etc/ipsense/data-full'
	}
];

var callRcList = rpc.declare({
	object: 'rc', method: 'list', params: [ 'name' ], expect: { '': {} }
});
var callRcInit = rpc.declare({
	object: 'rc', method: 'init', params: [ 'name', 'action' ]
});

function getOpt(cfg, key, dflt) {
	var v;
	try { v = uci.get(cfg, 'main', key); } catch (e) { v = null; }
	return String((v === null || v === undefined || v === '') ? dflt : v);
}

function probe(svc) {
	return callRcList(svc.name).then(function (r) {
		var info = (r && r[svc.name]) ? r[svc.name] : null;
		return {
			svc: svc,
			installed: !!info,
			autostart: !!(info && info.enabled),
			running: !!(info && info.running),
			port: getOpt(svc.uciConfig, 'port', svc.defaultPort),
			dataDir: getOpt(svc.uciConfig, 'data_dir', svc.defaultData),
			keepDays: getOpt(svc.uciConfig, 'keep_days', '30')
		};
	}, function () {
		return {
			svc: svc, installed: false, autostart: false, running: false,
			port: getOpt(svc.uciConfig, 'port', svc.defaultPort),
			dataDir: getOpt(svc.uciConfig, 'data_dir', svc.defaultData),
			keepDays: getOpt(svc.uciConfig, 'keep_days', '30')
		};
	});
}

function probeAll() {
	return Promise.all(SERVICES.map(probe)).then(function (list) {
		return list.filter(function (x) { return x.installed; });
	});
}

function notify(msg, kind) {
	ui.addNotification(null, E('p', {}, msg), kind || 'info');
}

function badge(text, color) {
	return E('span', {
		'style': 'display:inline-block;padding:2px 10px;border-radius:10px;' +
			'font-size:12px;color:#fff;background:' + color
	}, text);
}

function uiUrl(port) {
	return window.location.protocol + '//' + window.location.hostname + ':' + port + '/';
}

var ACTION_LABEL = {
	start: '启动', stop: '停止', restart: '重启',
	enable: '启用开机自启', disable: '禁用开机自启'
};

return view.extend({
	handleAction: function (name, action, ev) {
		var btn = (ev && ev.target) ? ev.target : null;
		if (btn) btn.disabled = true;
		if (!ACTION_LABEL[action]) {
			if (btn) btn.disabled = false;
			notify('未知操作：' + action, 'error');
			return Promise.resolve();
		}

		// procd 执行 rc init 后返回很快，服务真正起停需要一点时间，
		// 这里延后 1.2s 再刷新状态，避免按钮状态与实际不符。
		return callRcInit(name, action).then(function () {
			notify(name + '：' + ACTION_LABEL[action] + ' 已执行');
			return new Promise(function (resolve) {
				setTimeout(resolve, 1200);
			});
		}, function (e) {
			notify(name + '：' + ACTION_LABEL[action] + ' 失败 —— ' +
				(e && e.message ? e.message : e), 'error');
		}).then(function () {
			return this.refresh();
		}.bind(this));
	},

	renderCard: function (st) {
		var svc = st.svc;
		var url = uiUrl(st.port);
		var self = this;

		function btn(action, cls) {
			return E('button', {
				'class': 'cbi-button ' + cls,
				'type': 'button',
				'click': function (ev) { self.handleAction(svc.name, action, ev); }
			}, ACTION_LABEL[action]);
		}

		return E('div', { 'class': 'cbi-section', 'id': 'ipsense-card-' + svc.key }, [
			E('h3', {}, svc.title),
			E('div', { 'class': 'cbi-section-descr' }, svc.desc),
			E('div', { 'class': 'cbi-section-node' }, [
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, '运行状态'),
					E('div', { 'class': 'cbi-value-field' }, [
						st.running ? badge('运行中', '#2e9e4f') : badge('已停止', '#c0392b'),
						' ',
						st.autostart ? badge('开机自启：开', '#2f6fed')
							: badge('开机自启：关', '#8a93a3')
					])
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, '访问地址'),
					E('div', { 'class': 'cbi-value-field' }, [
						E('a', { 'href': url, 'target': '_blank', 'rel': 'noopener' }, url)
					])
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, '端口 / 数据目录'),
					E('div', { 'class': 'cbi-value-field' },
						st.port + ' · ' + st.dataDir + ' · 保留 ' + st.keepDays + ' 天')
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, '服务脚本'),
					E('div', { 'class': 'cbi-value-field' }, '/etc/init.d/' + svc.name)
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, '操作'),
					E('div', {
						'class': 'cbi-value-field',
						'style': 'display:flex;flex-wrap:wrap;gap:8px;align-items:center'
					}, [
						btn('start', st.running ? 'cbi-button-neutral' : 'cbi-button-apply'),
						btn('stop', st.running ? 'cbi-button-reset' : 'cbi-button-neutral'),
						btn('restart', 'cbi-button-action'),
						btn('enable', 'cbi-button-neutral'),
						btn('disable', 'cbi-button-neutral'),
						E('a', {
							'class': 'cbi-button cbi-button-action',
							'href': url, 'target': '_blank', 'rel': 'noopener'
						}, '打开界面 ↗')
					])
				])
			])
		]);
	},

	fill: function (box, list) {
		while (box.firstChild) box.removeChild(box.firstChild);
		if (!list.length) {
			box.appendChild(E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, '未检测到 ipsense 服务'),
				E('div', { 'class': 'cbi-section-descr' },
					'没有在 rc 列表里找到 ipsense-full。' +
					'请确认已安装 ipsense-owrt-full（完整版）。')
			]));
			return;
		}
		list.forEach(function (st) { box.appendChild(this.renderCard(st)); }, this);
	},

	fillError: function (box, e) {
		while (box.firstChild) box.removeChild(box.firstChild);
		box.appendChild(E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, '读取服务状态失败'),
			E('div', { 'class': 'cbi-section-descr' },
				String(e && e.message ? e.message : e) +
				'。若是权限问题，请退出后重新登录 LuCI 再试。')
		]));
	},

	refresh: function () {
		var box = document.getElementById('ipsense-cards');
		if (!box) return Promise.resolve();
		return probeAll().then(function (list) {
			this.fill(box, list);
		}.bind(this), function (e) {
			this.fillError(box, e);
		}.bind(this));
	},

	render: function () {
		var self = this;
		var box = E('div', { 'id': 'ipsense-cards' }, [
			E('div', { 'class': 'cbi-section' }, E('p', {}, '正在读取服务状态…'))
		]);

		var body = E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, 'IP 动态感知（完整版）'),
			E('div', { 'class': 'cbi-map-descr' },
				'只观测 · 不封禁 · 不改防火墙 · 不自动处置。本页只管理完整版自带的 ipsense-full 服务，' +
				'不触碰任何其它服务或系统配置。应用界面在独立端口上，新标签页打开，本页不会自动跳转。'),
			box,
			E('div', { 'style': 'margin-top:12px' }, [
				E('button', {
					'class': 'cbi-button cbi-button-neutral',
					'type': 'button',
					'click': function () { self.refresh(); }
				}, '刷新状态')
			])
		]);

		return Promise.all([ uci.load('ipsense-full') ])
			.catch(function () { /* 配置缺失不阻断页面 */ })
			.then(function () { return probeAll(); })
			.then(function (list) {
				self.fill(box, list);
				return body;
			}, function (e) {
				self.fillError(box, e);
				return body;
			});
	}
});
