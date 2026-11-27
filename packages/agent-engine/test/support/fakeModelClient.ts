/**
 * 进程内的假模型客户端：按脚本返回回复，并像官方接口一样校验消息序列。
 * 不经过任何网络，因此在受限运行环境（例如禁止 loopback 的沙箱）也能跑。
 */
import type OpenAI from 'openai';
import { sequenceViolation } from './sequenceOracle.js';

export interface ScriptedCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export type ScriptedReply = { kind: 'tool_calls'; calls: ScriptedCall[] } | { kind: 'text'; content: string };

export interface FakeModelClientOptions {
  repeatLast?: boolean;
  /** 第 N 次推理请求（1 起）直接抛错，用于验证上游异常路径 */
  failAt?: number;
  failWith?: Error;
}

export interface FakeModelClient {
  client: OpenAI;
  requests: Array<{ messages: Array<Record<string, any>> }>;
  violations: string[];
  /** 上下文压缩调用次数（不占用脚本队列） */
  compactions: number;
}

export function createFakeModelClient(script: ScriptedReply[], options: FakeModelClientOptions = {}): FakeModelClient {
  const queue = [...script];
  const requests: Array<{ messages: Array<Record<string, any>> }> = [];
  const violations: string[] = [];
  let compactions = 0;

  const create = async (body: Record<string, any>): Promise<any> => {
    const messages = Array.isArray(body?.messages) ? body.messages : [];

    // 上下文压缩是引擎内部调用，不能消费脚本队列，否则会与业务轮次错位
    const isCompaction = messages.some(
      (message: any) => message?.role === 'system' && String(message?.content ?? '').includes('上下文压缩引擎')
    );
    if (isCompaction) {
      compactions += 1;
      return {
        id: `fake-compact-${compactions}`,
        object: 'chat.completion',
        created: 0,
        model: 'fake-model',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '【摘要】已排查 order-service 内存问题' } }]
      };
    }

    const violation = sequenceViolation(messages);
    if (violation) {
      violations.push(violation);
      const error = new Error(violation) as Error & { status: number };
      error.status = 400;
      throw error;
    }

    requests.push({ messages });

    if (typeof options.failAt === 'number' && requests.length === options.failAt) {
      throw options.failWith ?? Object.assign(new Error('模拟上游失败'), { status: 503 });
    }

    let reply: ScriptedReply | undefined;
    if (queue.length > 1) reply = queue.shift();
    else if (options.repeatLast) reply = queue[queue.length - 1];
    else reply = queue.shift();

    const resolved: ScriptedReply = reply ?? { kind: 'text', content: '默认回复' };

    const message =
      resolved.kind === 'tool_calls'
        ? {
            role: 'assistant',
            content: null,
            tool_calls: resolved.calls.map((call) => ({
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.args) }
            }))
          }
        : { role: 'assistant', content: resolved.content };

    return {
      id: `fake-${requests.length}`,
      object: 'chat.completion',
      created: 0,
      model: 'fake-model',
      choices: [
        {
          index: 0,
          finish_reason: resolved.kind === 'tool_calls' ? 'tool_calls' : 'stop',
          message
        }
      ]
    };
  };

  return {
    client: { chat: { completions: { create } } } as unknown as OpenAI,
    requests,
    violations,
    get compactions(): number {
      return compactions;
    }
  };
}