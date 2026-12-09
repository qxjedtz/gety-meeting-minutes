# 会议纪要与转写连接器（Gety Custom Connector）

把会议的**纪要/摘要 + 完整逐字稿（转写）**索引成 Gety 可全文搜索的文档。

- 数据来源（`provider` 下拉）：
  - **飞书**：飞书妙记开放平台。
  - **企业会议（其它）**：通用企业会议开放平台的云录制 / 转写接口。
- 每场会议（录制）= 一个文档，逐字稿按发言人分段拼进 `content`，便于全文检索。
- 网络权限走通用 `api_host` 配置字段（`{ "config_field": "api_host" }`），默认
  `open.feishu.cn`。
- 零运行时依赖：`fetch` + Web Crypto（`crypto.subtle` 自写签名）+ 内置
  JSON。构建产物外部依赖仅 `@gety-ai/connector-sdk` 与 `node:*`。

## 安装

需 Gety 0.7.0 或更高（连接器声明了沙箱 `permissions`）。

```bash
# 本地文件夹
gety connector install /path/to/hks-meeting-minutes --dry-run   # 先看权限摘要
gety connector install /path/to/hks-meeting-minutes --yes \
  --secret user_access_token --secret ent_secret_key --secret ent_sts_token

# 已发布版本
gety connector install --npm hks-meeting-minutes --dry-run
gety connector install --github qxjedtz/gety-meeting-minutes --version v0.1.0 --yes
```

安装时 Gety 会展示权限确认页。`api_host`
填入的域名会原样出现在网络授权中——请只连接你**有合法访问权**的会议数据。

## 配置字段

| 字段                                            | 类型            | 说明                                                                                 |
| ----------------------------------------------- | --------------- | ------------------------------------------------------------------------------------ |
| `provider`                                      | dropdown        | `飞书` / `企业会议（其它）`                                                          |
| `api_host`                                      | text            | API 主机。飞书填 `open.feishu.cn`；企业其它填其开放平台主机。该主机进入 `net` 权限。 |
| `user_access_token`                             | password        | 飞书来源必填，需妙记搜索与导出权限。                                                 |
| `feishu_app_id` / `feishu_app_secret`           | text / password | 可选，换取 tenant_access_token 导出逐字稿。                                          |
| `ent_secret_id` / `ent_secret_key`              | text / password | 企业其它来源必填，用于请求签名。                                                     |
| `ent_app_id` / `ent_sdk_id` / `ent_operator_id` | text            | 企业 ID / 应用 SDK ID / 操作者 userid。                                              |
| `ent_sts_token`                                 | password        | 转写详情等敏感接口所需的临时票据。                                                   |
| `lookback_days`                                 | number          | 首次/重建索引回溯天数，默认 30。                                                     |
| `max_content_chars`                             | number          | 单文档最大字符数，默认 200000，超出截断。                                            |

### 飞书来源准备

1. 在飞书开放平台创建**企业自建应用**，开通
   `minutes:minutes.search:read`、`minutes:minutes.transcript:export`（或
   `minutes:minutes:readonly`）权限，发布版本并通过审核。
2. 搜索妙记接口要求 **user_access_token**（个人授权）。请通过 OAuth 获取后填入
   `user_access_token`。

### 企业会议（其它）来源准备

- 走企业开放平台的 REST API，需企业版/商业版的自建应用密钥（SecretId / SecretKey
  / AppID / SDKID）。
- 转写详情属"数据敏感"接口，要求 Header 携带
  **STS-Token**：平台仅在管理员触发票据接口后经 **Webhook 回调**下发，连接器无
  Webhook 入口，故需管理员取得后手动填入
  `ent_sts_token`。无有效票据时仅能索引会议元信息与录制文件。

## 文档契约

- `id`：`provider:meeting_id`（`feishu:` / `enterprise:` 前缀，provider
  为内部枚举，不影响对外文案）。
- `title`：会议标题 + 日期时间。
- `content`：纪要/摘要 +
  完整逐字稿（按发言人分段），全部拼入以便搜索（`content_format: plaintext`）。
- `doc_updated_at`：会议结束 / 纪要更新时间（RFC 3339）。
- `metadata.url`：飞书妙记网页链接（有则设；企业其它来源不设外链）。

## 增量同步与删除

- `state.watermark` 存上次同步完成时间，每次重扫 `watermark - 24h`
  到当前的窗口；`state.items` 存每会议 `id → updated_at`。
- 只索引新增 / 更新的会议；窗口内消失的已知会议发 `del(id)` 删除文档。
- Gety 仅在整轮 poll 成功后提交 `state`，每批按稳定 `id` upsert，可安全重放。

## 开发

```bash
export DENO_DIR=<workspace>/_deno
deno task verify    # generate + fmt + lint + check + test + build
deno task runner -- --reset-state
gety search "关键词" -c "会议纪要与转写"
```

## 许可

MIT © 黄克胜
