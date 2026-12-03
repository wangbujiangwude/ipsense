'use strict';
'require view';
return view.extend({
	render: function() {
		var url = window.location.protocol + '//' + window.location.hostname + ':8099/';
		var box = E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, 'IP 动态感知 · 轻量版'),
			E('p', {}, '正在打开 8099 端口的界面…'),
			E('p', {}, E('a', { 'href': url }, '若未自动跳转，点此打开 ' + url))
		]);
		setTimeout(function() { window.location.replace(url); }, 60);
		return box;
	}
});
