/**
 * 最小化的 Express Response 替身：只实现 runAgentLoop 真正用到的行为，
 * 用来在进程内捕获 SSE 文本，不依赖任何网络。
 */
import { EventEmitter } from 'node:events';
import type { Response } from 'express';

export interface FakeResponse {
  res: Response;
  raw(): string;
  isEnded(): boolean;
}

export function createFakeResponse(): FakeResponse {
  const chunks: string[] = [];
  const emitter = new EventEmitter();
  let ended = false;

  const res = {
    writableEnded: false,
    destroyed: false,
    write(chunk: string): boolean {
      chunks.push(chunk);
      return true;
    },
    end(): void {
      ended = true;
      res.writableEnded = true;
      emitter.emit('finish');
    },
    on(event: string, handler: (...args: any[]) => void): unknown {
      emitter.on(event, handler);
      return res;
    },
    once(event: string, handler: (...args: any[]) => void): unknown {
      emitter.once(event, handler);
      return res;
    },
    setHeader(): unknown {
      return res;
    },
    flushHeaders(): void {
      // 进程内无需真实刷出响应头
    }
  };

  return {
    res: res as unknown as Response,
    raw: () => chunks.join(''),
    isEnded: () => ended
  };
}