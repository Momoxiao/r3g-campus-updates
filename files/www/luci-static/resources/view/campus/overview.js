'use strict';
'require form';
'require poll';
'require rpc';
'require uci';
'require view';
'require fs';

const AUTH_LOG = '/var/run/bitsrunlogin-go/bitsrunlogin-go.log';

const callServiceList = rpc.declare({
	object: 'service',
	method: 'list',
	params: [ 'name' ],
	expect: { '': {} }
});

const callNetworkDump = rpc.declare({
	object: 'network.interface',
	method: 'dump',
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

function parseAuthLog(text, nowMs, interval) {
	/* 与 PWA 一致：日志时间是 UTC，最多保留四个检查周期，未知间隔时沿用 20 分钟。 */
	const now = typeof nowMs === 'number' ? nowMs : Date.now();
	const lines = String(text || '').split('\n');
	let lastOk = null, lastFail = null;
	for (let i = 0; i < lines.length; i++) {
		const tm = lines[i].match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/);
		const ts = tm ? Date.parse(tm[1].replace(' ', 'T') + 'Z') : null;
		if (!Number.isFinite(ts)) continue;
		if (/已登录|登录成功/.test(lines[i])) { lastOk = ts; lastFail = null; }
		if (/未登录|登录失败|认证失败|密码错误|login failed/i.test(lines[i]) ||
		    /"error"\s*:\s*"(?!ok)[^"]*"/.test(lines[i])) lastFail = ts;
	}
	if ((lastOk !== null && lastOk > now) || (lastFail !== null && lastFail > now))
		return { state: 'unknown', text: '认证日志时间超前，请核对设备时间' };
	const maxAge = interval > 0 ? Math.min(1200, 4 * interval) : 1200;
	const fresh = function(ts) { return ts !== null && ts <= now && now - ts < maxAge * 1000; };
	if (fresh(lastFail) && (lastOk === null || lastFail >= lastOk))
		return { state: 'fail', text: '最近一次认证失败' };
	if (fresh(lastOk)) return { state: 'ok', text: '最近一次认证成功' };
	if (lastOk !== null) {
		const mins = Math.max(1, Math.floor((now - lastOk) / 60000));
		return { state: 'stale', text: '上次成功在 ' + mins + ' 分钟前，待确认' };
	}
	return { state: 'unknown', text: '日志暂无当前认证结果' };
}

function defaultIface(dump) {
	const list = (dump && dump.interface) || [];
	let selected = null, metric = Infinity;
	for (const it of list) {
		if (!it.up) continue;
		for (const r of it.route || []) {
			const cost = Number(r.metric ?? it.metric ?? 0);
			if (r.target === '0.0.0.0' && Number(r.mask) === 0 && !r.table && cost < metric) {
				selected = it; metric = cost;
			}
		}
	}
	return selected;
}

return view.extend({
	load: function() {
		return uci.load('bitsrunlogin-go');
	},

	render: function() {
		ensureStyle();
		let m, s, o;

		m = new form.Map('bitsrunlogin-go', _('校园网认证'),
			_('填入学校给您的账号和密码，保存后路由器会自动登录校园网；掉线时 hotplug 会重新认证。'));

		/* 顶部状态卡：一次读懂 服务 / 上游 / 认证 / 账号，下面才是表单 */
		s = m.section(form.TypedSection);
		s.anonymous = true;
		s.render = function() {
			poll.add(refresh, 5);
			setTimeout(refresh, 0);
			return E('div', {}, [
				E('div', { class: 'campus-top' }, [
					E('div', {}, [
						E('h1', {}, _('校园网认证')),
						E('p', {}, _('登录状态、上游地址与最近一条认证结果'))]),
					E('div', { class: 'campus-links' }, [
						E('a', { href: '/campus/' }, _('打开控制中心 →'))])]),
				E('div', { class: 'campus-card campus-hero' }, [
					E('div', {}, [
						E('h2', { class: 'campus-state campus-warn', id: 'campus-headline' }, [
							E('span', { class: 'campus-dot', 'aria-hidden': 'true' }),
							E('span', { id: 'campus-headline-text' }, _('正在读取校园网状态…'))]),
						E('p', { class: 'campus-desc', id: 'campus-desc' }, _('正在读取认证服务与上游网络状态…'))]),
					E('div', { class: 'campus-actions' }, [
						E('button', {
							class: 'btn cbi-button cbi-button-apply', type: 'button', id: 'campus-reconnect',
							click: function(ev) {
								const btn = ev.currentTarget;
								if (btn.disabled) return;
								btn.disabled = true;
								const old = btn.textContent;
								btn.textContent = _('正在重新认证…');
								L.resolveDefault(fs.exec('/etc/init.d/bitsrunlogin-go', [ 'restart' ]), {}).then(function() {
									return new Promise(function(ok) { setTimeout(ok, 2500); });
								}).then(function() { return refresh(); }).then(function() {
									btn.disabled = false; btn.textContent = old;
								}, function() {
									btn.disabled = false; btn.textContent = old;
								});
							}
						}, _('立即重新认证'))])]),
				E('ul', { class: 'campus-facts' }, [
					E('li', {}, [E('span', {}, _('认证服务')), E('b', { id: 'campus-service' }, '—')]),
					E('li', {}, [E('span', {}, _('当前账号')), E('b', { id: 'campus-account' }, '—')]),
					E('li', {}, [E('span', {}, _('上游地址')), E('b', { id: 'campus-uplink' }, '—')]),
					E('li', {}, [E('span', {}, _('最近认证')), E('b', { id: 'campus-auth' }, '—')])]),
				E('div', { class: 'campus-log-wrap' }, [
					E('div', { class: 'campus-log-head' }, [
						E('h3', {}, _('最近认证日志')),
						E('span', { class: 'campus-note' }, _('每 5 秒刷新'))]),
					E('pre', { class: 'campus-log', id: 'campus-log' }, _('读取中…'))]),
				E('p', { class: 'campus-note' }, _('提示：认证日志只保存在路由器内存中，重启后会清空。修改账号后请保存并应用。'))
			]);
		};

		function setText(id, text) {
			const el = document.getElementById(id);
			if (el) el.textContent = text;
		}

		function refresh() {
			return Promise.all([
				serviceRunning('bitsrunlogin-go'),
				L.resolveDefault(callNetworkDump(), {}),
				L.resolveDefault(fs.exec('/usr/bin/tail', [ '-n', '120', AUTH_LOG ]), { stdout: '' }),
				L.resolveDefault(fs.exec('/bin/date', [ '+%s' ]), { stdout: '' })
			]).then(function(res) {
				const running = res[0], dump = res[1], logRes = res[2] || {};
				const now = Number(res[3].stdout) * 1000 || Date.now();
				const it = defaultIface(dump), auth = parseAuthLog(logRes.stdout, now, uci.get('bitsrunlogin-go', 'config', 'duration'));
				const account = uci.get('bitsrunlogin-go', 'config', 'username') || _('未填写');
				let level = 'warn', head = _('认证状态待确认'), desc = _('可点击「立即重新认证」后查看结果。');

				if (!running) {
					level = 'bad'; head = _('认证服务未运行');
					desc = _('自动认证服务没有启动。请确认已保存账号，或点「立即重新认证」尝试启动。');
				} else if (!it || !it.up) {
					level = 'bad'; head = _('没有拿到上游地址');
					desc = _('请检查校园 Wi-Fi 信号或网线连接；可以到控制中心运行网络诊断。');
				} else if (auth.state === 'fail') {
					level = 'bad'; head = _('校园网认证失败');
					desc = _('账号或密码可能不对。请检查下方账号设置，然后点「立即重新认证」。');
				} else if (auth.state === 'ok') {
					level = 'ok'; head = _('校园网已登录');
					desc = _('认证服务报告已登录。实际网页访问情况请在控制中心查看。');
				} else {
					level = 'warn'; head = _('已连接上游，认证待确认');
					const ip = ((it['ipv4-address'] || [{}])[0] || {}).address || '';
					desc = ip ? (_('已获取地址 ') + ip) : _('已获取地址，可运行诊断确认网络。');
				}

				const headline = document.getElementById('campus-headline');
				if (headline) headline.className = 'campus-state campus-' + level;
				setText('campus-headline-text', head);
				setText('campus-desc', desc);
				setText('campus-service', running ? _('运行中') : _('未运行'));
				setText('campus-account', account);
				setText('campus-uplink', it && it.up ? ((it['ipv4-address'] || [{}])[0].address || _('已连接')) : _('未连接'));
				setText('campus-auth', auth.text);
				const logEl = document.getElementById('campus-log');
				if (logEl) logEl.textContent = (logRes.stdout || '').trim() || _('暂无认证日志');
				return null;
			}).catch(function(e) {
				setText('campus-desc', _('状态读取失败：') + (e && e.message ? e.message : e));
				return null;
			});
		}

		s = m.section(form.NamedSection, 'config', 'bitsrunlogin-go');

		o = s.option(form.Flag, 'enabled', _('启用自动登录'));
		o.rmempty = false;
		o.default = '1';

		o = s.option(form.Value, 'username', _('账号'));
		o.placeholder = _('学号或手机号');
		o.rmempty = false;

		o = s.option(form.Value, 'password', _('密码'));
		o.password = true;
		o.rmempty = false;

		o = s.option(form.ListValue, 'usertype', _('运营商'));
		o.value('', _('校园网（默认）'));
		o.value('cmcc', _('中国移动'));
		o.value('unicom', _('中国联通'));
		o.value('telecom', _('中国电信'));
		o.default = '';

		o = s.option(form.Value, 'domain', _('认证服务器'));
		o.description = _('通常无需修改（本校默认 173.255.202.15）');
		o.rmempty = true;

		const out = m.render();
		if (out && typeof out.then === 'function')
			return out.then(function(node) { node.classList.add('campus-view'); return node; });
		out.classList.add('campus-view');
		return out;
	}
});
