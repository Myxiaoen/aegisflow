'use client';

import { useEffect, useRef, useState } from 'react';
import { streamChat, streamResume } from '../lib/engineClient';
import {
  abortRequest,
  beginRequest,
  failRequest,
  initialState,
  markDecision,
  reduceEvent,
  type Phase,
  type StreamState
} from '../lib/reducer';
import { ApprovalCard } from './ApprovalCard';
import { EventCard } from './EventCard';

const ENGINE_BASE_URL = process.env.NEXT_PUBLIC_ENGINE_BASE_URL ?? 'http://localhost:3001';
const THREAD_STORAGE_KEY = 'aegisflow.threadId';
const THREAD_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function phaseLabel(phase: Phase): string {
  if (phase === 'streaming') return '推理中…';
  if (phase === 'awaiting_approval') return '等待人工确认';
  return '就绪';
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : '未知错误';
}

function isAbort(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: string }).name === 'AbortError';
}

export function ChatPanel() {
  const [threadId, setThreadId] = useState('');
  const [input, setInput] = useState('');
  const [state, setState] = useState<StreamState>(initialState);
  const abortRef = useRef<AbortController | null>(null);

  // threadId 只存在于浏览器侧，放到 effect 里初始化以避免服务端渲染与客户端不一致
  useEffect(() => {
    const stored = window.localStorage.getItem(THREAD_STORAGE_KEY);
    const next = stored && THREAD_ID_PATTERN.test(stored) ? stored : `genui-${Date.now().toString(36)}`;
    window.localStorage.setItem(THREAD_STORAGE_KEY, next);
    setThreadId(next);
  }, []);

  const busy = state.phase !== 'idle';

  const runStream = async (run: (signal: AbortSignal) => Promise<void>) => {
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      await run(controller.signal);
    } catch (error) {
      if (isAbort(error)) {
        setState((prev) => abortRequest(prev));
      } else {
        setState((prev) => failRequest(prev, describeError(error)));
      }
    } finally {
      abortRef.current = null;
    }
  };

  const send = async () => {
    const message = input.trim();
    if (message === '' || threadId === '' || busy) return;

    setInput('');
    setState((prev) => beginRequest(prev));
    await runStream((signal) =>
      streamChat(
        { baseUrl: ENGINE_BASE_URL },
        {
          threadId,
          message,
          signal,
          onEvent: (event) => setState((prev) => reduceEvent(prev, event))
        }
      )
    );
  };

  const decide = async (approvalId: string, approved: boolean) => {
    if (threadId === '' || busy) return;

    setState((prev) => beginRequest(markDecision(prev, approvalId, approved ? 'approved' : 'rejected')));
    await runStream((signal) =>
      streamResume(
        { baseUrl: ENGINE_BASE_URL },
        {
          threadId,
          approved,
          signal,
          onEvent: (event) => setState((prev) => reduceEvent(prev, event))
        }
      )
    );
  };

  const stop = () => {
    abortRef.current?.abort();
  };

  return (
    <section className="chat">
      <div className="chat__stream" aria-live="polite">
        {state.items.length === 0 ? (
          <p className="chat__empty">试试：「order-service 报错了，帮我看看最近日志」</p>
        ) : (
          state.items.map((item) =>
            item.kind === 'approval' ? (
              <ApprovalCard
                key={item.id}
                item={item}
                disabled={state.phase !== 'awaiting_approval'}
                onDecide={decide}
              />
            ) : (
              <EventCard key={item.id} item={item} />
            )
          )
        )}
      </div>

      <form
        className="chat__composer"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <textarea
          value={input}
          onChange={(event) => setInput(event.target.value)}
          placeholder="描述故障现象，或直接给出服务名…"
          rows={2}
          disabled={busy || threadId === ''}
        />
        <div className="chat__actions">
          <button type="submit" disabled={busy || input.trim() === '' || threadId === ''}>
            发送
          </button>
          {busy ? (
            <button type="button" className="ghost" onClick={stop}>
              停止
            </button>
          ) : null}
          <span className="chat__phase">{phaseLabel(state.phase)}</span>
        </div>
      </form>
    </section>
  );
}