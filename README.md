# CloudFlare ImgBed - R2 Recovery

**Cloudflare Workers / Pages 独立部署的 ImgBed R2 文件记录恢复工具。**

本项目用于扫描 Cloudflare R2 Bucket，并将 R2 中仍然存在、但 ImgBed 数据库中缺失的文件记录补回数据库。

- 上游图床项目：[CloudFlare-ImgBed](https://github.com/MarSeventh/CloudFlare-ImgBed)
- 本工具公开仓库：[CloudFlare-ImgBed-R2-Recovery](https://github.com/oxn/CloudFlare-ImgBed-R2-Recovery)

## 与 ImgBed 的关系

这是一个**独立运行、独立部署**的恢复工具，不需要把代码复制进 ImgBed 主程序，也不需要修改 ImgBed 源码。

它连接到你现有的 ImgBed 资源：

- 现有 R2 Bucket：读取对象并检查文件是否仍然存在。
- 现有 D1 或 KV：检查记录并补回缺失记录。
- 不创建第二个 R2 Bucket、D1 数据库或 KV Namespace。
- 不复制或迁移原图文件。

独立部署意味着它有自己的访问地址和登录密码。登录密码通过 Cloudflare Secret 单独设置，**不复用 ImgBed 后台登录状态或管理员密码**。

## 功能

- 分页扫描现有 R2 Bucket。
- 支持按 R2 Key 前缀筛选。
- 自动识别 D1 / KV；两者都绑定时与 ImgBed 主程序保持一致，优先使用 KV。
- 对比 R2 对象与 ImgBed 数据库记录，列出缺失项。
- 恢复前重新检查 R2 对象和数据库记录。
- D1 使用 INSERT OR IGNORE，不会覆盖已有记录。
- KV 写入 ImgBed 兼容的文件元数据格式。
- 不下载、修改或删除 R2 对象。
- 独立密码登录，使用签名 Session Cookie；Cookie 为 HttpOnly、Secure、SameSite=Strict，Session 有效期 12 小时。

## 部署方式一：Cloudflare Workers

### 1. 下载项目

    git clone https://github.com/oxn/CloudFlare-ImgBed-R2-Recovery.git
    cd CloudFlare-ImgBed-R2-Recovery

### 2. 配置现有 Cloudflare 资源

编辑根目录的 wrangler.toml，把占位内容替换为 ImgBed 正在使用的资源信息：

| Worker Binding | 应绑定到 | 获取位置 |
| --- | --- | --- |
| R2_BUCKET | ImgBed 当前使用的 R2 Bucket | R2 对象存储 |
| IMG_BED_D1 | ImgBed 当前使用的 D1 数据库 | D1 数据库详情中的 Database ID |
| IMG_BED_KV | ImgBed 当前使用的 KV Namespace | KV 命名空间详情中的 ID |

**只使用哪种数据库，就配置哪一种绑定。** 如果 ImgBed 同时绑定了 D1 和 KV，可以两种都配置；程序会优先使用 KV，与 ImgBed 原版数据库适配器的选择顺序一致。

不要保留未使用的占位绑定，否则 Wrangler 会因为占位资源 ID 或名称而部署失败。也不要新建空数据库或新建 Bucket 来代替原有资源。

### 3. 设置独立登录密码和 Session 密钥

在项目根目录执行：

    npx wrangler secret put RECOVERY_PASSWORD
    npx wrangler secret put SESSION_SECRET

- RECOVERY_PASSWORD：你自己设置的独立登录密码，至少 12 个字符。
- SESSION_SECRET：至少 32 个字符的随机密钥，不要与登录密码相同。

可用 Node.js 生成随机密钥：

    node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"

把生成结果作为 SESSION_SECRET 的值。不要把真实密码或密钥提交到 GitHub。

### 4. 部署

    npm run deploy

部署完成后，使用 Wrangler 提供的 workers.dev 地址，或在 Cloudflare 为该 Worker 绑定自己的域名。

打开 Worker 地址，输入刚才设置的 RECOVERY_PASSWORD 登录。

## 部署方式二：Cloudflare Pages

本项目也包含 Pages Functions 入口，Pages 与 Workers 使用同一份 src/index.js 核心代码。

1. 将本仓库连接到 Cloudflare Pages。
2. 构建设置：
   - Root directory：.
   - Build command：npm run verify
   - Build output directory：public
   - Functions directory：functions
3. 在 Pages 项目的 Settings → Bindings 中添加与上表相同的 R2、D1 或 KV 绑定，绑定名称必须完全一致。
4. 在 Settings → Variables and Secrets 中设置：
   - RECOVERY_PASSWORD
   - SESSION_SECRET
5. 触发部署，使用 Pages 分配的域名或绑定的自定义域名访问。

Pages 环境中也不要创建新的数据库或 Bucket，应绑定 ImgBed 当前正在使用的资源。

## 本地运行与检查

安装 Node.js 22 或更高版本。复制示例变量文件：

    cp .dev.vars.example .dev.vars

编辑 .dev.vars，填入本地开发使用的独立密码和随机 Session 密钥。该文件已加入 .gitignore，不要提交真实密钥。

确认 wrangler.toml 中的资源绑定可用后运行：

    npm run dev

执行语法检查和单元测试：

    npm run verify

## 恢复前必须了解的限制

R2 对象不能完整还原原数据库中的历史信息，例如：

- 原始上传 IP、地理位置。
- 原始标签、审核状态。
- 原始图片尺寸和上传渠道。
- 原记录的文件有效期。

恢复记录会标记 Recovery.MetadataIncomplete: true，并使用 R2_env (recovered) 作为恢复渠道名称，不会伪装成原始记录。

恢复前请先备份 D1 / KV。若原站启用了文件有效期功能，请先确认 R2 中没有已经过期但尚未清理的对象。KV 不提供原子性的“仅当 Key 不存在时写入”，恢复期间请避免同时上传同一个 Key。

恢复完成后，返回 ImgBed 原版后台手动执行“重新索引”。

## 安全建议

这是能写入 ImgBed 数据库的管理工具。请：

- 使用独立且强度足够的登录密码。
- 不要公开分享密码或 Session 密钥。
- 建议在 Cloudflare 为该 Worker / Pages 域名额外启用 Cloudflare Access 或适当的访问限制。
- 不要在未备份数据库的情况下执行恢复。

## 项目检查

    npm run verify

该命令会执行 JavaScript 语法检查和本地单元测试，不会连接 Cloudflare，也不会自动部署。

## License

MIT。上游项目：[CloudFlare-ImgBed](https://github.com/MarSeventh/CloudFlare-ImgBed)。
