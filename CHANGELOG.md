# Changelog

## 0.1.0

- 首个版本：把「会议纪要 + 完整逐字稿」索引为可全文搜索的 Gety 文档。
- 取数来源（`provider`）：
  - `飞书`：飞书妙记开放平台（搜索妙记 → 妙记信息 → 导出逐字稿）。
  - `企业会议（其它）`：通用企业会议开放平台（会议列表 → 云录制文件 →
    转写详情），按 `api_host` 与密钥路由到对应实现。
- 文档映射：每场会议（录制）= 一个文档；`id` 为 `provider:meeting_id`；`title`
  为会议标题 + 日期；`content` 为纪要/摘要 +
  逐字稿（按发言人分段）；`doc_updated_at` 为会议/纪要更新时间。
- 增量同步：`state` 存更新时间水位 + 每会议
  `id → updated_at`；只拉新增/变更，会议删除时发 `del`。
- 零运行时依赖：HTTP 用 `fetch`，签名（HMAC-SHA256 → hex → Base64）用 Web Crypto
  `crypto.subtle` 自写，JSON 解析内置。构建产物仅外部依赖
  `@gety-ai/connector-sdk` 与 `node:*`。
- 网络权限走通用 `api_host` 配置字段（`{config_field: "api_host"}`），默认
  `open.feishu.cn`。凭据用 `password` 字段（secret 通道）。

### 已知限制

- `企业会议（其它）`的转写详情接口要求 STS Token（平台仅通过 Webhook
  回调下发），连接器无 Webhook 入口，故需管理员预先取得并填入
  `ent_sts_token`；无有效票据时转写详情会失败，仅能索引会议元信息。
- 飞书搜索妙记必须 `user_access_token`（应用身份 `tenant_access_token`
  不足以搜索）；逐字稿导出可用应用或个人令牌。
- 仅跟踪新增/变更，纪要内容级改动依赖 `doc_updated_at` 水位；超长逐字稿按
  `max_content_chars` 截断。

### 发布记录（0.1.0）

- npm：https://www.npmjs.com/package/hks-meeting-minutes （`latest: 0.1.0`，
  官方源与 npmmirror 同步，tarball shasum `eb20a483e8655545616aa9d51d5e3ed072f81bfb`）
- 源码仓库：https://github.com/qxjedtz/gety-meeting-minutes
- GitHub Release（`v0.1.0`，含 `hks-meeting-minutes-0.1.0.zip` + `manifest.json`）：
  https://github.com/qxjedtz/gety-meeting-minutes/releases/tag/v0.1.0
- 社区 Featured 列表 PR：https://github.com/gety-ai/gety-connectors/pull/15
