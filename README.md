# CloudFlare ImgBed - R2 Recovery

这是 **ImgBed 主程序扩展包**，不是第二个 Worker，也不是独立运行的应用。

安装到 CloudFlare-ImgBed 主程序后，直接通过主程序域名访问：

```text
https://你的 ImgBed 主程序域名/r2re/
```

不需要创建第二个 Worker，不需要单独配置 R2 / D1 / KV，不需要第二次登录。

## 安装

先下载或克隆本仓库：

```bash
git clone https://github.com/oxn/CloudFlare-ImgBed-R2-Recovery.git
```

进入扩展目录，执行安装命令，参数是 ImgBed 主程序的本地根目录：

```bash
cd CloudFlare-ImgBed-R2-Recovery
node install.mjs /path/to/CloudFlare-ImgBed
```

Windows 示例：

```powershell
node install.mjs "D:\\Projects\\CloudFlare-ImgBed"
```

安装器会将以下三个文件放进主程序对应目录：

```text
CloudFlare-ImgBed/
├── extensions/
│   └── r2-recovery/
│       └── index.js
└── functions/
    └── r2re/
        ├── index.js
        └── [[path]].js
```

默认不会覆盖已有文件。如果是更新已安装的扩展，明确确认后使用：

```bash
node install.mjs /path/to/CloudFlare-ImgBed --force
```

## 部署

### Cloudflare Pages

把安装后的主程序按原来的方式构建、部署即可。Pages 会自动识别 `functions/r2re/` 路由。

### Cloudflare Workers

在 ImgBed 主程序根目录执行原有部署命令：

```bash
npm run deploy:worker
```

主程序的 `deploy/worker/generate-routes.js` 会自动扫描 `functions/` 目录并生成 `/r2re` 路由，不需要手工修改 Worker 路由表。

**本扩展不负责创建或部署第二个 Cloudflare 服务。** 仍然由 ImgBed 主程序原来的 Pages / Workers 部署流程完成部署。

## 使用

部署完成后，打开：

```text
https://你的 ImgBed 主程序域名/r2re/
```

直接复用 ImgBed 原有管理员登录状态。没有独立登录页面、独立密码或独立 Session。

## 自动使用主程序资源

扩展运行在 ImgBed 自己的请求环境中，直接读取主程序已有绑定：

| 主程序资源 | 绑定名称 | 用途 |
| --- | --- | --- |
| R2 Bucket | `img_r2` | 扫描对象并确认对象仍存在 |
| D1 Database | `img_d1` | D1 模式下查询和恢复文件记录 |
| KV Namespace | `img_url` | KV 模式下查询和恢复文件记录 |

扩展直接调用 ImgBed 原版的 `createDatabaseAdapter()`，数据库选择规则与主程序完全一致：存在 `img_url` 时优先使用 KV；没有 KV 时才使用 `img_d1`。因此即使两个绑定都存在，也会跟随主程序实际使用的 KV，不会自行选择另一套数据库。

认证直接调用 ImgBed 的 `authenticate()`，要求原版管理员身份和 `manage` 权限。Session、数据库适配器和文件记录格式均复用主程序，不创建第二套认证系统。

## 恢复行为

- 分页扫描 R2，支持 Key 前缀过滤。
- 对比 R2 对象 Key 与数据库文件记录。
- 恢复前重新检查 R2 对象是否存在。
- 恢复前重新检查数据库，避免重复补录。
- D1 使用 `INSERT OR IGNORE`，不会覆盖已有记录。
- KV 使用 ImgBed 原版数据库适配器写入，保持原版 KV 记录格式和有效期标记处理。
- 不下载、修改或删除 R2 对象。
- 恢复记录会标记 `Recovery.MetadataIncomplete: true`。

### 元数据限制

R2 不能还原原数据库中的上传 IP、地理位置、标签、审核状态、图片尺寸、原始渠道和历史有效期。恢复记录会使用 `R2_env (recovered)` 作为明确的恢复渠道标记。

如果原站启用了文件有效期功能，恢复前请确认 R2 对象中不包含已经过期但尚未清理的文件。恢复前应先备份 D1 / KV。KV 本身不提供原子性的「仅当 Key 不存在时写入」，建议在低峰期恢复，避免同 Key 并发上传。

恢复完成后，返回 ImgBed 原版后台手动执行「重新索引」。

## 开发检查

在本仓库执行：

```bash
npm run check
```

该检查仅验证扩展核心和 Pages 路由文件的 JavaScript 语法，不会连接 Cloudflare，也不会部署。

## 设计边界

- 本仓库独立维护和发布扩展代码。
- 运行时依赖由 ImgBed 主程序提供。
- 不修改 ImgBed 原版认证、数据库适配或上传业务代码。
- 不创建独立 Worker、独立数据库、独立 R2 绑定或独立登录。
- 安装后通过主程序原有部署流程加载扩展。

上游主程序：https://github.com/oxn/CloudFlare-ImgBed
