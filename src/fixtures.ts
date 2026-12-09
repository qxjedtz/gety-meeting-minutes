// Test fixtures for both provider code paths. Public identifiers are kept
// neutral; the enterprise fixture mirrors the OpenAPI shapes used by
// api.meeting.qq.com (meetings / record_files / transcripts details).

export const FEISHU_SEARCH_RESPONSE = {
	code: 0,
	msg: 'success',
	data: {
		items: [
			{
				token: 'obcnq3b9jl72l83w4f14aaaa',
				display_info: '产品周会',
				meta_data: {
					app_link:
						'https://example.feishu.cn/minutes/obcnq3b9jl72l83w4f14aaaa',
					description: '产品周会纪要',
				},
				create_time: '1765200000000',
			},
			{
				token: 'obcnq3b9jl72l83w4f14bbbb',
				display_info: '技术评审',
				meta_data: {
					app_link:
						'https://example.feishu.cn/minutes/obcnq3b9jl72l83w4f14bbbb',
				},
			},
		],
		has_more: false,
	},
};

export const FEISHU_INFO_A = {
	code: 0,
	msg: 'success',
	data: {
		minute: {
			token: 'obcnq3b9jl72l83w4f14aaaa',
			title: '产品周会的视频会议',
			create_time: '1765200000000',
			duration: '314000',
			url: 'https://example.feishu.cn/minutes/obcnq3b9jl72l83w4f14aaaa',
		},
	},
};

export const FEISHU_INFO_B = {
	code: 0,
	msg: 'success',
	data: {
		minute: {
			token: 'obcnq3b9jl72l83w4f14bbbb',
			title: '技术评审',
			create_time: '1765286400000',
			url: 'https://example.feishu.cn/minutes/obcnq3b9jl72l83w4f14bbbb',
		},
	},
};

export const FEISHU_TRANSCRIPT_A =
	'00:00:00 张三：今天过一下产品周会的议题。\n00:00:21 李四：第一项是连接器发布计划。';
export const FEISHU_TRANSCRIPT_B = ''; // edge case: empty transcript

export const ENT_MEETINGS_RESPONSE = {
	meeting_number: 2,
	next_pos: 0,
	remaining: 0,
	meeting_info_list: [
		{
			subject: '季度规划会',
			meeting_id: '1318080811111111111',
			meeting_code: '423411111',
			status: 'MEETING_STATE_ENDED',
			start_time: '1765200000',
			end_time: '1765203600',
		},
		{
			subject: '临时讨论',
			meeting_id: '1318080811111111112',
			meeting_code: '423411112',
			status: 'MEETING_STATE_ENDED',
			start_time: '1765286400',
			end_time: '1765287000',
		},
	],
};

export const ENT_RECORD_FILES = (meetingId: string) => ({
	meeting_id: meetingId,
	record_files: [
		{
			record_file_id: meetingId === '1318080811111111111'
				? 'rec_001'
				: 'rec_002',
			meeting_id: meetingId,
			meeting_code: meetingId === '1318080811111111111'
				? '423411111'
				: '423411112',
			record_end_time: '1765203600',
		},
	],
});

// Transcript detail page 1: has more; page 2: last paragraph.
export const ENT_TRANSCRIPT_PAGE_1 = {
	more: true,
	minutes: {
		paragraphs: [
			{
				pid: '0',
				start_time: 4400,
				end_time: 42950,
				speaker_info: { userid: 'user_a', username: '王五' },
				sentences: [
					{
						sid: '0',
						start_time: 4400,
						end_time: 9500,
						words: [{ wid: '0', text: '先看' }, {
							wid: '1',
							text: '一下方案。',
						}],
					},
					{
						sid: '1',
						start_time: 12140,
						end_time: 12560,
						words: [{ wid: '2', text: '可以。' }],
					},
				],
			},
			{
				pid: '1',
				start_time: 43920,
				end_time: 56900,
				speaker_info: { userid: 'user_b', username: '赵六' },
				sentences: [
					{
						sid: '2',
						start_time: 43920,
						end_time: 45300,
						words: [{ wid: '3', text: '连接器已经发布。' }],
					},
				],
			},
		],
		keywords: ['方案', '连接器'],
	},
};

export const ENT_TRANSCRIPT_PAGE_2 = {
	more: false,
	minutes: {
		paragraphs: [
			{
				pid: '2',
				start_time: 60000,
				end_time: 63000,
				speaker_info: { username: '王五' },
				sentences: [{
					sid: '3',
					start_time: 60000,
					end_time: 63000,
					words: [{ wid: '4', text: '散会。' }],
				}],
			},
		],
	},
};
