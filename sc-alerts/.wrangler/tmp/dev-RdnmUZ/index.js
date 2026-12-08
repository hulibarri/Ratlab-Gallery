var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// schedule.json
var schedule_default = {
  timezone: "America/Los_Angeles",
  defaultLeadMinutes: [2, 0],
  events: [
    {
      id: "christmas-drop-2026",
      name: "Christmas Drop",
      at: "2026-12-15T08:30",
      note: "Holiday accessories. Past drops went live about 8:32 AM PT.",
      url: "https://www.scottycameron.com/store/accessories/"
    },
    {
      id: "gallery-drawing",
      name: "Gallery putter drawing",
      weekly: { day: "Wed", time: "08:30" },
      leadMinutes: [0],
      note: "Entry opens for one hour.",
      url: "https://www.scottycameron.com/store/gallery-putters/",
      skip: []
    },
    {
      id: "hawaii-open-2027",
      name: "Hawaii Open",
      at: "2027-01-12T08:30",
      enabled: false,
      note: "Date tentative. Turn on once confirmed."
    },
    {
      id: "club-cameron-1-2027",
      name: "Club Cameron 1",
      at: "2027-01-15T08:30",
      enabled: false,
      note: "Date tentative. Turn on once confirmed."
    }
  ]
};

// src/schedule.js
function zonedToUtc(local, tz = "America/Los_Angeles") {
  const [d, t = "00:00"] = local.split("T");
  const [Y, M, D] = d.split("-").map(Number), [h, m] = t.split(":").map(Number);
  const guess = Date.UTC(Y, M - 1, D, h, m);
  const off = /* @__PURE__ */ __name((at) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit"
    }).formatToParts(new Date(at)).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - at;
  }, "off");
  let u = guess - off(guess);
  u = guess - off(u);
  return u;
}
__name(zonedToUtc, "zonedToUtc");
var WEEKDAY = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
function ptDate(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { ymd: `${p.year}-${p.month}-${p.day}`, dow: WEEKDAY[p.weekday] };
}
__name(ptDate, "ptDate");
function eventsAround(schedule, now) {
  const tz = schedule.timezone || "America/Los_Angeles", out = [];
  for (const e of schedule.events || []) {
    if (e.enabled === false) continue;
    if (e.at) out.push({ ...e, start: zonedToUtc(e.at, tz) });
    if (e.weekly) {
      for (const dd of [-1, 0, 1]) {
        const { ymd, dow } = ptDate(now + dd * 864e5, tz);
        if (dow !== WEEKDAY[e.weekly.day]) continue;
        if ((e.skip || []).includes(ymd)) continue;
        out.push({ ...e, id: `${e.id}@${ymd}`, start: zonedToUtc(`${ymd}T${e.weekly.time}`, tz) });
      }
    }
  }
  return out;
}
__name(eventsAround, "eventsAround");
function dueAlerts(schedule, now, windowMs = 6e4) {
  const due = [];
  for (const ev of eventsAround(schedule, now)) {
    for (const lead of ev.leadMinutes ?? schedule.defaultLeadMinutes ?? [2, 0]) {
      const at = ev.start - lead * 6e4;
      if (now >= at && now < at + windowMs) {
        due.push({
          key: `${ev.id}:${lead}`,
          title: lead > 0 ? `\u23F0 ${ev.name} in ${lead} min` : `\u{1F6D2} ${ev.name}: opening now`,
          body: ev.note || (lead > 0 ? "Get to scottycameron.com/store and sign in." : "Scheduled time reached. Check the store."),
          url: ev.url || "https://www.scottycameron.com/store/",
          eventId: ev.id,
          lead
        });
      }
    }
  }
  return due;
}
__name(dueAlerts, "dueAlerts");

// src/mail.js
function decodeWords(s = "") {
  return s.replace(/=\?([^?]+)\?([QqBb])\?([^?]*)\?=/g, (_, cs, enc, txt) => {
    try {
      const bytes = enc.toUpperCase() === "B" ? Uint8Array.from(atob(txt), (c) => c.charCodeAt(0)) : Uint8Array.from(txt.replace(/_/g, " ").replace(/=([0-9A-F]{2})/gi, (_2, h) => String.fromCharCode(parseInt(h, 16))), (c) => c.charCodeAt(0));
      return new TextDecoder(cs).decode(bytes);
    } catch {
      return txt;
    }
  }).replace(/\?=\s+=\?/g, "");
}
__name(decodeWords, "decodeWords");
var DEFAULT_SENDERS = ["scottycameron.com", "acushnet.com", "titleist.com"];
var domainOf = /* @__PURE__ */ __name((addr) => (String(addr).match(/@([^>\s]+)/)?.[1] || "").toLowerCase(), "domainOf");
var endsWithAny = /* @__PURE__ */ __name((d, list) => list.some((x) => d === x || d.endsWith("." + x)), "endsWithAny");
function dkimPassFor(authResults, senders) {
  const re = /dkim=pass[^;]*?header\.(?:d|i)=@?([a-z0-9.-]+)/gi;
  for (const m of String(authResults || "").matchAll(re)) if (endsWithAny(m[1].toLowerCase(), senders)) return true;
  return false;
}
__name(dkimPassFor, "dkimPassFor");
function classify(subject) {
  const s = subject.toLowerCase();
  if (/(you('| ha)ve been selected|you were selected|congratulations|you('re| are) a winner|purchase link|link to purchase)/.test(s)) return "drawing-win";
  if (/(now available|available now|now live|is live|just released|new release|release|drop|gallery|club cameron|headcover|limited)/.test(s)) return "release";
  return "other";
}
__name(classify, "classify");
function inspect(headers, now, senders = DEFAULT_SENDERS) {
  const from = decodeWords(headers.get("from") || "");
  const subject = decodeWords(headers.get("subject") || "").trim();
  const sentAt = Date.parse(headers.get("date") || "");
  const fromOk = endsWithAny(domainOf(from), senders);
  const dkimOk = dkimPassFor([headers.get("authentication-results"), headers.get("arc-authentication-results")].join(";"), senders);
  const kind = fromOk ? classify(subject) : "not-scotty";
  return {
    from,
    subject,
    kind,
    fromOk,
    dkimOk,
    sentAt: Number.isFinite(sentAt) ? sentAt : null,
    lagSec: Number.isFinite(sentAt) ? Math.round((now - sentAt) / 1e3) : null
  };
}
__name(inspect, "inspect");

// src/core.js
var live = /* @__PURE__ */ __name((env) => env.DRY_RUN === "0" && !!env.ALERT_URL, "live");
async function send(env, alert) {
  if (!live(env)) {
    console.log(JSON.stringify({ dryRun: true, alert }));
    return { sent: false, dryRun: true };
  }
  const headers = { "Content-Type": "application/json" };
  if (env.ALERT_AUTH) headers.Authorization = `Bearer ${env.ALERT_AUTH}`;
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 8e3);
  try {
    const r = await fetch(env.ALERT_URL, {
      method: "POST",
      headers,
      signal: ctl.signal,
      body: JSON.stringify({ title: alert.title, message: alert.body, click: alert.url, priority: alert.priority || 5, tags: ["golf"] })
    });
    return { sent: r.ok, status: r.status };
  } catch (e) {
    return { sent: false, error: String(e) };
  } finally {
    clearTimeout(timer);
  }
}
__name(send, "send");
async function runSchedule(env, now, sched) {
  const results = [];
  for (const a of dueAlerts(sched, now)) {
    if (env.SEEN && await env.SEEN.get("cal:" + a.key)) continue;
    const r = await send(env, a);
    if (env.SEEN && (r.sent || r.dryRun)) await env.SEEN.put("cal:" + a.key, "1", { expirationTtl: 7 * 86400 });
    results.push({ key: a.key, ...r });
  }
  return results;
}
__name(runSchedule, "runSchedule");
async function handleEmail(message, env, now = Date.now()) {
  const senders = env.SENDERS ? env.SENDERS.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) : DEFAULT_SENDERS;
  const info = inspect(message.headers, now, senders);
  const verified = info.dkimOk || env.REQUIRE_DKIM === "0";
  let result = { sent: false, skipped: true };
  if (info.fromOk && verified && (info.kind === "drawing-win" || info.kind === "release")) {
    result = await send(env, {
      title: info.kind === "drawing-win" ? "\u{1F3C6} Scotty drawing: you were selected" : "\u{1F4EC} Scotty Cameron email",
      body: info.subject.slice(0, 180) + (info.lagSec != null && info.lagSec >= 0 ? ` (sent ${info.lagSec}s ago)` : ""),
      url: "https://www.scottycameron.com/store/",
      priority: info.kind === "drawing-win" ? 5 : 4
    });
  }
  const record = { at: now, kind: info.kind, fromOk: info.fromOk, dkimOk: info.dkimOk, lagSec: info.lagSec, pushed: !!result.sent, dryRun: !!result.dryRun };
  console.log(JSON.stringify({ email: record }));
  if (env.SEEN) {
    const log = JSON.parse(await env.SEEN.get("maillog") || "[]");
    log.unshift(record);
    await env.SEEN.put("maillog", JSON.stringify(log.slice(0, 50)));
  }
  if (env.FORWARD_TO && message.forward) await message.forward(env.FORWARD_TO);
  return { info, result };
}
__name(handleEmail, "handleEmail");

// src/index.js
var src_default = {
  async scheduled(_ev, env, ctx) {
    ctx.waitUntil(runSchedule(env, Date.now(), schedule_default));
  },
  async email(message, env, ctx) {
    await handleEmail(message, env);
  },
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === "/health") {
      const maillog = env.SEEN ? JSON.parse(await env.SEEN.get("maillog") || "[]") : [];
      return Response.json({ ok: true, dryRun: !live(env), events: schedule_default.events.length, lastEmails: maillog.slice(0, 10) });
    }
    return new Response("not found", { status: 404 });
  }
};

// ../../../../tmp/wr/node_modules/wrangler/templates/middleware/middleware-ensure-req-body-drained.ts
var drainBody = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } finally {
    try {
      if (request.body !== null && !request.bodyUsed) {
        const reader = request.body.getReader();
        while (!(await reader.read()).done) {
        }
      }
    } catch (e) {
      console.error("Failed to drain the unused request body.", e);
    }
  }
}, "drainBody");
var middleware_ensure_req_body_drained_default = drainBody;

// ../../../../tmp/wr/node_modules/wrangler/templates/middleware/middleware-scheduled.ts
var scheduled = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  const url = new URL(request.url);
  if (url.pathname === "/__scheduled") {
    const cron = url.searchParams.get("cron") ?? "";
    await middlewareCtx.dispatch("scheduled", { cron });
    return new Response("Ran scheduled event");
  }
  const resp = await middlewareCtx.next(request, env);
  if (request.headers.get("referer")?.endsWith("/__scheduled") && url.pathname === "/favicon.ico" && resp.status === 500) {
    return new Response(null, { status: 404 });
  }
  return resp;
}, "scheduled");
var middleware_scheduled_default = scheduled;

// ../../../../tmp/wr/node_modules/wrangler/templates/middleware/middleware-miniflare3-json-error.ts
function reduceError(e) {
  return {
    name: e?.name,
    message: e?.message ?? String(e),
    stack: e?.stack,
    cause: e?.cause === void 0 ? void 0 : reduceError(e.cause)
  };
}
__name(reduceError, "reduceError");
var jsonError = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } catch (e) {
    const error = reduceError(e);
    const body = JSON.stringify(error);
    const headers = {
      "Content-Type": "application/json",
      "MF-Experimental-Error-Stack": "true"
    };
    const encoded = encodeURIComponent(body);
    if (encoded.length <= 8192) {
      headers["MF-Experimental-Error-Stack-Payload"] = encoded;
    }
    return new Response(body, { status: 500, headers });
  }
}, "jsonError");
var middleware_miniflare3_json_error_default = jsonError;

// .wrangler/tmp/bundle-fRcTsS/middleware-insertion-facade.js
var __INTERNAL_WRANGLER_MIDDLEWARE__ = [
  middleware_ensure_req_body_drained_default,
  middleware_scheduled_default,
  middleware_miniflare3_json_error_default
];
var middleware_insertion_facade_default = src_default;

// ../../../../tmp/wr/node_modules/wrangler/templates/middleware/common.ts
var __facade_middleware__ = [];
function __facade_register__(...args) {
  __facade_middleware__.push(...args.flat());
}
__name(__facade_register__, "__facade_register__");
function __facade_invokeChain__(request, env, ctx, dispatch, middlewareChain) {
  const [head, ...tail] = middlewareChain;
  const middlewareCtx = {
    dispatch,
    next(newRequest, newEnv) {
      return __facade_invokeChain__(newRequest, newEnv, ctx, dispatch, tail);
    }
  };
  return head(request, env, ctx, middlewareCtx);
}
__name(__facade_invokeChain__, "__facade_invokeChain__");
function __facade_invoke__(request, env, ctx, dispatch, finalMiddleware) {
  return __facade_invokeChain__(request, env, ctx, dispatch, [
    ...__facade_middleware__,
    finalMiddleware
  ]);
}
__name(__facade_invoke__, "__facade_invoke__");

// .wrangler/tmp/bundle-fRcTsS/middleware-loader.entry.ts
var __Facade_ScheduledController__ = class ___Facade_ScheduledController__ {
  constructor(scheduledTime, cron, noRetry) {
    this.scheduledTime = scheduledTime;
    this.cron = cron;
    this.#noRetry = noRetry;
  }
  scheduledTime;
  cron;
  static {
    __name(this, "__Facade_ScheduledController__");
  }
  #noRetry;
  noRetry() {
    if (!(this instanceof ___Facade_ScheduledController__)) {
      throw new TypeError("Illegal invocation");
    }
    this.#noRetry();
  }
};
function wrapExportedHandler(worker) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return worker;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  const fetchDispatcher = /* @__PURE__ */ __name(function(request, env, ctx) {
    if (worker.fetch === void 0) {
      throw new Error("Handler does not export a fetch() function.");
    }
    return worker.fetch(request, env, ctx);
  }, "fetchDispatcher");
  return {
    ...worker,
    fetch(request, env, ctx) {
      const dispatcher = /* @__PURE__ */ __name(function(type, init) {
        if (type === "scheduled" && worker.scheduled !== void 0) {
          const controller = new __Facade_ScheduledController__(
            Date.now(),
            init.cron ?? "",
            () => {
            }
          );
          return worker.scheduled(controller, env, ctx);
        }
      }, "dispatcher");
      return __facade_invoke__(request, env, ctx, dispatcher, fetchDispatcher);
    }
  };
}
__name(wrapExportedHandler, "wrapExportedHandler");
function wrapWorkerEntrypoint(klass) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return klass;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  return class extends klass {
    #fetchDispatcher = /* @__PURE__ */ __name((request, env, ctx) => {
      this.env = env;
      this.ctx = ctx;
      if (super.fetch === void 0) {
        throw new Error("Entrypoint class does not define a fetch() function.");
      }
      return super.fetch(request);
    }, "#fetchDispatcher");
    #dispatcher = /* @__PURE__ */ __name((type, init) => {
      if (type === "scheduled" && super.scheduled !== void 0) {
        const controller = new __Facade_ScheduledController__(
          Date.now(),
          init.cron ?? "",
          () => {
          }
        );
        return super.scheduled(controller);
      }
    }, "#dispatcher");
    fetch(request) {
      return __facade_invoke__(
        request,
        this.env,
        this.ctx,
        this.#dispatcher,
        this.#fetchDispatcher
      );
    }
  };
}
__name(wrapWorkerEntrypoint, "wrapWorkerEntrypoint");
var WRAPPED_ENTRY;
if (typeof middleware_insertion_facade_default === "object") {
  WRAPPED_ENTRY = wrapExportedHandler(middleware_insertion_facade_default);
} else if (typeof middleware_insertion_facade_default === "function") {
  WRAPPED_ENTRY = wrapWorkerEntrypoint(middleware_insertion_facade_default);
}
var middleware_loader_entry_default = WRAPPED_ENTRY;
export {
  __INTERNAL_WRANGLER_MIDDLEWARE__,
  middleware_loader_entry_default as default
};
//# sourceMappingURL=index.js.map
