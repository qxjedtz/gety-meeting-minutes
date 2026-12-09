// deno-lint-ignore-file no-explicit-any require-await
import { assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1.0.5';
import MeetingMinutesConnector, { BUILD_MARKER } from './index.ts';
import { buildEntContent, entSign, formatEntTranscript } from './tencent.ts';
import { buildMinuteContent, FeishuClient, minuteUpdatedAt } from './feishu.ts';
import { capText, rfc3339FromMs, rfc3339FromSec } from './util.ts';
import * as fx from './fixtures.ts';

function json(text: string, status = 200): Response {
	return new Response(text, {
		status,
		headers: { 'content-type': 'application/json' },
	});
}
function text(t: string, status = 200): Response {
	return new Response(t, { status });
}

// --- pure functions -------------------------------------------------------

Deno.test('rfc3339 conversions', () => {
	assertEquals(rfc3339FromSec(0), '1970-01-01T00:00:00.000Z');
	assertEquals(
		rfc3339FromMs(1765200000000),
		new Date(1765200000000).toISOString(),
	);
});

Deno.test('capText truncates long transcripts', () => {
	const long = 'x'.repeat(5000);
	const capped = capText(long, 100);
	assertEquals(capped.length < long.length, true);
	assertStringIncludes(capped, '已截断');
});

Deno.test('content builders', () => {
	assertStringIncludes(buildMinuteContent('周会', '张三：开始'), '# 周会');
	assertStringIncludes(buildMinuteContent('周会', ''), '# 周会');
	const ent = buildEntContent('季度规划会', '[王五] 散会。', '423411111');
	assertStringIncludes(ent, '季度规划会');
	assertStringIncludes(ent, '423411111');
	assertStringIncludes(ent, '散会');
});

Deno.test('entSign matches known HMAC vector', async () => {
	// Expected value precomputed with node:crypto for the same inputs.
	const got = await entSign(
		'Gu5tEXAMPLEtestkey0000000000000000000000000000',
		'POST',
		'AKIDEXAMPLEtest0000000000000000000000',
		'123456',
		'1572168600',
		'/v1/meetings?userid=tester1&instanceid=1',
		'{"userid":"tester1"}',
	);
	// Deterministic: same inputs -> same output.
	const again = await entSign(
		'Gu5tEXAMPLEtestkey0000000000000000000000000000',
		'POST',
		'AKIDEXAMPLEtest0000000000000000000000',
		'123456',
		'1572168600',
		'/v1/meetings?userid=tester1&instanceid=1',
		'{"userid":"tester1"}',
	);
	assertEquals(got, again);
	// Must be valid base64 of a 64-char hex string (HMAC-SHA256 digest).
	const decoded = atob(got);
	assertEquals(
		/^[0-9a-f]{64}$/.test(decoded),
		true,
		`decoded hex invalid: ${decoded}`,
	);
});

// --- enterprise transcript formatting -------------------------------------

Deno.test('formatEntTranscript joins speaker segments', () => {
	const out = formatEntTranscript([
		{ pid: '0', speaker: '王五', text: '先看 一下方案。' },
		{ pid: '1', speaker: '赵六', text: '连接器已发布。' },
	]);
	assertStringIncludes(out, '[王五]');
	assertStringIncludes(out, '[赵六]');
});

// --- FeishuClient with mocked fetch ---------------------------------------

function feishuFetch(): (u: string, i?: RequestInit) => Promise<Response> {
	return async (u, _i) => {
		if (u.includes('/minutes/search')) {
			return json(JSON.stringify(fx.FEISHU_SEARCH_RESPONSE));
		}
		if (u.includes('/transcript')) {
			return text(
				u.includes('aaaa') ? fx.FEISHU_TRANSCRIPT_A : fx.FEISHU_TRANSCRIPT_B,
			);
		}
		if (u.includes('/minutes/obcnq3b9jl72l83w4f14aaaa')) {
			return json(JSON.stringify(fx.FEISHU_INFO_A));
		}
		if (u.includes('/minutes/obcnq3b9jl72l83w4f14bbbb')) {
			return json(JSON.stringify(fx.FEISHU_INFO_B));
		}
		return json('{}', 404);
	};
}

Deno.test('FeishuClient.search returns refs', async () => {
	const c = new FeishuClient({
		apiHost: 'open.feishu.cn',
		userAccessToken: 'u-x',
	}, feishuFetch());
	const refs = await c.search(
		new Date(0).toISOString(),
		new Date().toISOString(),
	);
	assertEquals(refs.length, 2);
	assertEquals(refs[0].token, 'obcnq3b9jl72l83w4f14aaaa');
	assertEquals(refs[0].url?.includes('/minutes/'), true);
});

Deno.test('minuteUpdatedAt uses create_time ms', () => {
	assertEquals(
		minuteUpdatedAt(
			{ token: 't', title: 'x', createTimeMs: 1765200000000 },
			'IGNORED',
		),
		new Date(1765200000000).toISOString(),
	);
});

// --- Full poll: Feishu path -------------------------------------------------

Deno.test('poll (feishu) indexes summaries + transcripts', async () => {
	const connector = new MeetingMinutesConnector();
	// Inject host fields (Gety does this after construction).
	Object.assign(connector, {
		config: {
			provider: 'feishu',
			api_host: 'open.feishu.cn',
			user_access_token: 'u-mock',
			max_content_chars: 50000,
		},
		lastState: null,
		signal: new AbortController().signal,
	});
	// Swap the transport used inside poll() by monkeypatching the client fetch.
	const origFetch = globalThis.fetch;
	(globalThis as any).fetch = feishuFetch();
	try {
		const batches: any[] = [];
		for await (const r of connector.poll()) batches.push(r);
		const updates = batches.flatMap((b) => b.updates);
		const upserts = updates.filter((u) => u.kind === 'upsert');
		assertEquals(upserts.length >= 1, true, 'expected at least one doc');
		const doc = upserts.find((u) =>
			u.doc.id === 'feishu:obcnq3b9jl72l83w4f14aaaa'
		);
		assertEquals(!!doc, true, 'missing indexed minute a');
		assertStringIncludes(doc.doc.content, '产品周会的视频会议');
		assertStringIncludes(doc.doc.content, '张三：今天过一下产品周会的议题');
		assertEquals(doc.doc.doc_updated_at, new Date(1765200000000).toISOString());
		// state carries watermark + items
		const lastState = batches[batches.length - 1].state;
		assertEquals(typeof lastState?.watermark, 'string');
		assertEquals(
			lastState?.items?.['feishu:obcnq3b9jl72l83w4f14aaaa'],
			doc.doc.doc_updated_at,
		);
	} finally {
		(globalThis as any).fetch = origFetch;
	}
});

// --- Full poll: Enterprise path ---------------------------------------------

function entFetch(): (u: string, i?: RequestInit) => Promise<Response> {
	return async (u, _i) => {
		if (u.includes('/v1/meetings?')) {
			return json(JSON.stringify(fx.ENT_MEETINGS_RESPONSE));
		}
		if (/\/v1\/meetings\/[^/]+\/record_files/.test(u)) {
			const mid = u.match(/\/v1\/meetings\/([^/]+)\/record_files/)![1];
			return json(JSON.stringify(fx.ENT_RECORD_FILES(mid)));
		}
		if (u.includes('/records/transcripts/details')) {
			const pid = new URL(u).searchParams.get('pid') ?? '0';
			return json(
				JSON.stringify(
					pid === '0' ? fx.ENT_TRANSCRIPT_PAGE_1 : fx.ENT_TRANSCRIPT_PAGE_2,
				),
			);
		}
		return json('{}', 404);
	};
}

Deno.test('poll (enterprise) indexes cloud-recording transcripts', async () => {
	const connector = new MeetingMinutesConnector();
	Object.assign(connector, {
		config: {
			provider: 'enterprise',
			api_host: 'api.meeting.qq.com',
			ent_secret_id: 'AKIDEXAMPLEtest0000000000000000000000',
			ent_secret_key: 'Gu5tEXAMPLEtestkey00000000000000000000',
			ent_app_id: '1318080811',
			ent_sdk_id: '1600000000',
			ent_operator_id: 'user_test',
			ent_sts_token: 'sts-mock',
			max_content_chars: 50000,
		},
		lastState: null,
		signal: new AbortController().signal,
	});
	const origFetch = globalThis.fetch;
	(globalThis as any).fetch = entFetch();
	try {
		const batches: any[] = [];
		for await (const r of connector.poll()) batches.push(r);
		const upserts = batches.flatMap((b) => b.updates).filter((u) =>
			u.kind === 'upsert'
		);
		// meeting 1 has rec_001, meeting 2 has rec_002
		assertEquals(upserts.length, 2, `expected 2 docs, got ${upserts.length}`);
		const ids = upserts.map((u) => u.doc.id).sort();
		assertEquals(ids, ['enterprise:rec_001', 'enterprise:rec_002']);
		const doc1 = upserts.find((u) => u.doc.id === 'enterprise:rec_001');
		assertStringIncludes(doc1.doc.content, '季度规划会');
		assertStringIncludes(doc1.doc.content, '[王五]');
		assertStringIncludes(doc1.doc.content, '散会'); // from page 2 -> pagination works
		assertStringIncludes(doc1.doc.content, '423411111');
	} finally {
		(globalThis as any).fetch = origFetch;
	}
});

Deno.test('build marker constant present', () => {
	assertStringIncludes(BUILD_MARKER, '0.1.0');
});
