// src/index.ts
import {
  Connector,
  del,
  upsert
} from "@gety-ai/connector-sdk";

// src/util.ts
function rfc3339FromSec(sec) {
  const n = typeof sec === "string" ? Number(sec) : sec;
  return new Date(n * 1e3).toISOString();
}
function rfc3339FromMs(ms) {
  const n = typeof ms === "string" ? Number(ms) : ms;
  return new Date(n).toISOString();
}
function capText(text, max) {
  if (max <= 0 || text.length <= max) return text;
  return `${text.slice(0, max)}

[... \u5185\u5BB9\u8FC7\u957F\u5DF2\u622A\u65AD ...]`;
}
function toNumber(value, fallback) {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

// src/feishu.ts
var ApiError = class extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
};
async function readJson(res) {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new ApiError(
      res.status,
      "bad_json",
      `\u54CD\u5E94\u4E0D\u662F\u5408\u6CD5 JSON\uFF08HTTP ${res.status}\uFF09`
    );
  }
}
var FeishuClient = class {
  constructor(cfg, fetchImpl, signal) {
    this.cfg = cfg;
    this.fetchImpl = fetchImpl;
    this.signal = signal;
  }
  #cachedTenant = null;
  base() {
    const host = this.cfg.apiHost.replace(/^https?:\/\//, "").replace(
      /\/+$/,
      ""
    );
    return `https://${host}`;
  }
  async #authHeader() {
    if (this.cfg.userAccessToken) {
      return `Bearer ${this.cfg.userAccessToken}`;
    }
    if (this.cfg.appId && this.cfg.appSecret) {
      return `Bearer ${await this.#tenantToken()}`;
    }
    throw new Error(
      "\u98DE\u4E66\u6765\u6E90\u9700\u8981 user_access_token\uFF08\u641C\u7D22\u5999\u8BB0\u5FC5\u987B\u7528\u6237\u4EE4\u724C\uFF09\uFF0C\u6216 App ID + App Secret\u3002"
    );
  }
  async #tenantToken() {
    const now = Date.now();
    if (this.#cachedTenant && now < this.#cachedTenant.expireAt) {
      return this.#cachedTenant.value;
    }
    const res = await this.fetchImpl(
      `${this.base()}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          app_id: this.cfg.appId,
          app_secret: this.cfg.appSecret
        }),
        signal: this.signal
      }
    );
    const data = await readJson(res);
    const token = data?.tenant_access_token;
    if (!token || typeof token !== "string") {
      throw new ApiError(
        res.status,
        data?.code ?? "auth_failed",
        `\u83B7\u53D6 tenant_access_token \u5931\u8D25: ${data?.msg ?? "\u672A\u77E5\u9519\u8BEF"}`
      );
    }
    const expire = typeof data.expire === "number" ? data.expire : 7200;
    this.#cachedTenant = {
      value: token,
      expireAt: now + (expire - 120) * 1e3
    };
    return token;
  }
  /** Search minutes created between two ISO 8601 timestamps. */
  async search(startIso, endIso) {
    const auth = await this.#authHeader();
    const refs = [];
    let pageToken = "";
    for (let page = 0; page < 100; page++) {
      this.signal?.throwIfAborted();
      const qs = new URLSearchParams({
        page_size: "30",
        user_id_type: "open_id"
      });
      if (pageToken) qs.set("page_token", pageToken);
      const res = await this.fetchImpl(
        `${this.base()}/open-apis/minutes/v1/minutes/search?${qs}`,
        {
          method: "POST",
          headers: {
            "authorization": auth,
            "content-type": "application/json; charset=utf-8"
          },
          body: JSON.stringify({
            query: "",
            filter: { create_time: { start_time: startIso, end_time: endIso } }
          }),
          signal: this.signal
        }
      );
      const data = await readJson(res);
      if (data?.code !== 0) {
        throw new ApiError(
          res.status,
          String(data?.code ?? "search_failed"),
          `\u641C\u7D22\u5999\u8BB0\u5931\u8D25: ${data?.msg ?? "\u672A\u77E5\u9519\u8BEF"}`
        );
      }
      const items = Array.isArray(data?.data?.items) ? data.data.items : [];
      for (const item of items) {
        refs.push({
          token: String(item?.token ?? ""),
          title: String(
            item?.display_info ?? item?.meta_data?.description ?? ""
          ),
          url: typeof item?.meta_data?.app_link === "string" && item.meta_data.app_link ? item.meta_data.app_link : void 0,
          createTimeMs: parseMs(item?.create_time)
        });
      }
      const hasMore = Boolean(data?.data?.has_more) && data?.data?.page_token;
      if (!hasMore) break;
      pageToken = String(data.data.page_token);
    }
    return refs.filter((r) => r.token);
  }
  async info(minuteToken) {
    const auth = await this.#authHeader();
    const res = await this.fetchImpl(
      `${this.base()}/open-apis/minutes/v1/minutes/${encodeURIComponent(minuteToken)}`,
      { headers: { authorization: auth }, signal: this.signal }
    );
    const data = await readJson(res);
    if (res.status !== 200) {
      throw new ApiError(
        res.status,
        String(data?.code ?? "info_failed"),
        `\u83B7\u53D6\u5999\u8BB0\u4FE1\u606F\u5931\u8D25(${minuteToken.slice(0, 6)}\u2026): ${data?.msg ?? res.status}`
      );
    }
    const m = data?.data?.minute ?? {};
    return {
      token: minuteToken,
      title: typeof m.title === "string" && m.title ? m.title : `\u5999\u8BB0 ${minuteToken}`,
      url: typeof m.url === "string" && m.url ? m.url : void 0,
      createTimeMs: parseMs(m.create_time)
    };
  }
  /** Full transcript (txt with speakers + timestamps when requested). */
  async transcript(minuteToken, opts = {}) {
    const auth = await this.#authHeader();
    const qs = new URLSearchParams({
      need_speaker: String(opts.needSpeaker ?? true),
      need_timestamp: String(opts.needTimestamp ?? true),
      file_format: "txt"
    });
    const res = await this.fetchImpl(
      `${this.base()}/open-apis/minutes/v1/minutes/${encodeURIComponent(minuteToken)}/transcript?${qs}`,
      { headers: { authorization: auth }, signal: this.signal }
    );
    if (!res.ok) {
      let detail = "";
      try {
        const data = await res.json();
        detail = data?.msg ? `: ${data.msg}` : "";
      } catch {
      }
      throw new ApiError(
        res.status,
        `transcript_${res.status}`,
        `\u5BFC\u51FA\u9010\u5B57\u7A3F\u5931\u8D25(${minuteToken.slice(0, 6)}\u2026, HTTP ${res.status})${detail}`
      );
    }
    return await res.text();
  }
};
function parseMs(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\d+$/.test(v)) return Number(v);
  return void 0;
}
function minuteUpdatedAt(info, fallbackIso) {
  return info.createTimeMs ? rfc3339FromMs(info.createTimeMs) : fallbackIso;
}
function buildMinuteContent(title, transcript) {
  const parts = [`# ${title}`, "", transcript.trim()].filter(
    (s) => s !== void 0
  );
  return parts.join("\n").trim();
}

// src/tencent.ts
var EntApiError = class extends Error {
  constructor(status, body, message) {
    super(message);
    this.status = status;
    this.body = body;
  }
};
async function entSign(secretKey, method, secretId, nonce, timestamp, uriWithQuery, body) {
  const toSign = `${method}
X-TC-Key=${secretId}&X-TC-Nonce=${nonce}&X-TC-Timestamp=${timestamp}
${uriWithQuery}
${body}`;
  const raw = await crypto.subtle.sign(
    "HMAC",
    await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secretKey),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    ),
    new TextEncoder().encode(toSign)
  );
  const hex = Array.from(new Uint8Array(raw)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const asciiBytes = new TextEncoder().encode(hex);
  const b64 = btoa(String.fromCharCode(...asciiBytes));
  return b64;
}
var EntClient = class {
  constructor(cfg, fetchImpl, signal) {
    this.cfg = cfg;
    this.fetchImpl = fetchImpl;
    this.signal = signal;
  }
  base() {
    const host = this.cfg.apiHost.replace(/^https?:\/\//, "").replace(
      /\/+$/,
      ""
    );
    return `https://${host}`;
  }
  async #request(method, path, query, body, useSts = false) {
    const bodyStr = body === void 0 ? "" : JSON.stringify(body);
    const parts = [];
    for (const [k, v] of Object.entries(query)) {
      if (v !== void 0 && v !== "") {
        parts.push(`${k}=${encodeURIComponent(String(v))}`);
      }
    }
    const uri = parts.length ? `${path}?${parts.join("&")}` : path;
    const timestamp = String(Math.floor(Date.now() / 1e3));
    const nonce = String(Math.floor(Math.random() * 9e5) + 1e5);
    const signature = await entSign(
      this.cfg.secretKey,
      method,
      this.cfg.secretId,
      nonce,
      timestamp,
      uri,
      bodyStr
    );
    const headers = {
      "Content-Type": "application/json",
      "X-TC-Key": this.cfg.secretId,
      "X-TC-Nonce": nonce,
      "X-TC-Timestamp": timestamp,
      "X-TC-Signature": signature,
      "X-TC-Registered": "1"
    };
    if (this.cfg.appId) headers["AppId"] = this.cfg.appId;
    if (this.cfg.sdkId) headers["SdkId"] = this.cfg.sdkId;
    if (useSts && this.cfg.stsToken) headers["STS-Token"] = this.cfg.stsToken;
    const res = await this.fetchImpl(`${this.base()}${uri}`, {
      method,
      headers,
      body: method === "POST" && bodyStr ? bodyStr : void 0,
      signal: this.signal
    });
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new EntApiError(
        res.status,
        text.slice(0, 500),
        `\u54CD\u5E94\u4E0D\u662F\u5408\u6CD5 JSON\uFF08HTTP ${res.status}\uFF09`
      );
    }
    if (!res.ok || data && typeof data.error_info === "object" && data.error_info) {
      const ei = data?.error_info;
      const msg = ei?.error_message ?? ei?.message ?? `HTTP ${res.status}`;
      throw new EntApiError(
        res.status,
        text.slice(0, 500),
        `\u4F01\u4E1A\u4F1A\u8BAE API \u8C03\u7528\u5931\u8D25(${path}, HTTP ${res.status}): ${msg}`
      );
    }
    return data;
  }
  /** List the operator's meetings from `fromSec` (UNIX seconds) onward. */
  async listMeetings(fromSec) {
    const meetings = [];
    let pos = fromSec;
    let cursory = 0;
    for (let page = 0; page < 50; page++) {
      this.signal?.throwIfAborted();
      const data = await this.#request(
        "GET",
        "/v1/meetings",
        {
          userid: this.cfg.operatorId,
          instanceid: 1,
          pos,
          cursory: cursory || void 0
        }
      );
      const list = Array.isArray(data?.meeting_info_list) ? data.meeting_info_list : [];
      for (const m of list) {
        meetings.push({
          meetingId: String(m.meeting_id ?? ""),
          subject: typeof m.subject === "string" && m.subject ? m.subject : "\u672A\u547D\u540D\u4F1A\u8BAE",
          startTimeSec: numOrNull(m.start_time),
          endTimeSec: numOrNull(m.end_time)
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
  async listRecordFiles(meetingId) {
    const data = await this.#request(
      "GET",
      `/v1/meetings/${encodeURIComponent(meetingId)}/record_files`,
      {
        userid: this.cfg.operatorId,
        instanceid: 1
      }
    );
    const files = Array.isArray(data?.record_files) ? data.record_files : [];
    return files.filter((f) => f?.record_file_id).map((f) => ({
      recordFileId: String(f.record_file_id),
      meetingId: String(f.meeting_id ?? meetingId),
      meetingCode: typeof f.meeting_code === "string" ? f.meeting_code : void 0,
      recordEndTimeSec: numOrNull(f.record_end_time)
    }));
  }
  /**
   * Full transcript paragraphs of a recording. Paginates via pid/limit when
   * needed. Requires a valid STS-Token in config.
   */
  async transcriptDetails(meetingId, recordFileId, limit = 100) {
    const paragraphs = [];
    let pid = "0";
    for (let page = 0; page < 100; page++) {
      this.signal?.throwIfAborted();
      const data = await this.#request(
        "GET",
        "/v1/records/transcripts/details",
        {
          meeting_id: meetingId,
          record_file_id: recordFileId,
          pid,
          limit,
          operator_id: this.cfg.operatorId,
          operator_id_type: 1
        },
        void 0,
        true
      );
      const list = Array.isArray(data?.minutes?.paragraphs) ? data.minutes.paragraphs : [];
      for (const p of list) {
        const speaker = typeof p?.speaker_info?.username === "string" && p.speaker_info.username ? p.speaker_info.username : void 0;
        const text = joinSentences(p?.sentences);
        paragraphs.push({ pid: String(p?.pid ?? ""), speaker, text });
      }
      if (!data?.more) break;
      const last = list.length ? String(list[list.length - 1]?.pid ?? "") : "";
      if (!last || last === pid) break;
      pid = last;
    }
    return paragraphs;
  }
  /** Recording detail (view/summary references). */
  async recordingDetail(recordFileId) {
    return await this.#request(
      "GET",
      `/v1/addresses/${encodeURIComponent(recordFileId)}`,
      { userid: this.cfg.operatorId },
      void 0,
      true
    );
  }
};
function numOrNull(v) {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : void 0;
}
function joinSentences(sentences) {
  if (!Array.isArray(sentences)) return "";
  const words = [];
  for (const s of sentences) {
    const arr = Array.isArray(s?.words) ? s.words : [];
    for (const w of arr) {
      if (typeof w?.text === "string") words.push(w.text);
    }
  }
  return words.join("").trim();
}
function formatEntTranscript(paragraphs) {
  const lines = [];
  for (const p of paragraphs) {
    lines.push(p.speaker ? `[${p.speaker}] ${p.text}` : p.text);
  }
  return lines.join("\n").trim();
}
function buildEntContent(subject, transcript, meetingCode) {
  const head = [`# ${subject}`];
  if (meetingCode) head.push(`\u4F1A\u8BAE\u7F16\u53F7: ${meetingCode}`);
  head.push("", "## \u9010\u5B57\u7A3F", transcript.trim());
  return head.join("\n").trim();
}

// src/index.ts
var BUILD_MARKER = "build hks-meeting-minutes 0.1.0";
var BATCH_SIZE = 5;
var OVERLAP_MS = 24 * 3600 * 1e3;
function isoToMs(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}
var MeetingMinutesConnector = class extends Connector {
  async *poll() {
    const cfg = this.config;
    const provider = String(cfg.provider ?? "feishu");
    const maxChars = toNumber(cfg.max_content_chars, 2e5);
    const lookbackMs = toNumber(cfg.lookback_days, 30) * 24 * 3600 * 1e3;
    const state = this.lastState ?? {};
    const nowMs = Date.now();
    const fromMs = state.watermark ? Math.max(isoToMs(state.watermark) - OVERLAP_MS, nowMs - lookbackMs) : nowMs - lookbackMs;
    const newItems = { ...state.items ?? {} };
    let watermark = (/* @__PURE__ */ new Date()).toISOString();
    console.info(BUILD_MARKER);
    console.info(
      `provider=${provider} sync window starts ${new Date(fromMs).toISOString()}`
    );
    if (provider === "feishu") {
      const client = new FeishuClient(
        {
          apiHost: String(cfg.api_host ?? "open.feishu.cn"),
          userAccessToken: cfg.user_access_token,
          appId: cfg.feishu_app_id,
          appSecret: cfg.feishu_app_secret
        },
        (url, init) => fetch(url, { ...init, signal: init?.signal ?? this.signal }),
        this.signal
      );
      const refs = await client.search(
        new Date(fromMs).toISOString(),
        new Date(nowMs).toISOString()
      );
      console.info(`feishu: found ${refs.length} minute(s) in window`);
      let batch = [];
      let done = 0;
      for (const ref of refs) {
        this.signal.throwIfAborted();
        const id = `feishu:${ref.token}`;
        const prev = state.items?.[id];
        if (prev && !ref.createTimeMs) continue;
        if (prev && ref.createTimeMs && new Date(ref.createTimeMs).toISOString() <= prev) continue;
        try {
          const info = await client.info(ref.token);
          const transcript = await client.transcript(ref.token);
          const updatedAt = minuteUpdatedAt(info, (/* @__PURE__ */ new Date()).toISOString());
          newItems[id] = updatedAt;
          batch.push(
            upsert({
              id,
              title: `${info.title} ${updatedAt.slice(0, 10)}`.trim(),
              content: capText(
                buildMinuteContent(info.title, transcript),
                maxChars
              ),
              content_format: "plaintext",
              doc_type: "meeting:minutes",
              doc_updated_at: updatedAt,
              metadata: {
                ...info.url ? { url: info.url } : {},
                created_at: updatedAt,
                provider: "feishu"
              }
            })
          );
          done++;
          console.info(`feishu: ${done}/${refs.length} indexed (${id})`);
        } catch (err) {
          console.warn(
            `feishu: failed to index ${id}: ${err.message}`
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
      const seen = new Set(refs.map((r) => `feishu:${r.token}`));
      const deletes = [];
      for (const [id, updatedAt] of Object.entries(newItems)) {
        if (id.startsWith("feishu:") && !seen.has(id) && isoToMs(updatedAt) >= fromMs) {
          deletes.push(del(id));
          delete newItems[id];
        }
      }
      if (deletes.length) {
        console.info(`feishu: removing ${deletes.length} deleted minute(s)`);
        yield { updates: deletes, state: { watermark, items: newItems } };
      }
    } else {
      if (!cfg.ent_secret_id || !cfg.ent_secret_key || !cfg.ent_operator_id) {
        throw new Error(
          "\u4F01\u4E1A\u4F1A\u8BAE\uFF08\u5176\u5B83\uFF09\u6765\u6E90\u9700\u8981 SecretId\u3001SecretKey \u4E0E\u64CD\u4F5C\u8005 userid\u3002"
        );
      }
      const client = new EntClient(
        {
          apiHost: String(cfg.api_host ?? ""),
          secretId: String(cfg.ent_secret_id),
          secretKey: String(cfg.ent_secret_key),
          appId: cfg.ent_app_id,
          sdkId: cfg.ent_sdk_id,
          operatorId: String(cfg.ent_operator_id),
          stsToken: cfg.ent_sts_token
        },
        (url, init) => fetch(url, { ...init, signal: init?.signal ?? this.signal }),
        this.signal
      );
      const meetings = await client.listMeetings(Math.floor(fromMs / 1e3));
      console.info(`enterprise: found ${meetings.length} meeting(s) in window`);
      let batch = [];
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
              file.recordEndTimeSec ?? meeting.endTimeSec ?? Math.floor(nowMs / 1e3)
            );
            newItems[id] = updatedAt;
            const paragraphs = await client.transcriptDetails(
              meeting.meetingId,
              file.recordFileId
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
                    file.meetingCode
                  ),
                  maxChars
                ),
                content_format: "plaintext",
                doc_type: "meeting:minutes",
                doc_updated_at: updatedAt,
                metadata: {
                  created_at: rfc3339FromSec(
                    meeting.startTimeSec ?? file.recordEndTimeSec ?? Math.floor(nowMs / 1e3)
                  ),
                  provider: "enterprise"
                }
              })
            );
            done++;
            console.info(
              `enterprise: ${done}/${meetings.length} meetings processed (${id})`
            );
            if (batch.length >= BATCH_SIZE) {
              yield { updates: batch, state: { watermark, items: newItems } };
              batch = [];
              await abortableSleep(200, this.signal);
            }
          }
        } catch (err) {
          console.warn(
            `enterprise: failed meeting ${meeting.meetingId}: ${err.message}`
          );
        }
      }
      if (batch.length) {
        yield { updates: batch, state: { watermark, items: newItems } };
      }
    }
    watermark = (/* @__PURE__ */ new Date()).toISOString();
    yield { updates: [], state: { watermark, items: newItems } };
  }
};
export {
  BUILD_MARKER,
  MeetingMinutesConnector as default
};
//# sourceMappingURL=main.js.map
