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
		return uci.load('sqm');
	},

	render: function() {
		ensureStyle();
		let m, s, o;

		m = new form.Map('sqm', _('网络加速'),
			_('SQM 智能限速（cake）会让同宿舍满速下载时的延迟更稳。带宽填实测值的 85%–95%，下载和上传方向要分别填。'));

		s = m.section(form.TypedSection);
		s.anonymous = true;
		s.render = function() {
			poll.add(refresh, 5);
			setTimeout(refresh, 0);
			return E('div', {}, [
				E('div', { class: 'campus-top' }, [
					E('div', {}, [
						E('h1', {}, _('网络加速')),
						E('p', {}, _('SQM 队列整形 · 降低多人抢网时的延迟'))]),
					E('div', { class: 'campus-links' }, [E('a', { href: '/campus/' }, _('打开控制中心 →'))])]),
				E('div', { class: 'campus-card campus-hero' }, [
					E('div', {}, [
						E('h2', { class: 'campus-state campus-warn', id: 'sqm-headline' }, [
							E('span', { class: 'campus-dot', 'aria-hidden': 'true' }),
							E('span', { id: 'sqm-headline-text' }, _('正在读取 SQM 状态…'))]),
						E('p', { class: 'campus-desc', id: 'sqm-desc' }, _('正在读取限速配置…'))]),
					E('div', { class: 'campus-actions' }, [])]),
				E('ul', { class: 'campus-facts' }, [
					E('li', {}, [E('span', {}, _('服务状态')), E('b', { id: 'sqm-service' }, '—')]),
					E('li', {}, [E('span', {}, _('下载 / 上传')), E('b', { id: 'sqm-bw' }, '—')]),
					E('li', {}, [E('span', {}, _('限速接口')), E('b', { id: 'sqm-iface' }, '—')]),
					E('li', {}, [E('span', {}, _('队列算法')), E('b', { id: 'sqm-qdisc' }, '—')])]),
				E('p', { class: 'campus-note' }, _('提示：先用网线或校园 Wi-Fi 测一次速度，再按 85%–95% 填写。修改后保存并应用。'))
			]);
		};

		function setText(id, text) {
			const el = document.getElementById(id);
			if (el) el.textContent = text;
		}

		function refresh() {
			const enabled = uci.get('sqm', 'wan', 'enabled') === '1';
			const iface = uci.get('sqm', 'wan', 'interface') || _('未设置');
			const down = uci.get('sqm', 'wan', 'download') || '—';
			const up = uci.get('sqm', 'wan', 'upload') || '—';
			const qdisc = uci.get('sqm', 'wan', 'qdisc') || '—';
			return serviceRunning('sqm').then(function(running) {
				const el = document.getElementById('sqm-headline');
				if (el) el.className = 'campus-state ' + (enabled ? (running ? 'campus-ok' : 'campus-warn') : 'campus-bad');
				setText('sqm-headline-text', !enabled ? _('SQM 已关闭') : (running ? _('SQM 运行中') : _('SQM 已启用，服务未运行')));
				setText('sqm-desc', !enabled ? _('打开下方「启用智能限速」并保存即可生效。') : _('限速规则已配置；可用「网络诊断」确认延迟是否稳定。'));
				setText('sqm-service', running ? _('运行中') : (enabled ? _('未运行') : _('已关闭')));
				setText('sqm-bw', down + ' / ' + up + ' kbps');
				setText('sqm-iface', iface);
				setText('sqm-qdisc', qdisc);
			});
		}

		s = m.section(form.NamedSection, 'wan', 'queue');

		o = s.option(form.Flag, 'enabled', _('启用智能限速'));
		o.rmempty = false;
		o.default = '0';

		o = s.option(form.ListValue, 'interface', _('限速接口'));
		o.value('wwan', _('校园 Wi-Fi 上游（wwan）'));
		o.value('wan', _('有线 WAN 口（wan）'));
		o.allowcustom = true;
		o.description = _('无线连接 HQXY-LG 时用 wwan；插蓝色 WAN 口时用 wan。');
		o.rmempty = true;

		o = s.option(form.Value, 'download', _('下载带宽 (kbps)'));
		o.datatype = 'uinteger';
		o.placeholder = '50000';
		o.default = '50000';
		o.description = _('50 Mbps 宽带约填 50000');

		o = s.option(form.Value, 'upload', _('上传带宽 (kbps)'));
		o.datatype = 'uinteger';
		o.placeholder = '10000';
		o.default = '10000';
		o.description = _('10 Mbps 宽带约填 10000；上传不足时游戏仍会卡，按实测值填写');

		o = s.option(form.ListValue, 'qdisc', _('队列算法'));
		o.value('cake', _('cake（推荐，需 kmod-sched-cake）'));
		o.value('fq_codel', _('fq_codel（省 CPU）'));
		o.default = 'cake';

		o = s.option(form.ListValue, 'script', _('限速脚本'));
		o.value('piece_of_cake.qos', _('piece_of_cake.qos（配合 cake）'));
		o.value('simple.qos', _('simple.qos'));
		o.value('simplest.qos', _('simplest.qos'));
		o.description = _('默认 piece_of_cake.qos 与 cake 配套使用，保持默认即可。');
		o.rmempty = true;

		const out = m.render();
		if (out && typeof out.then === 'function')
			return out.then(function(node) { node.classList.add('campus-view'); return node; });
		out.classList.add('campus-view');
		return out;
	}
});
