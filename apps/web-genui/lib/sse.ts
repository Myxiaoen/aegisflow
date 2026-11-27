/**
 * 增量 SSE 解析器（纯函数，无框架依赖）。
 *
 * 为什么不用 EventSource：引擎的对话入口是 POST，而 EventSource 只支持 GET。
 * 解析必须扛住三类现实情况：一次 read() 可能只拿到半个事件、一块里可能有多条事件、
 * 流里还会周期出现心跳注释行 `: ping`。
 */
import { isSSEPayload, type SSEPayload } from './protocol.js';

export interface SSEParser {
  /** 喂入一段文本，返回本次可完整解析出的事件 */
  push(chunk: string): SSEPayload[];
  /** 流结束时调用，处理缓冲区里最后一段 */
  flush(): SSEPayload[];
}

const BLOCK_SEPARATOR = /\r\n\r\n|\n\n|\r\r/;

function parseBlock(block: string): SSEPayload | null {
  if (block.trim() === '') return null;

  const dataLines: string[] = [];
  for (const line of block.split(/\r\n|\n|\r/)) {
    if (line === '' || line.startsWith(':')) continue;
    const separator = line.indexOf(':');
    const field = separator === -1 ? line : line.slice(0, separator);
    let value = separator === -1 ? '' : line.slice(separator + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') dataLines.push(value);
  }

  if (dataLines.length === 0) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(dataLines.join('\n'));
  } catch {
    // 半截 JSON：丢弃而不是抛错，避免一个坏帧打断整条流
    return null;
  }
  return isSSEPayload(parsed) ? parsed : null;
}

export function createSSEParser(): SSEParser {
  let buffer = '';

  const drain = (): SSEPayload[] => {
    const events: SSEPayload[] = [];
    for (;;) {
      const match = BLOCK_SEPARATOR.exec(buffer);
      if (!match) break;
      const block = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const event = parseBlock(block);
      if (event) events.push(event);
    }
    return events;
  };

  return {
    push(chunk: string): SSEPayload[] {
      buffer += chunk;
      return drain();
    },
    flush(): SSEPayload[] {
      const events = drain();
      const rest = parseBlock(buffer);
      buffer = '';
      if (rest) events.push(rest);
      return events;
    }
  };
}