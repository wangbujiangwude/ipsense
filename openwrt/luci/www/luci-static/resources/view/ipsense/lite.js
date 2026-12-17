'use strict';
'require view';
/*
 * 兼容入口（luci-app-ipsense）。不再自动跳转，理由同 full.js。
 * 轻量包 ipsense-owrt 已自带菜单 + ACL + 服务控制页，本页仅为兼容旧安装保留。
 */
return view.extend({
	render: function() {
		var url = window.location.protocol + '//' + window.location.hostname + ':8099/';
		var ctl = L.url('admin/services/ipsense-lite');
		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, 'IP 动态感知 · 轻量版'),
			E('div', { 'class': 'cbi-map-descr' },
				'本页只是快捷入口，不会自动跳转。运行状态 / 启动 / 停止 / 重启 / 开机自启 ' +
				'请到「服务 → IP 动态感知（轻量版）」的服务控制页。'),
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
