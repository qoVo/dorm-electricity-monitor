// ==============================
// 宿舍电费定时查询 + Server 酱推送（Cloudflare Workers）
//
// 学校相关的接口地址、鉴权信息、虚拟键盘图片特征、房间编号
// 全部从 Secrets / 环境变量读取，源码中不包含任何学校信息。
// ==============================

const KEYBOARD_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";

const LOGIN_USER_AGENT =
  "Mozilla/5.0 (Linux; Android 6.0; Nexus 5 Build/MRA58N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36 Edg/126.0.0.0";

const QUERY_USER_AGENT =
  "Mozilla/5.0 (Linux; Android 12; 2206122SC Build/V417IR) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/83.0.4103.120 Mobile Safari/537.36";

// KV 键名
const TOKEN_KEY = "synjones_token";
const SUMMARY_KEY = "last_run_summary";
const BALANCE_CACHE_KEY = "balances_cache";

// Token 失效异常
class TokenExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = "TokenExpiredError";
  }
}

// 日志
function log(level, message, extra = undefined) {
  const payload = {
    time: new Date().toISOString(),
    level,
    message,
    ...(extra === undefined ? {} : { extra }),
  };

  const line = JSON.stringify(payload);

  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

// 解析 JSON 环境变量
function parseJsonEnv(value, name, fallback) {
  if (value == null || value === "") return fallback;

  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`环境变量 ${name} 不是有效 JSON`);
  }
}

// 读取并校验配置（Secrets + 环境变量）
function loadConfig(env) {
  if (!env.ELECTRICITY_KV) {
    throw new Error("未绑定 KV：ELECTRICITY_KV");
  }

  for (const name of ["KEYBOARD_URL", "LOGIN_URL", "QUERY_URL"]) {
    if (!env[name]) {
      throw new Error(`缺少 ${name} 配置`);
    }
  }

  const queryAuthorization =
    env.QUERY_AUTHORIZATION || env.LOGIN_BASIC_AUTH;

  if (!queryAuthorization) {
    throw new Error("缺少 QUERY_AUTHORIZATION Secret");
  }

  const rooms = parseJsonEnv(env.ROOMS_JSON, "ROOMS_JSON", []);

  if (!Array.isArray(rooms) || rooms.length === 0) {
    throw new Error("ROOMS_JSON 必须是非空房间数组");
  }

  // {"0": "图片 Base64 前缀", ..., "9": "..."} -> Map(前缀 -> 数字)
  const prefixes = parseJsonEnv(
    env.KEYBOARD_DIGIT_PREFIXES_JSON,
    "KEYBOARD_DIGIT_PREFIXES_JSON",
    {}
  );

  const prefixToDigit = new Map(
    Object.entries(prefixes).map(([digit, prefix]) => [
      String(prefix),
      String(digit),
    ])
  );

  if (prefixToDigit.size !== 10) {
    throw new Error(
      "KEYBOARD_DIGIT_PREFIXES_JSON 必须包含 0-9 共 10 个不同的图片前缀"
    );
  }

  const threshold = Number(env.LOW_BALANCE_THRESHOLD ?? 10);

  if (!Number.isFinite(threshold)) {
    throw new Error("LOW_BALANCE_THRESHOLD 必须是数字");
  }

  const alwaysNotify = new Set(
    parseJsonEnv(
      env.ALWAYS_NOTIFY_ROOMS_JSON,
      "ALWAYS_NOTIFY_ROOMS_JSON",
      []
    ).map((room) => String(room))
  );

  return {
    keyboardUrl: env.KEYBOARD_URL,
    loginUrl: env.LOGIN_URL,
    queryUrl: env.QUERY_URL,
    queryAuthorization,
    rooms,
    prefixToDigit,
    threshold,
    alwaysNotify,
    queryDelayMs: Math.max(0, Number(env.QUERY_DELAY_MS ?? 300)),
    pushDelayMs: Math.max(0, Number(env.PUSH_DELAY_MS ?? 1000)),
    timeZone: env.LOG_TIME_ZONE || "Asia/Shanghai",
    cacheSeconds: Math.max(0, Number(env.API_CACHE_SECONDS ?? 600)),
  };
}

// 按接口地址生成 Origin / Referer
function originHeaders(url) {
  const { origin } = new URL(url);

  return {
    Origin: origin,
    Referer: `${origin}/`,
  };
}

// 表单编码
function formEncode(data) {
  const params = new URLSearchParams();

  for (const [key, value] of Object.entries(data ?? {})) {
    if (value === undefined || value === null) continue;

    if (Array.isArray(value)) {
      for (const item of value) {
        params.append(key, String(item));
      }
    } else if (typeof value === "object") {
      params.append(key, JSON.stringify(value));
    } else {
      params.append(key, String(value));
    }
  }

  return params.toString();
}

// 请求超时控制
async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort("Request timeout"),
    timeoutMs
  );

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

// JSON 响应解析
async function readJsonResponse(response, label) {
  const text = await response.text();

  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new Error(
      `${label} 返回的不是有效 JSON（HTTP ${response.status}）`
    );
  }
}

// 去除 Base64 图片前缀
function normalizeImageBase64(value) {
  let image = String(value ?? "").trim();

  const comma = image.indexOf(",");

  if (image.startsWith("data:") && comma >= 0) {
    image = image.slice(comma + 1);
  }

  return image;
}

// 根据图片 Base64 识别数字
function findDigitByImage(imageValue, prefixToDigit) {
  const image = normalizeImageBase64(imageValue);

  for (const [prefix, digit] of prefixToDigit) {
    if (image.startsWith(prefix)) return digit;
  }

  return null;
}

// 构建虚拟键盘混淆密码
function buildMappedPassword(plainPassword, keyboardData, prefixToDigit) {
  const numberKeyboard = keyboardData?.numberKeyboard;
  const images = keyboardData?.numberKeyboardImage;
  const uuid = keyboardData?.uuid;

  if (
    typeof numberKeyboard !== "string" ||
    numberKeyboard.length !== 10 ||
    !Array.isArray(images) ||
    images.length !== 10 ||
    !uuid
  ) {
    throw new Error("虚拟键盘数据不完整或格式变化");
  }

  const digitToMappedChar = Array(10).fill(null);

  for (let i = 0; i < images.length; i += 1) {
    const digit = findDigitByImage(images[i], prefixToDigit);

    if (digit === null) {
      throw new Error(
        `无法识别第 ${i} 个虚拟键盘图片，请检查 KEYBOARD_DIGIT_PREFIXES_JSON`
      );
    }

    digitToMappedChar[Number(digit)] = numberKeyboard[i];
  }

  if (
    digitToMappedChar.some(
      (char) => typeof char !== "string" || char.length === 0
    )
  ) {
    throw new Error("虚拟键盘数字映射不完整");
  }

  if (!/^\d+$/.test(String(plainPassword))) {
    throw new Error("校园密码必须是纯数字");
  }

  const mapped = [...String(plainPassword)]
    .map((digit) => digitToMappedChar[Number(digit)])
    .join("");

  return `${mapped}$1$${uuid}`;
}

// 获取校园网 Access Token
async function obtainAccessToken(env, config) {
  if (!env.CAMPUS_USERNAME || !env.CAMPUS_PASSWORD) {
    throw new Error(
      "缺少 CAMPUS_USERNAME 或 CAMPUS_PASSWORD Secret"
    );
  }

  const loginBasicAuth =
    env.LOGIN_BASIC_AUTH || env.QUERY_AUTHORIZATION;

  if (!loginBasicAuth) {
    throw new Error("缺少 LOGIN_BASIC_AUTH Secret");
  }

  // 第一步：获取虚拟键盘
  const keyboardUrl = new URL(config.keyboardUrl);

  keyboardUrl.search = new URLSearchParams({
    type: "Number",
    order: "1",
    synAccessSource: "h5",
  }).toString();

  const keyboardResponse = await fetchWithTimeout(
    keyboardUrl,
    {
      method: "GET",
      headers: {
        "User-Agent": KEYBOARD_USER_AGENT,
        Accept: "application/json, text/plain, */*",
        ...originHeaders(config.keyboardUrl),
      },
    },
    15000
  );

  if (!keyboardResponse.ok) {
    throw new Error(
      `获取虚拟键盘失败：HTTP ${keyboardResponse.status}`
    );
  }

  const keyboardBody = await readJsonResponse(
    keyboardResponse,
    "虚拟键盘接口"
  );

  if (Number(keyboardBody.code) !== 200) {
    throw new Error(
      `获取虚拟键盘失败：${JSON.stringify(keyboardBody).slice(0, 300)}`
    );
  }

  // 第二步：生成混淆密码
  const finalPassword = buildMappedPassword(
    env.CAMPUS_PASSWORD,
    keyboardBody.data,
    config.prefixToDigit
  );

  // 第三步：提交登录
  const form = {
    username: env.CAMPUS_USERNAME,
    password: finalPassword,
    grant_type: "password",
    scope: "all",
    loginFrom: "h5",
    logintype: "sno",
    device_token: "h5",
    synAccessSource: "h5",
  };

  const headers = {
    "User-Agent": LOGIN_USER_AGENT,
    Accept: "*/*",
    "Content-Type": "application/x-www-form-urlencoded",
    ...originHeaders(config.loginUrl),
    Authorization: loginBasicAuth,
  };

  // 如果学校接口需要 TGC Cookie，通过 Secret 配置
  if (env.CAMPUS_LOGIN_COOKIE) {
    headers.Cookie = env.CAMPUS_LOGIN_COOKIE;
  }

  const loginResponse = await fetchWithTimeout(
    config.loginUrl,
    {
      method: "POST",
      headers,
      body: formEncode(form),
    },
    20000
  );

  if (!loginResponse.ok) {
    const detail = (await loginResponse.text()).slice(0, 300);

    throw new Error(
      `校园登录失败：HTTP ${loginResponse.status} ${detail}`
    );
  }

  const loginBody = await readJsonResponse(
    loginResponse,
    "校园登录接口"
  );

  const accessToken = loginBody?.access_token;

  if (!accessToken) {
    throw new Error(
      `登录响应中没有 access_token：${JSON.stringify(loginBody).slice(0, 300)}`
    );
  }

  return `bearer ${accessToken}`;
}

// 从 KV 读取 Token
async function getToken(env) {
  const stored = await env.ELECTRICITY_KV.get(TOKEN_KEY);

  return stored || null;
}

// 刷新 Token 并保存到 KV
async function refreshAndStoreToken(env, config) {
  log("warn", "开始重新获取校园 Token");

  const token = await obtainAccessToken(env, config);

  await env.ELECTRICITY_KV.put(
    TOKEN_KEY,
    token,
    {
      expirationTtl: 60 * 60 * 24 * 30,
    }
  );

  log("info", "校园 Token 刷新成功并已保存到 KV");

  return token;
}

// 判断接口是否返回 Token 失效（与原 Python 一致：顶层错误码或响应中出现 token）
function isTokenErrorBody(body) {
  const code = Number(body?.code);

  if (code === 401 || code === 403) {
    return true;
  }

  return JSON.stringify(body ?? {}).toLowerCase().includes("token");
}

// 查询单个宿舍
async function fetchRoom(config, roomData, token) {
  const headers = {
    "User-Agent": QUERY_USER_AGENT,
    "Content-Type": "application/x-www-form-urlencoded",
    ...originHeaders(config.queryUrl),
    Authorization: config.queryAuthorization,
    "synjones-auth": token,
  };

  const response = await fetchWithTimeout(
    config.queryUrl,
    {
      method: "POST",
      headers,
      body: formEncode(roomData),
    },
    15000
  );

  if (
    response.status === 401 ||
    response.status === 403
  ) {
    throw new TokenExpiredError(
      `HTTP ${response.status}`
    );
  }

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const body = await readJsonResponse(
    response,
    `房间 ${roomData?.room ?? "未知"} 查询接口`
  );

  const showData = body?.map?.showData;

  if (
    !showData ||
    !Object.prototype.hasOwnProperty.call(
      showData,
      "当前剩余电量"
    )
  ) {
    if (isTokenErrorBody(body)) {
      throw new TokenExpiredError(
        JSON.stringify(body).slice(0, 200)
      );
    }

    throw new Error(
      `接口未返回“当前剩余电量”：${JSON.stringify(body).slice(0, 240)}`
    );
  }

  const remainRaw = showData["当前剩余电量"];

  const remain = Number.parseFloat(
    String(remainRaw).replace(/,/g, "")
  );

  if (!Number.isFinite(remain)) {
    throw new Error(
      `剩余电量不是有效数字：${String(remainRaw)}`
    );
  }

  return {
    room: String(
      body?.map?.data?.room ??
      roomData?.room ??
      "未知"
    ),
    remain,
  };
}

// 读取 SendKey 并按房间分组
function loadSendKeyGroups(raw) {
  const rows = parseJsonEnv(
    raw,
    "SERVERCHAN_KEYS_JSON",
    []
  );

  if (!Array.isArray(rows)) {
    throw new Error(
      "SERVERCHAN_KEYS_JSON 必须是数组"
    );
  }

  const groups = new Map();

  for (const row of rows) {
    const room = row?.room;
    const sendkey = row?.sendkey;

    if (!room || !sendkey) continue;

    const roomKey = String(room);

    if (!groups.has(roomKey)) {
      groups.set(roomKey, []);
    }

    groups.get(roomKey).push(String(sendkey));
  }

  return groups;
}

// 延时
async function sleep(ms) {
  if (ms > 0) {
    await new Promise((resolve) =>
      setTimeout(resolve, ms)
    );
  }
}

// Server 酱推送
async function sendServerChan(
  sendkey,
  title,
  desp,
  retries = 2
) {
  const url =
    `https://sctapi.ftqq.com/${encodeURIComponent(sendkey)}.send`;

  let lastError = "未知错误";

  for (
    let attempt = 0;
    attempt <= retries;
    attempt += 1
  ) {
    try {
      const response = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type":
              "application/x-www-form-urlencoded",
          },
          body: formEncode({
            title,
            desp,
          }),
        },
        15000
      );

      const body = await readJsonResponse(
        response,
        "Server 酱接口"
      );

      const apiCode = body?.code;

      const apiOk =
        apiCode === undefined ||
        Number(apiCode) === 0 ||
        Number(apiCode) === 200;

      if (response.ok && apiOk) {
        return {
          ok: true,
          status: response.status,
          response: body,
        };
      }

      lastError =
        `HTTP ${response.status}; ${JSON.stringify(body).slice(0, 240)}`;

      if (
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 429
      ) {
        break;
      }
    } catch (error) {
      lastError = error?.message || String(error);
    }

    if (attempt < retries) {
      await sleep(1000 * (attempt + 1));
    }
  }

  return {
    ok: false,
    error: lastError,
  };
}

// ==============================
// 查询全部宿舍，结果写入 KV 缓存
// ==============================
async function queryRooms(env, config) {
  // 获取 Token
  let token = await getToken(env);

  let refreshed = false;

  if (!token) {
    token = await refreshAndStoreToken(env, config);
    refreshed = true;
  }

  const results = [];
  const failures = [];

  for (
    let index = 0;
    index < config.rooms.length;
    index += 1
  ) {
    const roomData = config.rooms[index];

    try {
      let info;

      try {
        info = await fetchRoom(config, roomData, token);
      } catch (error) {
        if (!(error instanceof TokenExpiredError)) {
          throw error;
        }

        if (refreshed) {
          throw new Error(
            `Token 刷新后仍鉴权失败：${error.message}`
          );
        }

        // Token 失效，重新登录后重试当前房间
        token = await refreshAndStoreToken(env, config);

        refreshed = true;

        info = await fetchRoom(config, roomData, token);
      }

      log(
        "info",
        `寝室 ${info.room} 当前剩余电量 ${info.remain} 度`
      );

      results.push(info);
    } catch (error) {
      const room = String(
        roomData?.room ?? `index-${index}`
      );

      failures.push({
        room,
        error: error?.message || String(error),
      });

      log(
        "error",
        `房间 ${room} 查询失败`,
        error?.message || String(error)
      );
    }

    // 查询限速
    if (index < config.rooms.length - 1) {
      await sleep(config.queryDelayMs);
    }
  }

  const updatedAt = new Date().toISOString();

  if (results.length > 0) {
    await env.ELECTRICITY_KV.put(
      BALANCE_CACHE_KEY,
      JSON.stringify({
        updatedAt,
        rooms: results,
      })
    );
  }

  return {
    results,
    failures,
    updatedAt,
  };
}

// ==============================
// 核心任务：查询全部宿舍并推送
// ==============================
async function runCheck(
  env,
  scheduledTime = new Date()
) {
  const config = loadConfig(env);

  // SendKey 分组
  const groups = loadSendKeyGroups(
    env.SERVERCHAN_KEYS_JSON
  );

  const timestamp = new Date(
    scheduledTime
  ).toLocaleString("zh-CN", {
    timeZone: config.timeZone,
    hour12: false,
  });

  const {
    results,
    failures: queryFailures,
  } = await queryRooms(env, config);

  // 低于阈值或在强制通知名单中的房间
  const notifyRooms = results.filter(
    (info) =>
      info.remain < config.threshold ||
      config.alwaysNotify.has(info.room)
  );

  log(
    "info",
    "电费查询完成",
    {
      totalRooms: config.rooms.length,
      notifyRooms: notifyRooms.map((item) => ({
        room: item.room,
        remain: item.remain,
      })),
      queryFailures,
    }
  );

  // ==============================
  // 微信推送
  // ==============================
  const pushResults = [];

  for (const item of notifyRooms) {
    const room = String(item.room);

    const keys = groups.get(room) || [];

    if (keys.length === 0) {
      pushResults.push({
        room,
        ok: true,
        skipped: "该房间未配置 SendKey",
      });

      log(
        "info",
        `房间 ${room} 未配置 SendKey，跳过推送`
      );

      continue;
    }

    const title =
      `当前电费剩余 — ${item.remain} 度`;

    const desp =
      `时间: ${timestamp}\n` +
      `寝室: ${room}\n` +
      `当前剩余电量: ${item.remain} 度\n\n` +
      `（此消息由自动脚本发送）`;

    // 一个房间可以推送给多个微信用户
    for (const sendkey of keys) {
      const result = await sendServerChan(
        sendkey,
        title,
        desp,
        2
      );

      pushResults.push({
        room,
        ok: result.ok,
        ...(result.error
          ? { error: result.error }
          : {}),
      });

      if (result.ok) {
        log(
          "info",
          `房间 ${room} Server 酱推送成功`,
          { status: result.status }
        );
      } else {
        log(
          "error",
          `房间 ${room} Server 酱推送失败`,
          result.error
        );
      }

      await sleep(config.pushDelayMs);
    }
  }

  // 执行结果汇总
  const summary = {
    ok:
      queryFailures.length === 0 &&
      pushResults.every((item) => item.ok),

    scheduledTime:
      new Date(scheduledTime).toISOString(),

    totalRooms: config.rooms.length,

    queriedRooms: results.length,

    notifyRooms: notifyRooms.length,

    queryFailures,

    pushResults,
  };

  // 保存最近一次执行结果
  await env.ELECTRICITY_KV.put(
    SUMMARY_KEY,
    JSON.stringify(summary),
    {
      expirationTtl: 60 * 60 * 24 * 14,
    }
  );

  log(
    summary.ok ? "info" : "warn",
    "本次任务结束",
    summary
  );

  return summary;
}

// ==============================
// 对外查询接口：GET /api/balance[?room=房间名]
// 只返回房间名和剩余电量，不暴露任何上游信息
// ==============================
async function handleBalanceApi(url, env) {
  let config;

  try {
    config = loadConfig(env);
  } catch (error) {
    log("error", "查询接口配置错误", error?.message || String(error));

    return jsonResponse(
      { ok: false, error: "服务配置错误" },
      500
    );
  }

  let cache = await env.ELECTRICITY_KV.get(
    BALANCE_CACHE_KEY,
    "json"
  );

  let cached = true;

  const age = cache
    ? Date.now() - Date.parse(cache.updatedAt)
    : Infinity;

  // 缓存过期才实时查询，避免频繁请求学校接口
  if (!(age < config.cacheSeconds * 1000)) {
    try {
      const { results, updatedAt } = await queryRooms(env, config);

      if (results.length > 0) {
        cache = { updatedAt, rooms: results };
        cached = false;
      }
    } catch (error) {
      log("error", "查询接口实时查询失败", error?.message || String(error));
    }
  }

  // 实时查询失败时退回旧缓存
  if (!cache) {
    return jsonResponse(
      { ok: false, error: "暂时无法获取数据，请稍后再试" },
      503
    );
  }

  const wanted = url.searchParams.get("room")?.trim().toUpperCase();

  const rooms = wanted
    ? cache.rooms.filter((item) => item.room.toUpperCase() === wanted)
    : cache.rooms;

  if (wanted && rooms.length === 0) {
    return jsonResponse(
      { ok: false, error: "房间不存在或未配置" },
      404
    );
  }

  return jsonResponse({
    ok: true,
    updatedAt: cache.updatedAt,
    cached,
    data: rooms.map(({ room, remain }) => ({ room, remain })),
  });
}

// 校验访问密钥（Bearer 头，可选 ?key= 参数；常量时间比较）
function isAuthorized(request, url, expected, allowQueryKey = false) {
  if (!expected) return false;

  const header = request.headers.get("Authorization") || "";

  let provided = header.startsWith("Bearer ")
    ? header.slice(7)
    : "";

  if (!provided && allowQueryKey) {
    provided = url.searchParams.get("key") || "";
  }

  const encoder = new TextEncoder();
  const a = encoder.encode(provided);
  const b = encoder.encode(expected);

  return (
    a.byteLength === b.byteLength &&
    crypto.subtle.timingSafeEqual(a, b)
  );
}

// JSON 响应
function jsonResponse(data, status = 200) {
  return new Response(
    JSON.stringify(data, null, 2),
    {
      status,
      headers: {
        "Content-Type":
          "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    }
  );
}

const UNAUTHORIZED = () =>
  jsonResponse({ ok: false, error: "Unauthorized" }, 401);

// ==============================
// Cloudflare Worker 入口
// ==============================
export default {
  // 定时任务
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(
      runCheck(
        env,
        new Date(controller.scheduledTime)
      ).catch((error) => {
        log(
          "error",
          "定时任务执行失败",
          error?.stack ||
            error?.message ||
            String(error)
        );
      })
    );
  },

  // HTTP 接口
  async fetch(request, env) {
    const url = new URL(request.url);

    // 健康检查
    if (
      url.pathname === "/health" &&
      request.method === "GET"
    ) {
      return jsonResponse({
        ok: true,
        service: "dorm-electricity-monitor",
      });
    }

    // 对外查询接口（未配置 API_TOKEN 时不启用）
    if (
      url.pathname === "/api/balance" &&
      request.method === "GET" &&
      env.API_TOKEN
    ) {
      if (!isAuthorized(request, url, env.API_TOKEN, true)) {
        return UNAUTHORIZED();
      }

      return handleBalanceApi(url, env);
    }

    // 查询最近一次执行结果
    if (
      url.pathname === "/status" &&
      request.method === "GET"
    ) {
      if (!isAuthorized(request, url, env.MANUAL_TRIGGER_TOKEN)) {
        return UNAUTHORIZED();
      }

      const summary =
        await env.ELECTRICITY_KV.get(
          SUMMARY_KEY,
          "json"
        );

      return jsonResponse({
        ok: true,
        lastRun: summary,
      });
    }

    // 手动触发查询并推送
    if (
      url.pathname === "/run" &&
      request.method === "POST"
    ) {
      if (!isAuthorized(request, url, env.MANUAL_TRIGGER_TOKEN)) {
        return UNAUTHORIZED();
      }

      try {
        const summary = await runCheck(
          env,
          new Date()
        );

        return jsonResponse(
          summary,
          summary.ok ? 200 : 207
        );
      } catch (error) {
        log(
          "error",
          "手动任务执行失败",
          error?.stack ||
            error?.message ||
            String(error)
        );

        return jsonResponse(
          {
            ok: false,
            error:
              error?.message || String(error),
          },
          500
        );
      }
    }

    return jsonResponse(
      {
        ok: false,
        error: "Not Found",
      },
      404
    );
  },
};
