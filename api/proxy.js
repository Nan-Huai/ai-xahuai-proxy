// 反向代理：ai.xahuai.icu -> InstaBox 上的 Local Dream 生图服务。
//
// 为什么用函数而不是纯 rewrites：
//   纯 rewrites 没法在服务端注入密钥，token 写进 vercel.json 就会进仓库，
//   所以必须由这个函数从环境变量 INSTA_TOKEN 里取 token 再转发。
//   这样浏览器地址栏永远看不到 instabox.tech 的长地址和 token。
//
// 为什么超时不是问题：
//   生图是异步的 —— POST /generate 立刻返回 job_id（约几毫秒），
//   前端每 5 秒轮询 GET /job/<id>；100 多秒的生成跑在 InstaBox 服务器上，
//   不在 Vercel 函数里跑。所以每个被代理的请求本身都很快（毫秒级）。
//   函数 maxDuration 设 60 秒（vercel.json），只为兜底一种情况：
//   InstaBox 机器休眠后首次访问要唤醒，网关可能要等几秒到几十秒，
//   万一超过 60 秒会返回 502，刷新重试即可（那时机器已经醒了）。
//   Hobby 套餐在 Fluid Compute（新项目默认开）下上限是 300 秒，
//   旧的非 Fluid 上限是 60 秒；取 60 秒两者都兼容。

const { Readable } = require("node:stream");

// 上游地址（不带 token）。默认是 nanhuai 的 7860 端口网关，
// 也可以在 Vercel 里用环境变量 UPSTREAM_BASE_URL 覆盖。
const UPSTREAM = (process.env.UPSTREAM_BASE_URL ||
  "https://7860-agq7tpf5tpitw2i2cthhyg4asm.instabox.tech").replace(/\/$/, "");

// 不转发的请求头（逐跳头 / 会暴露源站的头）。
const DROP_REQUEST_HEADERS = new Set([
  "host", "connection", "content-length", "transfer-encoding",
  "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto",
  "x-vercel-id", "x-vercel-ip-city", "x-vercel-ip-country",
  "x-vercel-ip-country-region", "x-vercel-ip-latitude",
  "x-vercel-ip-longitude", "x-vercel-ip-timezone",
  "x-real-ip", "cf-connecting-ip", "true-client-ip",
]);

// 不转发的响应头（逐跳头 / 让 Node 自己算的头）。
const DROP_RESPONSE_HEADERS = new Set([
  "connection", "transfer-encoding", "content-encoding",
  "content-length", "keep-alive",
]);

function sanitizeSetCookie(value) {
  // InstaBox 网关可能带 Domain=.instabox.tech 的 cookie，
  // 浏览器在 ai.xahuai.icu 下会直接忽略它；去掉 Domain 避免混乱。
  // Flask 的 admin_auth cookie 本来就没有 Domain，原样保留。
  return value
    .split(/;(?=(?:[^"]|"[^"]*")*$)/)
    .filter((part) => !/^\s*domain\s*=/i.test(part))
    .join(";")
    .trim();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) {
        reject(new Error("请求体超过 4MB"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

module.exports = async (req, res) => {
  const token = process.env.INSTA_TOKEN;
  if (!token) {
    res.statusCode = 502;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end("代理未配置：Vercel 里缺少 INSTA_TOKEN 环境变量。");
    return;
  }

  // vercel.json 的 rewrite 把原始路径放在 __p 查询参数里
  // （例如 /job/abc123 -> /api/proxy?__p=/job/abc123）。
  // 这样无论函数拿到的是改写前还是改写后的 URL，都能还原出原始路径。
  let path = "/";
  let query = new URLSearchParams();
  try {
    const incoming = new URL(req.url, "http://localhost");
    path = incoming.searchParams.get("__p") || incoming.pathname || "/";
    incoming.searchParams.delete("__p");
    query = incoming.searchParams;
  } catch (e) {
    // req.url 解析失败就当访问首页
  }
  if (!path.startsWith("/")) path = "/" + path;

  // 拼上游 URL：原始查询参数原样保留；用户自己带的 _token 一律去掉。
  // token 不走 ?_token= 查询参数：网关收到带 token 的查询参数会回 303
  // 让浏览器跳到不带 token 的地址，代理每次又会重新拼上 token，
  // 于是浏览器在 303 之间无限循环。改走 Authorization: Bearer，
  // 网关收到 Bearer 直接返回 200，不会再跳转。
  const upstream = new URL(UPSTREAM + path);
  query.delete("_token");
  query.forEach((value, key) => upstream.searchParams.append(key, value));

  let body = null;
  if (req.method !== "GET" && req.method !== "HEAD") {
    try {
      body = await readBody(req);
    } catch (e) {
      res.statusCode = 413;
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.end("请求体太大或读取失败。");
      return;
    }
  }

  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (DROP_REQUEST_HEADERS.has(key.toLowerCase())) continue;
    if (value !== undefined) headers[key] = value;
  }
  headers["x-forwarded-proto"] = "https";
  headers["x-forwarded-host"] = req.headers.host || "ai.xahuai.icu";
  // token 只走 Bearer，不走查询参数（见上文 303 循环的说明）。
  headers["authorization"] = "Bearer " + token;

  let upstreamRes;
  try {
    upstreamRes = await fetch(upstream.toString(), {
      method: req.method,
      headers,
      body: body && body.length ? body : undefined,
      redirect: "manual",
      // 55 秒后主动放弃，留 5 秒给 Vercel 的 60 秒上限之前返回友好的 502。
      signal: AbortSignal.timeout(55000),
    });
  } catch (e) {
    res.statusCode = 502;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end(
      "上游服务暂时连不上，可能是 InstaBox 机器正在唤醒，稍等十几秒再刷新重试。"
    );
    return;
  }

  res.statusCode = upstreamRes.status;
  for (const [key, value] of upstreamRes.headers.entries()) {
    if (DROP_RESPONSE_HEADERS.has(key.toLowerCase())) continue;
    if (key.toLowerCase() === "set-cookie") continue; // 下面用 getSetCookie 统一处理
    res.setHeader(key, value);
  }
  if (typeof upstreamRes.headers.getSetCookie === "function") {
    const cookies = upstreamRes.headers
      .getSetCookie()
      .map(sanitizeSetCookie)
      .filter(Boolean);
    if (cookies.length) res.setHeader("set-cookie", cookies);
  }
  // 透传 Location：上游一般不跳转，万一有也只会是站内相对路径。
  if (upstreamRes.body) {
    Readable.fromWeb(upstreamRes.body).pipe(res);
  } else {
    res.end();
  }
};
