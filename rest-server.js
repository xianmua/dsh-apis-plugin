// REST 开放接口服务：用原生 node:http 封装常用的「与 DSH 交互」API（默认 3088 端口）
// - OpenAI 风格：POST /v1/chat/completions（支持 stream SSE）、GET /v1/models
// - 简易风格：POST /ask（{task} → {answer}）
// - 会话查询：GET /sessions、GET /sessions/:id；健康检查：GET /health
// 每次对话请求独立 sessionId（天然并发），完成后 flush 持久化并 dispose 释放 agent；
// 传 session_id 则经 agents.resume 续接既有会话（多轮）。完全开放、无鉴权，仅建议内网使用。
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'

/** 带 HTTP 状态码的业务错误 */
class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...CORS })
  res.end(JSON.stringify(data))
}

/** 读取并解析 JSON 请求体（限 2MB） */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > 2 * 1024 * 1024) return reject(new HttpError(413, 'request body too large'))
      chunks.push(c)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new HttpError(400, 'invalid JSON body'))
      }
    })
    req.on('error', reject)
  })
}

const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

/** 解析 data URL（或下载 http 图片），返回 { mediaType, data } */
async function resolveBytes(url, what) {
  const m = /^data:([^;,]+);base64,([\s\S]*)$/.exec(url)
  if (m) return { mediaType: m[1], data: Buffer.from(m[2], 'base64') }
  const r = await fetch(url)
  if (!r.ok) throw new HttpError(400, `${what} download failed: HTTP ${r.status} (${url.slice(0, 120)})`)
  return {
    mediaType: (r.headers.get('content-type') || '').split(';')[0].trim(),
    data: Buffer.from(await r.arrayBuffer()),
  }
}

/** OpenAI image_url / input_image part → DSH ImageBlock（经 attachments 服务持久化） */
async function imageBlock(ctx, part) {
  const url = part.image_url?.url ?? part.url
  if (typeof url !== 'string' || !url) throw new HttpError(400, 'image_url.url is required')
  const { mediaType, data } = await resolveBytes(url, 'image')
  if (!IMAGE_MEDIA_TYPES.includes(mediaType)) throw new HttpError(400, `unsupported image type "${mediaType}"（支持 ${IMAGE_MEDIA_TYPES.join(' / ')}）`)
  const ref = await ctx.get('attachments').saveImage({ data: new Uint8Array(data), mediaType })
  return { type: 'image', attachment: ref }
}

/** OpenAI file / input_file part（file_data 为 base64 data URL）→ DSH FileBlock */
async function fileBlock(ctx, part) {
  const file = part.file ?? part
  const fd = file.file_data ?? file.fileData
  if (typeof fd !== 'string' || !fd) throw new HttpError(400, 'file.file_data（base64 data URL）is required')
  const m = /^data:[^;,]*;base64,([\s\S]*)$/.exec(fd)
  if (!m) throw new HttpError(400, 'file.file_data 必须是 base64 data URL（如 data:application/pdf;base64,...）')
  const ref = await ctx.get('attachments').saveFile({ data: new Uint8Array(Buffer.from(m[1], 'base64')), ...(file.filename ? { name: file.filename } : {}) })
  return { type: 'file', attachment: ref }
}

/**
 * OpenAI messages → 一条 DSH user 消息的内容块：system 作指令文本、历史作带角色标注的文本，
 * 用户消息里的 image_url / file 部件经 attachments 服务转成图片/文件块。
 */
async function buildMessageContent(ctx, messages) {
  const textOf = (m) =>
    typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content)
        ? m.content.map((b) => (typeof b === 'string' ? b : b?.type === 'text' ? b.text : '')).join('')
        : ''
  const blocks = []
  for (const m of messages) {
    const role = m?.role
    if (!Array.isArray(m.content)) {
      const text = textOf(m).trim()
      if (!text) continue
      blocks.push({ type: 'text', text: role === 'system' || role === 'developer' ? '[指令]\n' + text : role === 'assistant' ? '[上一轮助手回复]\n' + text : text })
      continue
    }
    for (const part of m.content) {
      if (typeof part === 'string') {
        if (part.trim()) blocks.push({ type: 'text', text: part })
        continue
      }
      const t = part?.type
      if (t === 'text') { if (part.text?.trim()) blocks.push({ type: 'text', text: part.text }) }
      else if (t === 'image_url' || t === 'input_image') blocks.push(await imageBlock(ctx, part))
      else if (t === 'file' || t === 'input_file') blocks.push(await fileBlock(ctx, part))
      else if (typeof part?.text === 'string' && part.text.trim()) blocks.push({ type: 'text', text: part.text })
    }
  }
  if (!blocks.length) throw new HttpError(400, 'messages produced no usable content')
  return blocks
}

/**
 * 解析请求的 model 字段为 { provider, model } 路由。不做网关目录校验，自由填写：
 * "provider/model" 精确路由；纯模型名跟随默认 provider；缺省用 DSH 当前默认模型。
 */
function resolveRoute(ctx, model) {
  const parse = (s) => {
    if (!s) return undefined
    const i = s.indexOf('/')
    return i > 0 ? { provider: s.slice(0, i), model: s.slice(i + 1) } : { provider: undefined, model: s }
  }
  return parse(model) ?? (() => {
    const sel = ctx.get('agentDefaultModel')?.currentSelection() ?? {}
    return { provider: sel.provider, model: sel.model }
  })()
}

/** 沿用 dsh-headless 的权威提取逻辑：从 durable 事件流聚合最后一段 assistant 文本与结束原因 */
function summarize(session, firstSeq) {
  let started = false
  let text = ''
  let reason
  for (let seq = firstSeq; seq < session.seq; seq++) {
    const event = session.eventAt(seq)
    if (event === undefined) break
    if (event.type === 'turn/start') {
      started = true
      continue
    }
    if (!started) continue
    if (event.type === 'assistant/message') {
      const joined = event.data.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('')
      if (joined !== '') text = joined
    }
    if (event.type === 'turn/end') reason = event.data.reason
  }
  return { text, reason }
}

/**
 * 驱动一次 agent 任务到结束。content 为 user 消息内容块（文本/图片/文件）；
 * route 为解析后的 { provider, model }；handlers 各回调可选：
 * - onText(text)：正文增量（流式 chunk text-delta）
 * - onReasoning(text)：思考增量（流式 chunk reasoning-delta）
 * - onProcess(event)：工具过程事件（轮询 durable 事件流增量：tool_call / tool_result）
 * @returns {Promise<{ text: string, reason: any, sessionId: string }>}
 */
async function driveTask(ctx, { content, sessionId, route, onText, onReasoning, onProcess }) {
  const agents = ctx.get('agents')
  const sessionsStore = ctx.get('sessions')
  if (!agents || !sessionsStore) throw new HttpError(503, 'DSH agent services are not ready')
  const agentOptions = route.provider ? route : undefined
  const fs = ctx.get('fs')
  const cwd = fs ? fs.processPath(await fs.resolve('.')) : process.cwd()

  let handle = null
  let sid
  if (sessionId) {
    const live = agents.get(sessionId)
    if (live) {
      if (live.status !== 'idle') throw new HttpError(409, `session "${sessionId}" is busy`)
      sid = sessionId // 复用调用方仍在使用的活跃 agent（handle 不归本请求所有，不 dispose）
    } else {
      handle = await agents.resume({ resumeSessionId: sessionId, agentOptions })
      sid = sessionId
    }
  } else {
    sid = 'session-' + randomUUID()
    handle = await agents.create({ sessionId: sid, meta: { cwd }, agentOptions })
  }
  const agent = handle ? handle.agent : agents.get(sid)

  const firstSeq = agent.session.seq
  const streaming = onText || onReasoning || onProcess
  const disposeStream = streaming
    ? ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
        if (subject !== agent) return
        if (frame.type === 'start' || frame.type === 'end') return
        const chunk = frame.chunk
        if (chunk?.type === 'text-delta' && chunk.text) onText?.(chunk.text)
        else if (chunk?.type === 'reasoning-delta' && chunk.text) onReasoning?.(chunk.text)
      })
    : undefined

  // 工具过程事件：轮询会话事件流增量（事件流无公开订阅 API，200ms 轮询开销可忽略）
  let cursor = firstSeq
  const poller = onProcess
    ? setInterval(() => {
        try {
          while (cursor < agent.session.seq) {
            const event = agent.session.eventAt(cursor)
            if (!event) break
            cursor++
            if (event.type === 'tool/call') {
              onProcess({ type: 'tool_call', callId: event.data.callId, name: event.data.name, arguments: event.data.arguments })
            } else if (event.type === 'tool/result') {
              const m = event.data.message
              const content = Array.isArray(m?.content)
                ? m.content.filter((b) => b?.type === 'text').map((b) => b.text).join('')
                : ''
              onProcess({ type: 'tool_result', callId: event.data.callId, content: content.slice(0, 800), ...(event.data.error ? { error: event.data.error } : {}) })
            }
          }
        } catch { /* 事件流读取异常时下一轮重试 */ }
      }, 200)
    : undefined

  try {
    agent.followup({
      id: randomUUID(),
      role: 'user',
      content,
      source: { kind: 'user' },
    })
    await agent.whenIdle()
  } finally {
    disposeStream?.()
    if (poller) clearInterval(poller)
  }
  const outcome = summarize(agent.session, firstSeq)
  try {
    await sessionsStore.flush(agent.session)
  } catch { /* 无持久化后端时忽略 */ }
  if (handle) await handle.dispose()
  return { ...outcome, sessionId: sid }
}

export { buildMessageContent, resolveRoute }

/** REST 服务构造：返回未 listen 的 http.Server，由调用方在 effect 中起停 */
export function createRestServer({ ctx, log = () => {} }) {
  const modelOf = () => {
    const sel = ctx.get('agentDefaultModel')?.currentSelection()
    return sel ? `${sel.provider}/${sel.model}` : ''
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname.replace(/\/+$/, '') || '/'
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS)
      return res.end()
    }
    try {
      // 接口文档落地页：浏览器直接访问 http://host:3088/ 展示
      if (req.method === 'GET' && path === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...CORS })
        return res.end(renderDocsHtml())
      }

      // 健康检查
      if (req.method === 'GET' && path === '/health') return json(res, 200, { ok: true, model: modelOf() })

      // OpenAI 兼容：模型列表（枚举全部已注册 provider 的模型目录，id 形如 provider/model）
      if (req.method === 'GET' && path === '/v1/models') {
        const llm = ctx.get('llm')
        const data = []
        if (llm?.listProviders) {
          for (const p of llm.listProviders()) {
            try {
              for (const mi of (await llm.listModels(p.id)) ?? []) {
                data.push({ id: `${p.id}/${mi.id}`, object: 'model', owned_by: p.id })
              }
            } catch { /* 单个 provider 目录失败不阻塞列表 */ }
          }
        }
        if (!data.length) {
          const id = modelOf()
          if (id) data.push({ id, object: 'model', owned_by: 'dsh' })
        }
        return json(res, 200, { object: 'list', data })
      }

      // OpenAI 兼容：对话补全（stream=true 走 SSE；支持图片/文件部件与 model 切换）
      if (req.method === 'POST' && path === '/v1/chat/completions') {
        const body = await readBody(req)
        const messages = Array.isArray(body.messages) ? body.messages : []
        if (!messages.length) throw new HttpError(400, 'messages is required')
        const content = await buildMessageContent(ctx, messages)
        const route = resolveRoute(ctx, body.model)
        const created = Math.floor(Date.now() / 1000)
        const model = body.model || modelOf()
        const id = 'chatcmpl-' + randomUUID()

        if (body.stream === true) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            ...CORS,
          })
          const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`)
          const chunkOf = (delta, finish) => ({
            id, object: 'chat.completion.chunk', created, model,
            choices: [{ index: 0, delta, finish_reason: finish ?? null }],
          })
          send(chunkOf({ role: 'assistant' }))
          let toolIndex = 0
          try {
            await driveTask(ctx, {
              content,
              sessionId: body.session_id,
              route,
              onText: (text) => send(chunkOf({ content: text })),
              onReasoning: (text) => send(chunkOf({ reasoning_content: text })),
              onProcess: (event) => {
                if (event.type === 'tool_call') {
                  send(chunkOf({ tool_calls: [{ index: toolIndex++, id: event.callId, type: 'function', function: { name: event.name, arguments: event.arguments || '{}' } }] }))
                } else {
                  // 工具结果放顶层 dsh 字段（正文增量之外的旁路信息，OpenAI 客户端会忽略未知字段）
                  send({ ...chunkOf({}), dsh: event })
                }
              },
            })
            send(chunkOf({}, 'stop'))
          } catch (err) {
            send({ error: { message: err instanceof Error ? err.message : String(err), type: 'dsh_agent_error' } })
          }
          res.write('data: [DONE]\n\n')
          return res.end()
        }

        const { text, reason } = await driveTask(ctx, { content, sessionId: body.session_id, route })
        if (reason?.kind === 'error') {
          return json(res, 502, { error: { message: `${reason.error?.code}: ${reason.error?.message}`, type: 'dsh_agent_error' } })
        }
        return json(res, 200, {
          id, object: 'chat.completion', created, model,
          choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          dsh_session_id: body.session_id,
        })
      }

      // 简易风格：一次任务
      if (req.method === 'POST' && path === '/ask') {
        const body = await readBody(req)
        const task = typeof body.task === 'string' ? body.task.trim() : ''
        if (!task) throw new HttpError(400, 'task is required')
        const route = resolveRoute(ctx, body.model)
        const { text, reason, sessionId } = await driveTask(ctx, { content: [{ type: 'text', text: task }], sessionId: body.session_id, route })
        return json(res, 200, {
          answer: text,
          sessionId,
          status: reason?.kind === 'error' ? 'error' : 'completed',
          ...(reason?.kind === 'error' ? { error: reason.error } : {}),
        })
      }

      // 会话列表（持久化后端 + 活跃会话）
      if (req.method === 'GET' && path === '/sessions') {
        const query = ctx.get('sessionQuery')
        if (!query) throw new HttpError(503, 'sessionQuery service is not available')
        const records = await query.listSessions()
        return json(res, 200, {
          object: 'list',
          data: records.map((r) => ({
            id: r.header?.id,
            cwd: r.header?.cwd,
            createdAt: r.header?.createdAt,
            live: r.live,
            persisted: r.persisted,
          })),
        })
      }

      // 会话详情：当前模型可见面的事件流
      if (req.method === 'GET' && /^\/sessions\/[^/]+$/.test(path)) {
        const query = ctx.get('sessionQuery')
        if (!query) throw new HttpError(503, 'sessionQuery service is not available')
        const sid = decodeURIComponent(path.split('/')[2])
        const observation = await query.observeSession(sid)
        return json(res, 200, {
          id: sid,
          header: observation.header,
          events: observation.events,
        })
      }

      json(res, 404, { error: { message: `no route: ${req.method} ${path}` } })
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500
      if (status >= 500) log(`request error: ${err instanceof Error ? err.stack : err}`)
      if (!res.headersSent) json(res, status, { error: { message: err instanceof Error ? err.message : String(err) } })
      else res.end()
    }
  })
  server.on('error', (err) => log(`server error: ${err.message}`))
  return server
}

/** 接口文档条目：与 client.js「开放接口」页保持同一份内容口径 */
const DOCS = [
  {
    method: 'POST', path: '/v1/chat/completions',
    desc: 'OpenAI 兼容对话补全。请求完成后返回完整的 chat.completion 对象；错误时返回 502 与 error 对象。支持图片、文件与切换模型。',
    params: [
      ['messages', '必填。消息数组 [{role, content}]；content 为字符串或内容块数组，用户消息可含 image_url / file 部件'],
      ['model', '可选。模型自由填写："provider/model" 精确路由（如 id456/glm-5.3-flash），纯模型名跟随默认 provider；缺省用 DSH 当前默认模型。不做网关目录校验'],
      ['stream', '可选。true 时以 SSE 流式返回过程与结果：正文增量 delta.content、思考增量 delta.reasoning_content、工具调用 delta.tool_calls、工具结果顶层 dsh 字段（{type:"tool_result", callId, content}），以 data: [DONE] 结束'],
      ['session_id', '可选。传入此前返回的 dsh_session_id 可续接同一会话进行多轮对话'],
    ],
    extra: '图片部件（data URL 或 http(s) 地址，支持 png/jpeg/webp/gif）：{"type":"image_url","image_url":{"url":"data:image/png;base64,..."}}；文件部件（base64 data URL，任意类型）：{"type":"file","file":{"filename":"报告.pdf","file_data":"data:application/pdf;base64,..."}}',
    curl: `curl -X POST __BASE__/v1/chat/completions \\\n  -H "Content-Type: application/json" \\\n  -d '{"messages":[{"role":"user","content":[{"type":"text","text":"这张图里是什么？"},{"type":"image_url","image_url":{"url":"data:image/png;base64,iVBOR…"}}]}]}'`,
  },
  {
    method: 'POST', path: '/ask',
    desc: '简易任务接口：提交一段任务文本，等待 agent 执行完成后一次性返回结果。',
    params: [
      ['task', '必填。任务文本'],
      ['model', '可选。模型路由，规则同 /v1/chat/completions（自由填写，缺省用 DSH 当前默认模型）'],
      ['session_id', '可选。续接既有会话'],
    ],
    resp: `{ "answer": "...", "sessionId": "session-…", "status": "completed" }`,
    curl: `curl -X POST __BASE__/ask \\\n  -H "Content-Type: application/json" \\\n  -d '{"task":"运行一下测试并总结结果"}'`,
  },
  {
    method: 'GET', path: '/v1/models',
    desc: 'OpenAI 兼容模型列表：枚举全部已注册 provider 的模型目录（仅供参考，model 参数可直接自由填写任意 provider/model，不限于列表）。',
    curl: `curl __BASE__/v1/models`,
  },
  {
    method: 'GET', path: '/sessions',
    desc: '会话列表（含活跃与已持久化），返回 id、cwd、createdAt、live、persisted。',
    curl: `curl __BASE__/sessions`,
  },
  {
    method: 'GET', path: '/sessions/:id',
    desc: '会话详情：header 与当前模型可见面的事件流。',
    curl: `curl __BASE__/sessions/<sessionId>`,
  },
  {
    method: 'GET', path: '/health',
    desc: '健康检查，返回 { ok, model }。',
    curl: `curl __BASE__/health`,
  },
]

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** 渲染文档落地页（静态 HTML + 内联样式；__BASE__ 占位由页面脚本按实际 origin 替换） */
function renderDocsHtml() {
  const cards = DOCS.map((d) => `
  <section class="card">
    <div class="head"><span class="method ${d.method}">${d.method}</span><code class="path">${d.path}</code></div>
    <p class="desc">${d.desc}</p>
    ${d.params ? `<table><tr><th>参数</th><th>说明</th></tr>${d.params.map(([n, t]) => `<tr><td><code>${n}</code></td><td>${t}</td></tr>`).join('')}</table>` : ''}
    ${d.extra ? `<p class="desc">${esc(d.extra)}</p>` : ''}
    ${d.resp ? `<div class="label">响应示例</div><pre class="code">${esc(d.resp)}</pre>` : ''}
    <div class="label">调用示例</div><pre class="code">${esc(d.curl)}</pre>
  </section>`).join('')

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DSH 开放接口文档</title>
<style>
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.7 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
:root{--bg:#f6f7f9;--card:#fff;--fg:#1f2328;--muted:#6a737d;--border:#e1e4e8;--code-bg:#f0f2f4;--get-bg:#e6f4ea;--get-fg:#1a7f37;--post-bg:#fff1e0;--post-fg:#b25e00}
@media(prefers-color-scheme:dark){:root{--bg:#14171a;--card:#1d2126;--fg:#e6e8ea;--muted:#9aa4ad;--border:#2d333a;--code-bg:#262b31;--get-bg:#12261a;--get-fg:#4ec46a;--post-bg:#2b2118;--post-fg:#f0964b}}
.wrap{max-width:820px;margin:0 auto;padding:32px 20px 64px}
h1{font-size:22px;margin:0 0 4px}
.sub{color:var(--muted);margin:0 0 16px}
.meta{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 16px}
.chip{font:12px/1 ui-monospace,Consolas,monospace;background:var(--code-bg);border:1px solid var(--border);border-radius:999px;padding:6px 12px;color:var(--muted)}
.chip b{color:var(--fg);font-weight:600}
.warn{background:var(--post-bg);color:var(--post-fg);border-radius:10px;padding:10px 14px;font-size:13px;margin:0 0 20px}
.card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:16px 18px;margin:0 0 14px}
.head{display:flex;align-items:center;gap:10px;margin-bottom:6px}
.method{font:600 11px/1 ui-monospace,Consolas,monospace;padding:4px 8px;border-radius:5px}
.method.GET{background:var(--get-bg);color:var(--get-fg)}
.method.POST{background:var(--post-bg);color:var(--post-fg)}
.path{font:600 14px ui-monospace,Consolas,monospace}
.desc{color:var(--muted);margin:4px 0 10px}
table{border-collapse:collapse;width:100%;margin:0 0 10px;font-size:13px}
th,td{text-align:left;border-bottom:1px solid var(--border);padding:5px 8px;vertical-align:top}
th{color:var(--muted);font-weight:500;width:120px}
td code{font:12px ui-monospace,Consolas,monospace;background:var(--code-bg);border-radius:4px;padding:1px 6px}
.label{font-size:12px;color:var(--muted);margin:8px 0 4px}
.code{font:12px/1.7 ui-monospace,Consolas,monospace;background:var(--code-bg);border-radius:8px;padding:10px 12px;margin:0;white-space:pre-wrap;word-break:break-all;user-select:all}
.foot{color:var(--muted);font-size:12px;margin-top:24px}
</style>
</head>
<body>
<div class="wrap">
  <h1>DSH 开放接口</h1>
  <p class="sub">封装常用的与 DSH 交互的 API，兼容 OpenAI 风格 · dsh-apis-plugin</p>
  <div class="meta">
    <span class="chip">Base URL <b class="base"></b></span>
    <span class="chip">当前模型 <b id="model">…</b></span>
  </div>
  <p class="warn">⚠️ 本服务完全开放、无鉴权，请勿暴露到公网，仅建议内网使用。</p>
  ${cards}
  <p class="foot">服务开关与端口在 DSH「设置 → 开放接口」中调整；model 参数支持自由填写任意 provider/model，不限于模型列表；每次对话创建独立会话，传 session_id 可多轮续接。</p>
</div>
<script>
  var base = location.origin;
  document.querySelectorAll('.base').forEach(function (el) { el.textContent = base });
  document.querySelectorAll('.code').forEach(function (el) { el.textContent = el.textContent.split('__BASE__').join(base) });
  fetch(base + '/health').then(function (r) { return r.json() }).then(function (d) {
    document.getElementById('model').textContent = d.model || '未知';
  }).catch(function () { document.getElementById('model').textContent = '获取失败' });
</script>
</body>
</html>`
}
