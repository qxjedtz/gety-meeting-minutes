// deno-lint-ignore-file no-explicit-any
// Feishu (Lark) Minutes provider.
//
// Endpoints (open.feishu.cn, tenant or user access token):
// - POST /open-apis/minutes/v1/minutes/search  (user_access_token only)
// - GET  /open-apis/minutes/v1/minutes/:minute_token
// - GET  /open-apis/minutes/v1/minutes/:minute_token/transcript
// - POST /open-apis/auth/v3/tenant_access_token/internal
import { type FetchImpl, rfc3339FromMs } from './util.ts';

export interface FeishuConfig {
	apiHost: string;
	userAccessToken?: string;
	appId?: string;
	appSecret?: string;
}

export interface FeishuMinuteRef {
	token: string;
	title: string;
	url?: string;
	createTimeMs?: number;
}

export interface FeishuMinuteInfo {
	token: string;
	title: string;
	url?: string;
	createTimeMs?: number;
}

class ApiError extends Error {
	constructor(
		public status: number,
		public code: string,
		message: string,
	) {
		super(message);
	}
}

async function readJson(res: Response): Promise<any> {
	const text = await res.text();
	try {
		return text ? JSON.parse(text) : {};
	} catch {
		throw new ApiError(
			res.status,
			'bad_json',
			`响应不是合法 JSON（HTTP ${res.status}）`,
		);
	}
}

export class FeishuClient {
	#cachedTenant: { value: string; expireAt: number } | null = null;

	constructor(
		private cfg: FeishuConfig,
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

	async #authHeader(): Promise<string> {
		if (this.cfg.userAccessToken) {
			return `Bearer ${this.cfg.userAccessToken}`;
		}
		if (this.cfg.appId && this.cfg.appSecret) {
			return `Bearer ${await this.#tenantToken()}`;
		}
		throw new Error(
			'飞书来源需要 user_access_token（搜索妙记必须用户令牌），或 App ID + App Secret。',
		);
	}

	async #tenantToken(): Promise<string> {
		const now = Date.now();
		if (this.#cachedTenant && now < this.#cachedTenant.expireAt) {
			return this.#cachedTenant.value;
		}
		const res = await this.fetchImpl(
			`${this.base()}/open-apis/auth/v3/tenant_access_token/internal`,
			{
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					app_id: this.cfg.appId,
					app_secret: this.cfg.appSecret,
				}),
				signal: this.signal,
			},
		);
		const data = await readJson(res);
		const token = data?.tenant_access_token;
		if (!token || typeof token !== 'string') {
			throw new ApiError(
				res.status,
				data?.code ?? 'auth_failed',
				`获取 tenant_access_token 失败: ${data?.msg ?? '未知错误'}`,
			);
		}
		const expire = typeof data.expire === 'number' ? data.expire : 7200;
		this.#cachedTenant = {
			value: token,
			expireAt: now + (expire - 120) * 1000,
		};
		return token;
	}

	/** Search minutes created between two ISO 8601 timestamps. */
	async search(
		startIso: string,
		endIso: string,
	): Promise<FeishuMinuteRef[]> {
		const auth = await this.#authHeader();
		const refs: FeishuMinuteRef[] = [];
		let pageToken = '';
		for (let page = 0; page < 100; page++) {
			this.signal?.throwIfAborted();
			const qs = new URLSearchParams({
				page_size: '30',
				user_id_type: 'open_id',
			});
			if (pageToken) qs.set('page_token', pageToken);
			const res = await this.fetchImpl(
				`${this.base()}/open-apis/minutes/v1/minutes/search?${qs}`,
				{
					method: 'POST',
					headers: {
						'authorization': auth,
						'content-type': 'application/json; charset=utf-8',
					},
					body: JSON.stringify({
						query: '',
						filter: { create_time: { start_time: startIso, end_time: endIso } },
					}),
					signal: this.signal,
				},
			);
			const data = await readJson(res);
			if (data?.code !== 0) {
				throw new ApiError(
					res.status,
					String(data?.code ?? 'search_failed'),
					`搜索妙记失败: ${data?.msg ?? '未知错误'}`,
				);
			}
			const items: any[] = Array.isArray(data?.data?.items)
				? data.data.items
				: [];
			for (const item of items) {
				refs.push({
					token: String(item?.token ?? ''),
					title: String(
						item?.display_info ?? item?.meta_data?.description ?? '',
					),
					url: typeof item?.meta_data?.app_link === 'string' &&
							item.meta_data.app_link
						? item.meta_data.app_link
						: undefined,
					createTimeMs: parseMs(item?.create_time),
				});
			}
			const hasMore = Boolean(data?.data?.has_more) && data?.data?.page_token;
			if (!hasMore) break;
			pageToken = String(data.data.page_token);
		}
		return refs.filter((r) => r.token);
	}

	async info(minuteToken: string): Promise<FeishuMinuteInfo> {
		const auth = await this.#authHeader();
		const res = await this.fetchImpl(
			`${this.base()}/open-apis/minutes/v1/minutes/${
				encodeURIComponent(minuteToken)
			}`,
			{ headers: { authorization: auth }, signal: this.signal },
		);
		const data = await readJson(res);
		if (res.status !== 200) {
			throw new ApiError(
				res.status,
				String(data?.code ?? 'info_failed'),
				`获取妙记信息失败(${minuteToken.slice(0, 6)}…): ${
					data?.msg ?? res.status
				}`,
			);
		}
		const m = data?.data?.minute ?? {};
		return {
			token: minuteToken,
			title: typeof m.title === 'string' && m.title
				? m.title
				: `妙记 ${minuteToken}`,
			url: typeof m.url === 'string' && m.url ? m.url : undefined,
			createTimeMs: parseMs(m.create_time),
		};
	}

	/** Full transcript (txt with speakers + timestamps when requested). */
	async transcript(
		minuteToken: string,
		opts: { needSpeaker?: boolean; needTimestamp?: boolean } = {},
	): Promise<string> {
		const auth = await this.#authHeader();
		const qs = new URLSearchParams({
			need_speaker: String(opts.needSpeaker ?? true),
			need_timestamp: String(opts.needTimestamp ?? true),
			file_format: 'txt',
		});
		const res = await this.fetchImpl(
			`${this.base()}/open-apis/minutes/v1/minutes/${
				encodeURIComponent(minuteToken)
			}/transcript?${qs}`,
			{ headers: { authorization: auth }, signal: this.signal },
		);
		if (!res.ok) {
			let detail = '';
			try {
				const data = await res.json();
				detail = data?.msg ? `: ${data.msg}` : '';
			} catch {
				// binary/empty body — fall back to status only
			}
			throw new ApiError(
				res.status,
				`transcript_${res.status}`,
				`导出逐字稿失败(${
					minuteToken.slice(0, 6)
				}…, HTTP ${res.status})${detail}`,
			);
		}
		return await res.text();
	}
}

function parseMs(v: unknown): number | undefined {
	if (typeof v === 'number' && Number.isFinite(v)) return v;
	if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
	return undefined;
}

export function minuteUpdatedAt(
	info: FeishuMinuteInfo,
	fallbackIso: string,
): string {
	return info.createTimeMs ? rfc3339FromMs(info.createTimeMs) : fallbackIso;
}

/** Build the searchable document content: title line + transcript body. */
export function buildMinuteContent(title: string, transcript: string): string {
	const parts = [`# ${title}`, '', transcript.trim()].filter((s) =>
		s !== undefined
	);
	return parts.join('\n').trim();
}
