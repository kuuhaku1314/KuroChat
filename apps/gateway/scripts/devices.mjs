import { pathToFileURL } from "node:url";
import { executeD1 } from "./d1-cli.mjs";

const usage = "用法：npm run devices:local -- list 或 npm run devices:local -- revoke <完整设备 ID>。管理生产设备时将 local 换为 production。";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function deviceCommand([environment, action, ...args], execute = executeD1) {
  if (!["production", "local"].includes(environment)) throw new Error(usage);
  const scope = environment === "production" ? "生产" : "本地";
  if (action === "list" && !args.length) {
    const devices = execute(environment, "SELECT id, label, status FROM devices ORDER BY created_at DESC, id");
    console.log(`${scope}设备，共 ${devices.length} 台。`);
    if (devices.length) console.table(devices, ["id", "label", "status"]);
    return;
  }
  if (action !== "revoke" || args.length !== 1 || !uuid.test(args[0])) throw new Error(usage);
  const id = args[0].toLowerCase();
  const rows = execute(environment, `UPDATE devices SET status = 'revoked' WHERE id = '${id}' RETURNING id`);
  if (!rows.length) throw new Error(`在${scope} D1 找不到设备 ${id}，请先运行 list 核对 ID。`);
  console.log(`${scope}设备 ${id} 已撤销。`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    if (process.argv.slice(3).join(" ") === "--help") console.log(usage);
    else deviceCommand(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
