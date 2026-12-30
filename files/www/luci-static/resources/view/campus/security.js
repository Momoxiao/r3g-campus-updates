'use strict';
'require form';
'require poll';
'require rpc';
'require uci';
'require view';

const callServiceList = rpc.declare({
	object: 'service',
	method: 'list',
	params: [ 'name' ],
	expect: { '': {} }
});

function ensureStyle() {
	if (document.querySelector('link[data-campus-ui]'))
		return;
	const link = document.createElement('link');
	link.rel = 'stylesheet';
	link.href = '/luci-static/resources/view/campus/campus.css?v=20261220a';
	link.setAttribute('data-campus-ui', '1');
	document.head.appendChild(link);
}

function serviceRunning(name) {
	return L.resolveDefault(callServiceList(name), {}).then(function(res) {
		try {
			const inst = res[name].instances;
			for (const k in inst)
				if (inst[k] && inst[k].running === true)
					return true;
			return false;
		} catch (e) { return false; }
	});
}

return view.extend({
	load: function() {
		return uci.load('ua2f');
	},

	render: function() {
		ensureStyle();
		let m, s, o;

		m = new form.Map('ua2f', _('防检测'),
			_('UA2F 把局域网设备的明文 HTTP User-Agent 统一，降低被校园网识别为「共享上网」的概率。开启自动防火墙规则后会接管 HTTP 流量。'));

		s = m.section(form.TypedSection);
		s.anonymous = true;
		s.render = function() {
			poll.add(refresh, 5);
			setTimeout(refresh, 0);
			return E('div', {}, [
				E('div', { class: 'campus-top' }, [
					E('div', {}, [
						E('h1', {}, _('防检测')),
						E('p', {}, _('UA2F 统一 User-Agent · 降低共享检测风险'))]),
					E('div', { class: 'campus-links' }, [E('a', { href: '/campus/' }, _('打开控制中心 →'))])]),
				E('div', { class: 'campus-card campus-hero' }, [
					E('div', {}, [
						E('h2', { class: 'campus-state campus-warn', id: 'ua2f-headline' }, [
							E('span', { class: 'campus-dot', 'aria-hidden': 'true' }),
							E('span', { id: 'ua2f-headline-text' }, _('正在读取 UA2F 状态…'))]),
						E('p', { class: 'campus-desc', id: 'ua2f-desc' }, _('正在读取 UA2F 配置…'))]),
					E('div', { class: 'campus-actions' }, [])]),
				E('ul', { class: 'campus-facts' }, [
					E('li', {}, [E('span', {}, _('服务状态')), E('b', { id: 'ua2f-service' }, '—')]),
					E('li', {}, [E('span', {}, _('自动防火墙')), E('b', { id: 'ua2f-fw' }, '—')]),
					E('li', {}, [E('span', {}, _('处理内网')), E('b', { id: 'ua2f-intra' }, '—')]),
					E('li', {}, [E('span', {}, _('运行模式')), E('b', { id: 'ua2f-mode' }, '—')])]),
				E('p', { class: 'campus-note' }, _('提示：UA2F 与 flow offload 冲突，本固件已在 provision 中关闭 flow offload。HTTPS 流量无法改写 UA，这是正常现象。'))
			]);
		};

		function setText(id, text) {
			const el = document.getElementById(id);
			if (el) el.textContent = text;
		}

		function refresh() {
			const enabled = uci.get('ua2f', 'enabled', 'enabled') === '1';
			const handleFw = uci.get('ua2f', 'firewall', 'handle_fw') === '1';
			const intranet = uci.get('ua2f', 'firewall', 'handle_intranet') === '1';
			const mode = uci.get('ua2f', 'main', 'mode') || '—';
			return serviceRunning('ua2f').then(function(running) {
				const el = document.getElementById('ua2f-headline');
				if (el) el.className = 'campus-state ' + (enabled ? (running ? 'campus-ok' : 'campus-warn') : 'campus-bad');
				setText('ua2f-headline-text', !enabled ? _('UA2F 已关闭') : (running ? _('UA2F 运行中') : _('UA2F 已启用，服务未运行')));
				setText('ua2f-desc', !enabled ? _('打开下方「启用 UA2F」并保存即可生效。') : _('已改写明文 HTTP 的 User-Agent；HTTPS 不处理。'));
				setText('ua2f-service', running ? _('运行中') : (enabled ? _('未运行') : _('已关闭')));
				setText('ua2f-fw', handleFw ? _('已接管') : _('未启用'));
				setText('ua2f-intra', intranet ? _('是') : _('否'));
				setText('ua2f-mode', mode);
			});
		}

		s = m.section(form.NamedSection, 'enabled', 'ua2f');
		o = s.option(form.Flag, 'enabled', _('启用 UA2F'));
		o.rmempty = false;
		o.default = '1';

		s = m.section(form.NamedSection, 'firewall', 'ua2f');
		o = s.option(form.Flag, 'handle_fw', _('自动配置防火墙规则'));
		o.rmempty = false;
		o.description = _('自动向 nftables 添加 UA2F 队列规则，必须开启。');

		o = s.option(form.Flag, 'handle_intranet', _('处理内网流量'));
		o.description = _('学校有内网网站时保持开启；会改写访问内网的 HTTP 请求。');

		o = s.option(form.Flag, 'handle_tls', _('处理 443 端口'));
		o.description = _('HTTPS 流量已加密，改写 UA 通常无效；建议保持关闭。');

		s = m.section(form.NamedSection, 'main', 'ua2f');
		o = s.option(form.ListValue, 'mode', _('运行模式'));
		o.value('NFQUEUE', 'NFQUEUE');
		o.value('REDIRECT', 'REDIRECT');
		o.value('TPROXY', 'TPROXY');
		o.default = 'NFQUEUE';

		o = s.option(form.Flag, 'disable_connmark', _('禁用 conntrack 标记'));
		o.description = _('与其它修改 connmark 的插件冲突时可开启，性能略降。');

		o = s.option(form.Value, 'custom_ua', _('自定义 User-Agent'));
		o.placeholder = _('留空则使用 UA2F 默认值');
		o.rmempty = true;

		const out = m.render();
		if (out && typeof out.then === 'function')
			return out.then(function(node) { node.classList.add('campus-view'); return node; });
		out.classList.add('campus-view');
		return out;
	}
});
