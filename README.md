# 宿舍电费监控（Cloudflare Workers）

每天定时查询宿舍剩余电量，低于阈值时通过 [Server 酱](https://sct.ftqq.com/) 推送到微信；同时提供一个带密钥的查询接口，可以随时查看电量。

适用于使用 synjones（新开普）一卡通 H5 平台缴纳电费的学校：登录走"虚拟键盘"混淆密码，查询请求头带 `synjones-auth`。

## 功能

- Cron 每天自动执行一次（默认北京时间 21:00）。
- 逐个查询配置的房间，单个房间失败不影响其它房间。
- Token 失效时自动获取虚拟键盘、识别数字、重新登录，新 Token 保存到 KV 复用。
- 电量低于阈值，或房间在强制通知名单中时，推送给该房间配置的所有 SendKey。
- `GET /api/balance`：带密钥查询电量，只返回房间名和度数，结果缓存 10 分钟，避免频繁请求学校接口。

## 隐私设计

源码中**不包含任何学校信息**。学校的接口地址、Basic Authorization、账号密码、虚拟键盘图片特征、房间编号、SendKey 全部存放在 Cloudflare Secrets 中：

- Secrets 加密存储，部署后连控制台也只能看到名称，看不到内容。
- 访问者只能请求你的 Worker 域名，Worker 在服务端代为请求学校接口，响应中只有整理后的 `{room, remain}`，不会出现上游地址或鉴权信息。
- 本地的 `wrangler.toml`、`secrets.json` 和密钥文件都在 `.gitignore` 中，不会被提交。

## 部署

需要 Node.js 和 [Wrangler](https://developers.cloudflare.com/workers/wrangler/)。

```bash
npx wrangler login
npx wrangler kv namespace create ELECTRICITY_KV
```

1. 复制 `wrangler.example.toml` 为 `wrangler.toml`，填入上一步输出的 KV namespace ID，按需修改 `[vars]`。
2. 复制 `secrets.example.json` 为 `secrets.json`，按下文说明填写。
3. 部署并上传 Secrets，完成后删除 `secrets.json`：

```bash
npx wrangler deploy --secrets-file secrets.json
rm secrets.json
```

查看实时日志：`npx wrangler tail`

## 配置说明

### Secrets（`secrets.json`）

| 名称 | 说明 |
|---|---|
| `KEYBOARD_URL` | 虚拟键盘接口，形如 `https://<一卡通域名>/berserker-secure/keyboard` |
| `LOGIN_URL` | 登录接口，形如 `https://<一卡通域名>/berserker-auth/oauth/token` |
| `QUERY_URL` | 电费查询接口，形如 `https://<缴费域名>/charge/feeitem/getThirdData` |
| `LOGIN_BASIC_AUTH` | 登录请求头中的 `Authorization: Basic ...` |
| `QUERY_AUTHORIZATION` | 查询请求头中的 `Authorization: Basic ...`（可能与登录的不同） |
| `CAMPUS_USERNAME` / `CAMPUS_PASSWORD` | 一卡通账号和纯数字密码 |
| `CAMPUS_LOGIN_COOKIE` | 可选，登录接口要求 Cookie 时填写 |
| `ROOMS_JSON` | 要查询的房间数组，每项是查询接口的完整表单参数 |
| `KEYBOARD_DIGIT_PREFIXES_JSON` | 数字 0-9 对应的键盘图片 Base64 前 64 个字符 |
| `SERVERCHAN_KEYS_JSON` | `[{"room":"房间名","sendkey":"SCT..."}]`，同一房间可出现多条 |
| `MANUAL_TRIGGER_TOKEN` | `/run`、`/status` 的访问密钥 |
| `API_TOKEN` | `/api/balance` 的访问密钥；不设置则不启用该接口 |

以上地址和参数可以在手机微信中打开学校缴费页面时抓包获得。密钥建议用 `openssl rand -hex 24` 生成。

### 获取房间编号

查询接口使用的是房间的内部编号，而不是房间名。用已登录的 Token 向 `QUERY_URL` 发送：

```
type=select&level=2&campus=0&building=<楼栋编号>&feeitemid=<费用项>
```

返回该楼栋所有房间的 `{"name": "房间名", "value": "内部编号"}`，把 `value` 填入 `ROOMS_JSON` 的 `room` 字段。推送和强制通知名单使用的是 `name`（房间名）。

### 获取键盘图片前缀

请求 `KEYBOARD_URL?type=Number&order=1&synAccessSource=h5`，响应中的 `numberKeyboardImage` 是 10 张数字图片的 Base64。把每张解码后看清是数字几，取其 Base64 的前 64 个字符，组成 `{"0":"...","1":"...",...,"9":"..."}`。图片内容固定，只是顺序每次随机，所以只需获取一次。

### 环境变量（`wrangler.toml` 的 `[vars]`）

| 名称 | 默认 | 说明 |
|---|---|---|
| `LOW_BALANCE_THRESHOLD` | `10` | 低电量阈值（度） |
| `ALWAYS_NOTIFY_ROOMS_JSON` | `[]` | 无论电量多少每天都推送的房间名 |
| `QUERY_DELAY_MS` | `300` | 房间之间的查询间隔 |
| `PUSH_DELAY_MS` | `1000` | 推送之间的间隔 |
| `LOG_TIME_ZONE` | `Asia/Shanghai` | 推送消息中的时间时区 |
| `API_CACHE_SECONDS` | `600` | `/api/balance` 缓存秒数 |

## 接口

| 路径 | 方法 | 鉴权 | 说明 |
|---|---|---|---|
| `/health` | GET | 无 | 健康检查 |
| `/api/balance` | GET | `API_TOKEN` | 查询全部房间；`?room=房间名` 只查一个 |
| `/status` | GET | `MANUAL_TRIGGER_TOKEN` | 最近一次定时任务的执行摘要 |
| `/run` | POST | `MANUAL_TRIGGER_TOKEN` | 立即执行一次查询**并推送** |

鉴权方式为请求头 `Authorization: Bearer <密钥>`。`/api/balance` 也接受 `?key=<密钥>`，方便在浏览器或快捷指令中使用，但链接可能留在浏览记录里，注意不要外传。

```bash
curl -H "Authorization: Bearer $API_TOKEN" "https://你的域名/api/balance?room=1A101"
```

```json
{
  "ok": true,
  "updatedAt": "2026-11-06T13:00:05.000Z",
  "cached": true,
  "data": [{ "room": "1A101", "remain": 73.05 }]
}
```

## 绑定自定义域名

域名需托管在同一个 Cloudflare 账号下。在 `wrangler.toml` 中添加：

```toml
routes = [
  { pattern = "power.example.com", custom_domain = true },
]
```

如果只想通过自己的域名访问，同时把 `workers_dev` 改为 `false`，然后重新部署。

## 修改执行时间

Cloudflare Cron 使用 UTC，北京时间减 8 小时。例如北京时间每天 07:30 对应 `30 23 * * *`。修改 `wrangler.toml` 的 `crons` 后重新部署。

## 免责声明

本项目仅供学习交流，请只使用自己的账号，遵守学校的相关规定，并控制查询频率。

## 许可证

[GPL-3.0](LICENSE)
