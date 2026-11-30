import { cp, mkdir, access } from "node:fs/promises";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = dirname(fileURLToPath(import.meta.url));
const targetRoot = process.argv[2] ? resolve(process.argv[2]) : "";
const force = process.argv.includes("--force");

if (!targetRoot || process.argv[2] === "--force") {
  console.error("用法：node install.mjs <ImgBed 主程序目录> [--force]");
  process.exit(1);
}

for (const required of [
  "package.json",
  "functions/utils/auth/authCore.js",
  "functions/utils/databaseAdapter.js",
  "deploy/worker/generate-routes.js",
]) {
  try {
    await access(join(targetRoot, required));
  } catch {
    console.error("目标目录不是可识别的 ImgBed 主程序根目录，缺少：" + required);
    process.exit(1);
  }
}

const files = [
  ["extensions/r2-recovery/index.js", "extensions/r2-recovery/index.js"],
  ["functions/r2re/index.js", "functions/r2re/index.js"],
  ["functions/r2re/[[path]].js", "functions/r2re/[[path]].js"],
];

if (!force) {
  for (const [, relativeTarget] of files) {
    try {
      await access(join(targetRoot, relativeTarget));
      console.error("目标文件已存在，未安装或覆盖：" + relativeTarget);
      console.error("如需更新扩展，请先备份并添加 --force。");
      process.exit(1);
    } catch {
      // Destination does not exist; continue preflight.
    }
  }
}

for (const [source, relativeTarget] of files) {
  const from = join(packageRoot, source);
  const to = join(targetRoot, relativeTarget);
  await mkdir(dirname(to), { recursive: true });
  await cp(from, to, { force: true });
  console.log("已安装：" + relativeTarget);
}

console.log("");
console.log("安装完成。");
console.log("Pages：原有部署流程会自动识别 functions/r2re/ 路由。");
console.log("Workers：在主程序目录执行 npm run deploy:worker，自动生成路由表。");
console.log("无需新增数据库、R2 绑定或独立管理员账号。");
console.log("部署后访问主程序域名下的 /r2re/。");
