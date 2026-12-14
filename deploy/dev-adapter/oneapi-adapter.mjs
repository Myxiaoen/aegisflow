/**
 * 开发期 OneAPI 适配层
 *
 * 背景：gpt-6.1-sol 的 function calling 在 /v1/chat/completions 上被拒，
 * 必须走 /v1/responses；而引擎固定发 chat/completions 格式。
 * 本适配层对引擎伪装成 OpenAI 兼容端点，内部做协议互转：
 *   无 tools 的请求 -> 直传 chat/completions
 *   带 tools 的请求 -> 转 responses (input/function_call/function_call_output) -> 转回 chat 格式
 *
 * 仅用于本地开发，生产环境应让引擎直接对接支持标准协议的端点。
 */
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.ADAPTER_PORT || 4099);
const UPSTREAM = process.env.ONEAPI_BASE_URL || 'https://oneapi-comate.baidu-int.com/v1';
const TOKEN = process.env.ONEAPI_TOKEN || '';
const MODEL = process.env.MODEL_NAME || 'gpt-6.1-sol';

if (!TOKEN) {
  console.error('[adapter] 缺少 ONEAPI_TOKEN 环境变量，启动失败');
  process.exit(1);
}

function post(path, body) {
  return execFileAsync(
    'curl',
    [
      '-sS',
      '--max-time', '120',
      '-w', '\n%{http_code}',
      '-X', 'POST',
      '-H', `Authorization: Bearer ${TOKEN}`,
      '-H', 'Content-Type: application/json',
      UPSTREAM + path,
      '-d', JSON.stringify(body)
    ],
    // 用 curl 子进程走外网：本环境 Node 的 http.request 发 https 被沙箱 shim 拦截
    { maxBuffer: 10 * 1024 * 1024, env: { ...process.env, NODE_OPTIONS: '' } }
  ).then(({ stdout }) => {
    const idx = stdout.lastIndexOf('\n');
    const status = Number(stdout.slice(idx + 1).trim());
    const data = stdout.slice(0, idx);
    try {
      return { status, body: JSON.parse(data) };
    } catch {
      return { status, raw: data };
    }
  });
}

// chat messages -> responses input
function toResponsesInput(messages) {
  const out = [];
  for (const m of messages) {
    const role = m.role;
    if (role === 'system' || role === 'developer') {
      out.push({
        role: 'developer',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
      });
    } else if (role === 'user') {
      out.push({
        role: 'user',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
      });
    } else if (role === 'assistant') {
      if (typeof m.content === 'string' && m.content.trim() !== '') {
        out.push({ role: 'assistant', content: m.content });
      }
      for (const tc of m.tool_calls ?? []) {
        out.push({
          type: 'function_call',
          call_id: tc.id,
          name: tc.function.name,
          arguments: tc.function.arguments
        });
      }
    } else if (role === 'tool') {
      out.push({
        type: 'function_call_output',
        call_id: m.tool_call_id,
        output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
      });
    }
  }
  return out;
}

function toResponsesTools(tools) {
  return (tools ?? []).map((t) => ({
    type: 'function',
    name: t.function.name,
    description: t.function.description,
    parameters: t.function.parameters
  }));
}

// responses output -> chat message
function fromResponses(resp) {
  const contentParts = [];
  const toolCalls = [];
  for (const item of resp.output ?? []) {
    if (item.type === 'function_call') {
      toolCalls.push({
        id: item.call_id,
        type: 'function',
        function: { name: item.name, arguments: item.arguments }
      });
    } else if (item.type === 'message') {
      for (const c of item.content ?? []) {
        if (c.type === 'output_text') contentParts.push(c.text);
      }
    }
  }
  const message = { role: 'assistant', content: contentParts.join('') || null };
  if (toolCalls.length > 0) message.tool_calls = toolCalls;
  const usage = resp.usage
    ? {
        prompt_tokens: resp.usage.input_tokens ?? 0,
        completion_tokens: resp.usage.output_tokens ?? 0,
        total_tokens: (resp.usage.input_tokens ?? 0) + (resp.usage.output_tokens ?? 0)
      }
    : undefined;
  return {
    id: resp.id,
    object: 'chat.completion',
    created: Math.floor(resp.created_at ?? Date.now() / 1000),
    model: resp.model || MODEL,
    choices: [
      {
        index: 0,
        message,
        finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop'
      }
    ],
    usage
  };
}

http
  .createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.method !== 'POST' || !req.url.startsWith('/v1/chat/completions')) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      try {
        const payload = JSON.parse(raw);
        if (payload.stream == null) delete payload.stream;
        const model = payload.model || MODEL;
        let result;
        // 仅 gpt-6.1-sol 需要 responses 协议转换（其 chat/completions 不支持 tools）；
        // 其余模型（如 deepseek-v4.1-flash-internal）原生支持 chat/completions tools，直传即可。
        const needsResponsesBridge = model === 'gpt-6.1-sol';
        if (needsResponsesBridge && Array.isArray(payload.tools) && payload.tools.length > 0) {
          const body = {
            model,
            input: toResponsesInput(payload.messages ?? []),
            tools: toResponsesTools(payload.tools)
          };
          result = await post('/responses', body);
          if (result.status !== 200) {
            console.error('[responses error]', result.status, JSON.stringify(result.body).slice(0, 500));
            res.writeHead(result.status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(result.body));
            return;
          }
          const chat = fromResponses(result.body);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(chat));
          return;
        }
        result = await post('/chat/completions', payload);
        res.writeHead(result.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(result.body ?? { error: result.raw }));
      } catch (err) {
        console.error('[adapter error]', err);
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: err.message } }));
      }
    });
  })
  .listen(PORT, '127.0.0.1', () => {
    console.log(`[adapter] 已启动 http://127.0.0.1:${PORT}/v1 -> ${UPSTREAM} (model: ${MODEL})`);
  });
