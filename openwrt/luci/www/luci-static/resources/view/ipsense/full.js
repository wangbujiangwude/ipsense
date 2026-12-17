'use strict';
'require view';
/*
 * 兼容入口（luci-app-ipsense）。
 * 历史实现是 setTimeout(60ms) 直接 window.location.replace 跳走 —— 用户在 LuCI 里
 * 根本停不下来，也看不到服务状态。现在不再自动跳转：只给一个「打开界面」链接
 * （新标签页），并指向主包自带的服务控制页（服务 → IP 动态感知）。
 * 完整包 ipsense-owrt-full 已自带菜单 + ACL + 服务控制页，本包仅为兼容旧安装保留。
 */
return view.extend({
	render: function() {
		var url = window.location.protocol + '//' + window.location.hostname + ':8097/';
		var ctl = L.url('admin/services/ipsense-full');
		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, 'IP 动态感知 · 完整版'),
			E('div', { 'class': 'cbi-map-descr' },
				'本页只是快捷入口，不会自动跳转。运行状态 / 启动 / 停止 / 重启 / 开机自启 ' +
				'请到「服务 → IP 动态感知（完整版）」的服务控制页。'),
			E('div', { 'class': 'cbi-section' }, [
				E('div', { 'class': 'cbi-section-node' }, [
					E('div', { 'class': 'cbi-value' }, [
						E('label', { 'class': 'cbi-value-title' }, '应用界面'),
						E('div', { 'class': 'cbi-value-field' }, [
							E('a', { 'href': url, 'target': '_blank', 'rel': 'noopener' }, url)
						])
					]),
					E('div', { 'class': 'cbi-value' }, [
						E('label', { 'class': 'cbi-value-title' }, '操作'),
						E('div', {
							'class': 'cbi-value-field',
							'style': 'display:flex;gap:8px;flex-wrap:wrap'
						}, [
							E('a', {
								'class': 'cbi-button cbi-button-action',
								'href': url, 'target': '_blank', 'rel': 'noopener'
							}, '打开界面 ↗'),
							E('a', {
								'class': 'cbi-button cbi-button-neutral',
								'href': ctl
							}, '服务控制页')
						])
					])
				])
			])
		]);
	}
});
