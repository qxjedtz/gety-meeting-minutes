// deno-lint-ignore-file no-explicit-any
// Enterprise meeting (other) provider — implemented against the Tencent
// Meeting OpenAPI (api.meeting.qq.com, AK/SK enterprise self-built app).
//
// Signature (official): stringToSign =
//   METHOD + "\nX-TC-Key=" + secretId + "&X-TC-Nonce=" + nonce +
//   "&X-TC-Timestamp=" + timestamp + "\n" + uriWithQuery + "\n" + body
//   sig = Base64( hexLower( HMAC-SHA256(secretKey, stringToSign) ) )
//
// Endpoints used:
// - GET  /v1/meetings?userid&instanceid&pos&cursory   (meeting list, 20/page)
// - GET  /v1/meetings/{meeting_id}/record_files        (recording files)
// - GET  /v1/records/transcripts/details               (transcript, needs STS-Token)
// - GET  /v1/addresses/{record_file_id}?userid=        (recording detail incl. summary refs)
//
// NOTE: transcript details require an STS-Token obtained out-of-band (the
// platform delivers it via a Webhook callback after the operator triggers
// /v1/app/sts-token). A connector cannot receive Webhooks, so the user pastes
// a valid STS-Token into the `ent_sts_token` config field.
import type { FetchImpl } from './util.ts';

export interface EntConfig {
	apiHost: string;
	secretId: string;
	secretKey: string;
	appId?: string;
	sdkId?: string;
	operatorId: string;
	stsToken?: string;
}

export interface EntMeeting {
	meetingId: string;
	subject: string;
	startTimeSec?: number;
	endTimeSec?: number;
}

export interface EntRecordFile {
	recordFileId: string;
	meetingId: string;
	meetingCode?: string;
	recordEndTimeSec?: number;
}

export interface EntParagraph {
	pid: string;
	speaker?: string;
	text: string;
}

export class EntApiError extends Error {
	constructor(
		public status: number,
		public body: string,
		message: string,
	) {
		super(message);
	}
}

/** Pure signature function — exported for unit tests. */
export async function entSign(
	secretKey: string,
	method: string,
	secretId: string,
	nonce: string,
	timestamp: string,
	uriWithQuery: string,
	body: string,
): Promise<string> {
	const toSign =
		`${method}\nX-TC-Key=${secretId}&X-TC-Nonce=${nonce}&X-TC-Timestamp=${timestamp}\n${uriWithQuery}\n${body}`;
	const raw = await crypto.subtle.sign(
		'HMAC',
		await crypto.subtle.importKey(
			'raw',
			new TextEncoder().encode(secretKey),
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['sign'],
		),
		new TextEncoder().encode(toSign),
	);
	const hex = Array.from(new Uint8Array(raw))
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');
	// hex-encoded digest -> ASCII bytes -> base64
	const asciiBytes = new TextEncoder().encode(hex);
	const b64 = btoa(String.fromCharCode(...asciiBytes));
	return b64;
}

export class EntClient {
	constructor(
		private cfg: EntConfig,
		private fetchImpl: FetchImpl,
		private signal?: AbortSignal,
	) {}

	private base(): string {
		const host = this.cfg.apiHost.replace(/^https?:\/\//, '').replace(
			/\/+$/,
			'',
		);
		return `https://${host}`;
	}

	async #request<T>(
		method: 'GET' | 'POST',
		path: string,
		query: Record<string, string | number | undefined>,
		body?: unknown,
		useSts = false,
	): Promise<T> {
		const bodyStr = body === undefined ? '' : JSON.stringify(body);
		const parts: string[] = [];
		for (const [k, v] of Object.entries(query)) {
			if (v !== undefined && v !== '') {
				parts.push(`${k}=${encodeURIComponent(String(v))}`);
			}
		}
		const uri = parts.length ? `${path}?${parts.join('&')}` : path;
		const timestamp = String(Math.floor(Date.now() / 1000));
		const nonce = String(Math.floor(Math.random() * 900000) + 100000);
		const signature = await entSign(
			this.cfg.secretKey,
			method,
			this.cfg.secretId,
			nonce,
			timestamp,
			uri,
			bodyStr,
		);
		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
			'X-TC-Key': this.cfg.secretId,
			'X-TC-Nonce': nonce,
			'X-TC-Timestamp': timestamp,
			'X-TC-Signature': signature,
			'X-TC-Registered': '1',
		};
		if (this.cfg.appId) headers['AppId'] = this.cfg.appId;
		if (this.cfg.sdkId) headers['SdkId'] = this.cfg.sdkId;
		if (useSts && this.cfg.stsToken) headers['STS-Token'] = this.cfg.stsToken;
		const res = await this.fetchImpl(`${this.base()}${uri}`, {
			method,
			headers,
			body: method === 'POST' && bodyStr ? bodyStr : undefined,
			signal: this.signal,
		});
		const text = await res.text();
		let data: any;
		try {
			data = text ? JSON.parse(text) : {};
		} catch {
			throw new EntApiError(
				res.status,
				text.slice(0, 500),
				`响应不是合法 JSON（HTTP ${res.status}）`,
			);
		}
		if (
			!res.ok ||
			(data && typeof data.error_info === 'object' && data.error_info)
		) {
			const ei = data?.error_info;
			const msg = ei?.error_message ?? ei?.message ?? `HTTP ${res.status}`;
			throw new EntApiError(
				res.status,
				text.slice(0, 500),
				`企业会议 API 调用失败(${path}, HTTP ${res.status}): ${msg}`,
			);
		}
		return data as T;
	}

	/** List the operator's meetings from `fromSec` (UNIX seconds) onward. */
	async listMeetings(fromSec: number): Promise<EntMeeting[]> {
		const meetings: EntMeeting[] = [];
		let pos = fromSec;
		let cursory = 0;
		for (let page = 0; page < 50; page++) {
			this.signal?.throwIfAborted();
			const data = await this.#request<any>(
				'GET',
				'/v1/meetings',
				{
					userid: this.cfg.operatorId,
					instanceid: 1,
					pos,
					cursory: cursory || undefined,
				},
			);
			const list: any[] = Array.isArray(data?.meeting_info_list)
				? data.meeting_info_list
				: [];
			for (const m of list) {
				meetings.push({
					meetingId: String(m.meeting_id ?? ''),
					subject: typeof m.subject === 'string' && m.subject
						? m.subject
						: '未命名会议',
					startTimeSec: numOrNull(m.start_time),
					endTimeSec: numOrNull(m.end_time),
				});
			}
			const remaining = Number(data?.remaining ?? 0);
			if (remaining > 0 && data?.next_pos) {
				pos = Number(data.next_pos);
				if (data?.next_cursory) cursory = Number(data.next_cursory);
			} else {
				break;
			}
		}
		return meetings.filter((m) => m.meetingId);
	}

	/** Recording (cloud record) files of a meeting. */
	async listRecordFiles(meetingId: string): Promise<EntRecordFile[]> {
		const data = await this.#request<any>(
			'GET',
			`/v1/meetings/${encodeURIComponent(meetingId)}/record_files`,
			{
				userid: this.cfg.operatorId,
				instanceid: 1,
			},
		);
		const files: any[] = Array.isArray(data?.record_files)
			? data.record_files
			: [];
		return files
			.filter((f) => f?.record_file_id)
			.map((f) => ({
				recordFileId: String(f.record_file_id),
				meetingId: String(f.meeting_id ?? meetingId),
				meetingCode: typeof f.meeting_code === 'string'
					? f.meeting_code
					: undefined,
				recordEndTimeSec: numOrNull(f.record_end_time),
			}));
	}

	/**
	 * Full transcript paragraphs of a recording. Paginates via pid/limit when
	 * needed. Requires a valid STS-Token in config.
	 */
	async transcriptDetails(
		meetingId: string,
		recordFileId: string,
		limit = 100,
	): Promise<EntParagraph[]> {
		const paragraphs: EntParagraph[] = [];
		let pid = '0';
		for (let page = 0; page < 100; page++) {
			this.signal?.throwIfAborted();
			const data = await this.#request<any>(
				'GET',
				'/v1/records/transcripts/details',
				{
					meeting_id: meetingId,
					record_file_id: recordFileId,
					pid,
					limit,
					operator_id: this.cfg.operatorId,
					operator_id_type: 1,
				},
				undefined,
				true,
			);
			const list: any[] = Array.isArray(data?.minutes?.paragraphs)
				? data.minutes.paragraphs
				: [];
			for (const p of list) {
				const speaker = typeof p?.speaker_info?.username === 'string' &&
						p.speaker_info.username
					? p.speaker_info.username
					: undefined;
				const text = joinSentences(p?.sentences);
				paragraphs.push({ pid: String(p?.pid ?? ''), speaker, text });
			}
			if (!data?.more) break;
			const last = list.length ? String(list[list.length - 1]?.pid ?? '') : '';
			if (!last || last === pid) break;
			pid = last;
		}
		return paragraphs;
	}

	/** Recording detail (view/summary references). */
	async recordingDetail(recordFileId: string): Promise<any> {
		return await this.#request<any>(
			'GET',
			`/v1/addresses/${encodeURIComponent(recordFileId)}`,
			{ userid: this.cfg.operatorId },
			undefined,
			true,
		);
	}
}

function numOrNull(v: unknown): number | undefined {
	const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
	return Number.isFinite(n) ? n : undefined;
}

function joinSentences(sentences: unknown): string {
	if (!Array.isArray(sentences)) return '';
	const words: string[] = [];
	for (const s of sentences) {
		const arr = Array.isArray(s?.words) ? s.words : [];
		for (const w of arr) {
			if (typeof w?.text === 'string') words.push(w.text);
		}
	}
	return words.join('').trim();
}

/** Build searchable content from paragraphs: [HH:MM] speaker: text per line. */
export function formatEntTranscript(paragraphs: EntParagraph[]): string {
	const lines: string[] = [];
	for (const p of paragraphs) {
		lines.push(p.speaker ? `[${p.speaker}] ${p.text}` : p.text);
	}
	return lines.join('\n').trim();
}

/** Build the searchable document content for an enterprise meeting record. */
export function buildEntContent(
	subject: string,
	transcript: string,
	meetingCode?: string,
): string {
	const head = [`# ${subject}`];
	if (meetingCode) head.push(`会议编号: ${meetingCode}`);
	head.push('', '## 逐字稿', transcript.trim());
	return head.join('\n').trim();
}
