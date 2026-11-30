# CloudFlare ImgBed R2 Recovery

独立运行的 Cloudflare Worker，用于扫描 ImgBed 正在使用的 R2 Bucket，并将 D1 / KV 中缺失的文件记录补录回来。

**本项目不属于 ImgBed 主程序，不需要把代码复制回 ImgBed 仓库。** 它通过 Cloudflare 资源绑定直接访问现有 R2 与现有数据库。它不会下载、修改或删除 R2 文件。

## 当前实现

- 独立 Worker 入口，不导入 ImgBed 源码。
- 自动识别 `img_d1`（D1）或 `img_url`（KV）；两者同时绑定时拒绝运行。
- R2 分页扫描，支持 Key 前缀过滤。
- 恢复前重新检查 R2 对象及数据库记录。
- D1 使用 `INSERT OR IGNORE`，避免覆盖已有记录。
- KV 写入 ImgBed 兼容的空 value + metadata 格式。
- 独立管理员密码、HMAC 签名会话 Cookie、SameSite=Strict 和 POST Origin 校验。
- 恢复记录包含 `Recovery.MetadataIncomplete: true` 标记。

## 重要：先备份

恢复前请先备份 D1 或 KV。R2 对象无法还原原数据库中的上传 IP、地理位置、标签、审核状态、图片尺寸、原始渠道和历史有效期。恢复生成的元数据不完整，并使用渠道名 `R2_env (recovered)` 标记。

如果原站曾使用文件有效期功能，R2 中可能仍有已经过期但未清理的对象。请先确认待恢复对象范围，不要把这些对象恢复为永久可用记录。

## 绑定要求

| 类型 | Worker Binding | 说明 |
| --- | --- | --- |
| R2 Bucket | `img_r2` | 绑定 ImgBed 正在使用的同一个 Bucket |
| D1 Database | `img_d1` | D1 模式使用，与 KV 二选一 |
| KV Namespace | `img_url` | KV 模式使用，与 D1 二选一 |

**不要创建空白 D1 / KV 来代替原数据库。** 必须绑定 ImgBed 当前实际使用的资源。D1 与 KV 同时绑定会被程序拒绝，避免写错数据库。

## 安装和配置

要求 Node.js 20+。

```bash
git clone https://github.com/oxn/CloudFlare-ImgBed-R2-Recovery.git
cd CloudFlare-ImgBed-R2-Recovery
npm install
```

编辑 `wrangler.toml`：

1. 填写现有 R2 Bucket 名称。
2. 选择 D1 或 KV 模式，只启用其中一种绑定。
3. 将绑定名称保持为 `img_r2`、`img_d1` 或 `img_url`。

设置独立管理员密码和会话签名密钥。不要把它们写进 `wrangler.toml`、源码或 Git：

```bash
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put SESSION_SECRET
```

- `ADMIN_PASSWORD`：至少 16 个字符的独立管理员密码。
- `SESSION_SECRET`：至少 32 个字符的随机字符串，用于签名登录会话。

不要直接复用 ImgBed 后台密码。建议将此 Worker 放在独立子域名，并额外使用 Cloudflare Access 限制访问人员。

## Cloudflare Pages 部署

仓库同时提供 Pages catch-all 适配器 `functions/[[path]].js`。Pages 与 Worker 共用同一份 `src/index.js`，不会维护两套恢复逻辑。

1. 在 Cloudflare Pages 中连接此 GitHub 仓库，Root directory 设为 `.`。
2. Build command 留空，Build output directory 填写 `public`。
3. 在 Pages 项目设置中添加与 Worker 相同的绑定：R2 `img_r2`，以及 D1 `img_d1` 或 KV `img_url`（二选一）。
4. 在 Production 和 Preview 环境分别设置 Secret：`ADMIN_PASSWORD` 和 `SESSION_SECRET`。
5. 部署完成后访问 Pages 域名根路径。

`functions/[[path]].js` 会把所有请求交给独立应用处理。若看到 `public/index.html` 的占位页面，说明 Pages Functions 没有成功部署或 catch-all 路由未生效。

## 本地检查和 Worker 部署

```bash
npm run check
npm run dev
```

本地开发时可使用 Wrangler 本地 Secret（不要提交 `.dev.vars`）：

```dotenv
ADMIN_PASSWORD=请替换为至少16位的独立密码
SESSION_SECRET=请替换为至少32位的随机密钥
```

确认绑定与登录配置正确后，再自行执行：

```bash
npm run deploy
```

本仓库不会替你创建 Cloudflare 资源，也不会自动连接或部署 Cloudflare。GitHub 提交本身不会触发部署；只有你自行配置部署集成或运行部署命令才会部署。

## 使用

部署后访问 Worker 地址，输入独立管理员密码：

1. 可选填写 Key 前缀。
2. 点击「扫描 R2」。
3. 检查扫描数量和缺失记录。
4. 确认备份和恢复范围后点击「恢复缺失记录」。
5. 回到 ImgBed 原版后台，手动执行「重新索引」。

## 数据兼容说明

### D1

程序按 ImgBed 的 `files` 表字段写入记录，使用 `INSERT OR IGNORE`。不会更新或覆盖同 ID 的已有行。D1 模式必须绑定原 ImgBed D1 数据库，并保留原版数据库结构。

### KV

程序通过 KV `getWithMetadata` 检查记录，并使用 `put(key, "", { metadata })` 写入 ImgBed 使用的 value + metadata 形式。恢复元数据不包含 `ExpiresAt`，因此不会创建 ImgBed 有效期清理所使用的 `manage@expiry@` 标记。

KV 不支持与 D1 `INSERT OR IGNORE` 等价的原子「仅当 Key 不存在时写入」。程序会先检查再写入，但并发上传同一个 Key 仍可能发生竞争。KV 模式请在低峰期恢复，并避免同时上传相同 Key。

### 元数据限制

可以从 R2 重建对象 Key、大小、上传时间和 Content-Type；文件名、目录由 Key 推断，缺失 Content-Type 时根据扩展名推断。原始 IP、地理位置、标签、审核状态、图片尺寸、渠道细节和历史有效期无法从普通 R2 对象完整还原。

## 安全说明

- 登录密码通过 Cloudflare Worker Secret 配置，不存入代码或数据库。
- 登录后使用 HMAC-SHA256 签名的 HttpOnly、SameSite=Strict Cookie；会话有效期 12 小时。
- 恢复 API 在服务端验证会话。
- POST 请求校验 Origin。
- 不开放匿名扫描或恢复接口。
- 生产环境建议再加 Cloudflare Access，并使用独立子域名。
- 不要公开分享 Worker 管理地址或 Secret。

## 项目结构

```text
src/
  index.js       # 独立 Worker、认证、R2 扫描、D1/KV 恢复和页面
wrangler.toml    # Worker 入口与现有资源绑定模板
package.json
```

## 来源与边界

本项目依据 `oxn/CloudFlare-ImgBed` 的 M 分支 `extensions/r2-recovery` 行为及 ImgBed 数据记录格式进行独立封装。新仓库不导入原仓库运行时模块，不修改原仓库文件，也不要求将本项目合并回 ImgBed。

上游项目：https://github.com/oxn/CloudFlare-ImgBed

当前以 Cloudflare Workers 为独立部署目标。尚未声明完成真实 Cloudflare 生产环境验证；部署前请在测试资源上验证 D1 / KV 绑定、数据库表结构和恢复结果。
