import express from 'express';
import cors from 'cors';
import type OpenAI from 'openai';
import { runAgentLoop } from './loop.js';
import { validateThreadId } from './store.js';
import type { UIRuntimeContext } from './protocol.js';

export interface CreateAppOptions {
  client?: OpenAI;
  model?: string;
  defaultThreadId?: string;
}

export function createApp(options: CreateAppOptions = {}): express.Express {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '256kb' }));

  const defaultThreadId = options.defaultThreadId ?? 'demo-thread-1';

  const openStream = (res: express.Response): void => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    // 反向代理（nginx 等）默认会缓冲响应，必须显式关闭，否则 SSE 会被攒成一次性输出
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
  };

  const abortOnDisconnect = (res: express.Response): AbortController => {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    return controller;
  };

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  app.post('/api/chat', async (req, res) => {
    const body = (req.body ?? {}) as { threadId?: unknown; message?: unknown; uiContext?: unknown };
    const threadId = typeof body.threadId === 'string' && body.threadId !== '' ? body.threadId : defaultThreadId;

    try {
      validateThreadId(threadId);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }
    if (typeof body.message !== 'string' || body.message.trim() === '') {
      res.status(400).json({ error: 'message 必须是非空字符串。' });
      return;
    }

    openStream(res);
    const controller = abortOnDisconnect(res);
    await runAgentLoop(res, threadId, {
      userMessage: body.message,
      uiContext: (body.uiContext as UIRuntimeContext | undefined) ?? undefined,
      signal: controller.signal,
      client: options.client,
      model: options.model
    });
  });

  app.post('/api/resume', async (req, res) => {
    const body = (req.body ?? {}) as { threadId?: unknown; approved?: unknown; uiContext?: unknown };
    const threadId = typeof body.threadId === 'string' && body.threadId !== '' ? body.threadId : defaultThreadId;

    try {
      validateThreadId(threadId);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }
    // 必须显式传 boolean：Boolean(undefined) 会被静默当成「拒绝」，属于高危误判
    if (typeof body.approved !== 'boolean') {
      res.status(400).json({ error: 'approved 必须是布尔值：true 表示批准，false 表示拒绝。' });
      return;
    }

    openStream(res);
    const controller = abortOnDisconnect(res);
    await runAgentLoop(res, threadId, {
      resumeApproved: body.approved,
      uiContext: (body.uiContext as UIRuntimeContext | undefined) ?? undefined,
      signal: controller.signal,
      client: options.client,
      model: options.model
    });
  });

  return app;
}