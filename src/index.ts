import {
	Connector,
	del,
	type PollResult,
	upsert,
} from '@gety-ai/connector-sdk';
import type { ManifestConfig } from './gen/manifest.d.ts';
import { buildMinuteContent, FeishuClient, minuteUpdatedAt } from './feishu.ts';
import { buildEntContent, EntClient, formatEntTranscript } from './tencent.ts';
import { abortableSleep, capText, rfc3339FromSec, toNumber } from './util.ts';

export const BUILD_MARKER = 'build hks-meeting-minutes 0.1.0';

export interface SyncState {
	/** Last sync completed at (RFC 3339). */
	watermark?: string;
	/** Known doc id -> source updated_at (RFC 3339). */
	items?: Record<string, string>;
}

/** Number of documents per yielded batch — keeps frames small and alive. */
const BATCH_SIZE = 5;
/** Overlap window (ms) re-scanned every poll to catch updates. */
const OVERLAP_MS = 24 * 3600 * 1000;

function isoToMs(iso: string): number {
	const t = Date.parse(iso);
	return Number.isFinite(t) ? t : 0;
}

export default class MeetingMinutesConnector
	extends Connector<ManifestConfig, SyncState> {
	async *poll(): AsyncGenerator<PollResult, void, unknown> {
		const cfg = this.config;
		const provider = String(cfg.provider ?? 'feishu');
		const maxChars = toNumber(cfg.max_content_chars, 200_000);
		const lookbackMs = toNumber(cfg.lookback_days, 30) * 24 * 3600 * 1000;
		const state: SyncState = this.lastState ?? {};
		const nowMs = Date.now();
		const fromMs = state.watermark
			? Math.max(isoToMs(state.watermark) - OVERLAP_MS, nowMs - lookbackMs)
			: nowMs - lookbackMs;
		const newItems: Record<string, string> = { ...(state.items ?? {}) };
		let watermark = new Date().toISOString();

		console.info(BUILD_MARKER);
		console.info(
			`provider=${provider} sync window starts ${
				new Date(fromMs).toISOString()
			}`,
		);

		if (provider === 'feishu') {
			const client = new FeishuClient(
				{
					apiHost: String(cfg.api_host ?? 'open.feishu.cn'),
					userAccessToken: cfg.user_access_token,
					appId: cfg.feishu_app_id,
					appSecret: cfg.feishu_app_secret,
				},
				(url, init) =>
					fetch(url, { ...init, signal: init?.signal ?? this.signal }),
				this.signal,
			);
			const refs = await client.search(
				new Date(fromMs).toISOString(),
				new Date(nowMs).toISOString(),
			);
			console.info(`feishu: found ${refs.length} minute(s) in window`);

			let batch: PollResult['updates'] = [];
			let done = 0;
			for (const ref of refs) {
				this.signal.throwIfAborted();
				const id = `feishu:${ref.token}`;
				const prev = state.items?.[id];
				if (prev && !ref.createTimeMs) continue; // no change signal, skip
				if (
					prev && ref.createTimeMs &&
					new Date(ref.createTimeMs).toISOString() <= prev
				) continue;
				try {
					const info = await client.info(ref.token);
					const transcript = await client.transcript(ref.token);
					const updatedAt = minuteUpdatedAt(info, new Date().toISOString());
					newItems[id] = updatedAt;
					batch.push(
						upsert({
							id,
							title: `${info.title} ${updatedAt.slice(0, 10)}`.trim(),
							content: capText(
								buildMinuteContent(info.title, transcript),
								maxChars,
							),
							content_format: 'plaintext',
							doc_type: 'meeting:minutes',
							doc_updated_at: updatedAt,
							metadata: {
								...(info.url ? { url: info.url } : {}),
								created_at: updatedAt,
								provider: 'feishu',
							},
						}),
					);
					done++;
					console.info(`feishu: ${done}/${refs.length} indexed (${id})`);
				} catch (err) {
					console.warn(
						`feishu: failed to index ${id}: ${(err as Error).message}`,
					);
				}
				if (batch.length >= BATCH_SIZE) {
					yield { updates: batch, state: { watermark, items: newItems } };
					batch = [];
					await abortableSleep(200, this.signal);
				}
			}
			if (batch.length) {
				yield { updates: batch, state: { watermark, items: newItems } };
			}

			// Deletions: known items inside the window that vanished from the search.
			const seen = new Set(refs.map((r) => `feishu:${r.token}`));
			const deletes: PollResult['updates'] = [];
			for (const [id, updatedAt] of Object.entries(newItems)) {
				if (
					id.startsWith('feishu:') && !seen.has(id) &&
					isoToMs(updatedAt) >= fromMs
				) {
					deletes.push(del(id));
					delete newItems[id];
				}
			}
			if (deletes.length) {
				console.info(`feishu: removing ${deletes.length} deleted minute(s)`);
				yield { updates: deletes, state: { watermark, items: newItems } };
			}
		} else {
			// Enterprise (other) provider.
			if (!cfg.ent_secret_id || !cfg.ent_secret_key || !cfg.ent_operator_id) {
				throw new Error(
					'企业会议（其它）来源需要 SecretId、SecretKey 与操作者 userid。',
				);
			}
			const client = new EntClient(
				{
					apiHost: String(cfg.api_host ?? ''),
					secretId: String(cfg.ent_secret_id),
					secretKey: String(cfg.ent_secret_key),
					appId: cfg.ent_app_id,
					sdkId: cfg.ent_sdk_id,
					operatorId: String(cfg.ent_operator_id),
					stsToken: cfg.ent_sts_token,
				},
				(url, init) =>
					fetch(url, { ...init, signal: init?.signal ?? this.signal }),
				this.signal,
			);
			const meetings = await client.listMeetings(Math.floor(fromMs / 1000));
			console.info(`enterprise: found ${meetings.length} meeting(s) in window`);

			let batch: PollResult['updates'] = [];
			let done = 0;
			for (const meeting of meetings) {
				this.signal.throwIfAborted();
				try {
					const files = await client.listRecordFiles(meeting.meetingId);
					if (!files.length) continue;
					for (const file of files) {
						this.signal.throwIfAborted();
						const id = `enterprise:${file.recordFileId}`;
						const updatedAt = rfc3339FromSec(
							file.recordEndTimeSec ?? meeting.endTimeSec ??
								Math.floor(nowMs / 1000),
						);
						newItems[id] = updatedAt;
						const paragraphs = await client.transcriptDetails(
							meeting.meetingId,
							file.recordFileId,
						);
						const transcript = formatEntTranscript(paragraphs);
						batch.push(
							upsert({
								id,
								title: `${meeting.subject} ${updatedAt.slice(0, 10)}`.trim(),
								content: capText(
									buildEntContent(
										meeting.subject,
										transcript,
										file.meetingCode,
									),
									maxChars,
								),
								content_format: 'plaintext',
								doc_type: 'meeting:minutes',
								doc_updated_at: updatedAt,
								metadata: {
									created_at: rfc3339FromSec(
										meeting.startTimeSec ?? file.recordEndTimeSec ??
											Math.floor(nowMs / 1000),
									),
									provider: 'enterprise',
								},
							}),
						);
						done++;
						console.info(
							`enterprise: ${done}/${meetings.length} meetings processed (${id})`,
						);
						if (batch.length >= BATCH_SIZE) {
							yield { updates: batch, state: { watermark, items: newItems } };
							batch = [];
							await abortableSleep(200, this.signal);
						}
					}
				} catch (err) {
					console.warn(
						`enterprise: failed meeting ${meeting.meetingId}: ${
							(err as Error).message
						}`,
					);
				}
			}
			if (batch.length) {
				yield { updates: batch, state: { watermark, items: newItems } };
			}
		}

		watermark = new Date().toISOString();
		yield { updates: [], state: { watermark, items: newItems } };
	}
}
