/**
 * 单元测试：消息序列不变量、压缩切割边界、断点持久化。
 * 每个用例都对应上一轮实测出的一个真实缺陷，防止回归。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  derivePendingToolCalls,
  dropTrailingUnansweredCalls,
  findSequenceProblem,
  normalizeToolSequence,
  parseToolArguments,
  type ChatMessage
} from '../src/messages.js';
import { compactHistoryIfNeeded, pickCompactionCutoff } from '../src/context.js';
import { loadCheckpoint, saveCheckpoint, validateThreadId, type ThreadState } from '../src/store.js';

process.env.AEGIS_CHECKPOINT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-unit-'));

const user = (content: string): ChatMessage => ({ role: 'user', content });
const assistantText = (content: string): ChatMessage => ({ role: 'assistant', content });

function assistantCalls(ids: string[], content: string | null = null): ChatMessage {
  return {
    role: 'assistant',
    content,
    tool_calls: ids.map((id) => ({
      id,
      type: 'function',
      function: { name: 'read_server_log', arguments: JSON.stringify({ service_name: 'order-service' }) }
    }))
  } as ChatMessage;
}

const toolReply = (id: string): ChatMessage => ({ role: 'tool', tool_call_id: id, content: `result-${id}` });

function shape(messages: ChatMessage[]): string[] {
  return messages.map((message) => {
    let label: string = message.role;
    if (message.role === 'assistant') {
      const list = (message as { tool_calls?: Array<{ id: string }> }).tool_calls ?? [];
      if (list.length > 0) label += `[${list.map((call) => call.id).join(',')}]`;
    }
    if (message.role === 'tool') label += `#${(message as { tool_call_id: string }).tool_call_id}`;
    return label;
  });
}

function stateOf(threadId: string, messages: ChatMessage[]): ThreadState {
  return { threadId, summary: '', messages, pendingToolCalls: null, updatedAt: 0 };
}

const summaryStub = {
  chat: {
    completions: {
      create: async () => ({ choices: [{ message: { content: '压缩摘要' } }] })
    }
  }
} as any;

// ---------------------------------------------------------------- 消息序列

test('无主的 tool 消息被丢弃', () => {
  const out = normalizeToolSequence([user('hi'), toolReply('ghost'), assistantText('答')]);
  assert.deepEqual(shape(out), ['user', 'assistant']);
});

test('尾部整批未回应的调用保留为合法待审批状态', () => {
  const out = normalizeToolSequence([user('hi'), assistantCalls(['a', 'b'])]);
  assert.deepEqual(shape(out), ['user', 'assistant[a,b]']);
  assert.equal(derivePendingToolCalls(out)?.length, 2);
});

test('中途被打断的批次剥掉未回应的 id，保留已回应的部分', () => {
  const out = normalizeToolSequence([user('hi'), assistantCalls(['a', 'b']), toolReply('a'), user('next')]);
  assert.deepEqual(shape(out), ['user', 'assistant[a]', 'tool#a', 'user']);
  assert.equal(findSequenceProblem(out), null);
});

test('被完全打断且没有文本的批次整体丢弃', () => {
  const out = normalizeToolSequence([user('hi'), assistantCalls(['a', 'b']), user('next')]);
  assert.deepEqual(shape(out), ['user', 'user']);
  assert.equal(findSequenceProblem(out), null);
});

test('被完全打断但有文本的批次收敛为普通 assistant 消息', () => {
  const out = normalizeToolSequence([user('hi'), assistantCalls(['a'], '先说明一下'), user('next')]);
  assert.deepEqual(shape(out), ['user', 'assistant', 'user']);
});

test('存量脏数据（部分回应）被修复为合法序列', () => {
  const out = normalizeToolSequence([user('hi'), assistantCalls(['call_A', 'call_B']), toolReply('call_A')]);
  assert.deepEqual(shape(out), ['user', 'assistant[call_A]', 'tool#call_A']);
  assert.equal(findSequenceProblem(out), null);
});

test('随机序列：归一后的结果必定合法（允许尾部待审批）', () => {
  let seed = 20261126;
  const rand = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };

  for (let round = 0; round < 800; round++) {
    const length = 1 + Math.floor(rand() * 14);
    const input: ChatMessage[] = [];
    const seen: string[] = [];
    for (let index = 0; index < length; index++) {
      const roll = rand();
      if (roll < 0.32) {
        const id = `c${round}_${index}`;
        seen.push(id);
        input.push(assistantCalls([id]));
      } else if (roll < 0.66) {
        const id = seen.length > 0 && rand() < 0.85 ? seen[Math.floor(rand() * seen.length)] : `ghost_${index}`;
        input.push(toolReply(id));
      } else {
        input.push(user(`u${index}`));
      }
    }
    const out = normalizeToolSequence(input);
    assert.equal(findSequenceProblem(dropTrailingUnansweredCalls(out)), null, `round ${round} 归一失败`);
  }
});

test('arguments 解析：非法 JSON 必须显式失败而不是当空对象', () => {
  assert.deepEqual(parseToolArguments(''), { ok: true, args: {} });
  assert.deepEqual(parseToolArguments('{"a":1}'), { ok: true, args: { a: 1 } });
  assert.equal(parseToolArguments('{oops').ok, false);
  assert.equal(parseToolArguments('[1,2]').ok, false);
});

// ---------------------------------------------------------------- 压缩边界

test('12 条消息压缩后首条不是 tool，且序列仍合法（P0-2 回归）', async () => {
  const messages: ChatMessage[] = [user('U0 排查订单服务')];
  for (let index = 1; index <= 5; index++) {
    messages.push(assistantCalls([`a${index}`]));
    messages.push(toolReply(`a${index}`));
  }
  messages.push(assistantText('本轮结论：疑似内存泄漏'));

  const state = stateOf('t-compact', messages);
  assert.equal(state.messages.length, 12);

  const compacted = await compactHistoryIfNeeded(summaryStub, 'mock-model', state);

  assert.equal(compacted, true);
  assert.notEqual(state.messages[0].role, 'tool');
  assert.equal(findSequenceProblem(state.messages), null);
  assert.equal(state.summary, '压缩摘要');
  assert.deepEqual(shape(state.messages), ['assistant[a4]', 'tool#a4', 'assistant[a5]', 'tool#a5', 'assistant']);
});

test('切割点永不落在 tool 消息上', () => {
  for (let retain = 1; retain <= 6; retain++) {
    const messages: ChatMessage[] = [user('u')];
    for (let index = 1; index <= 6; index++) {
      messages.push(assistantCalls([`x${index}`]));
      messages.push(toolReply(`x${index}`));
    }
    for (let length = 2; length <= messages.length; length++) {
      const prefix = messages.slice(0, length);
      const cutoff = pickCompactionCutoff(prefix, retain);
      if (cutoff > 0 && cutoff < prefix.length) {
        assert.notEqual(prefix[cutoff].role, 'tool', `retain=${retain} length=${length} 切断了配对`);
      }
    }
  }
});

// ---------------------------------------------------------------- 断点持久化

test('threadId 白名单拒绝路径穿越等非法输入', () => {
  for (const bad of ['../etc/passwd', 'a/b', '', 'x'.repeat(65), 'a b', 'a.b', '会话1']) {
    assert.throws(() => validateThreadId(bad), /threadId 非法/, `应拒绝：${bad}`);
  }
  assert.doesNotThrow(() => validateThreadId('demo-thread_1'));
});

test('原子写不留临时文件，且能完整读回', () => {
  const state = stateOf('t-atomic', [user('排查 order-service')]);
  saveCheckpoint(state);

  const dir = process.env.AEGIS_CHECKPOINT_DIR as string;
  assert.equal(fs.readdirSync(dir).filter((file) => file.endsWith('.tmp')).length, 0);

  const loaded = loadCheckpoint('t-atomic');
  assert.deepEqual(shape(loaded.messages), ['user']);
  assert.ok(loaded.updatedAt > 0);
});

test('损坏的 checkpoint 被隔离并自愈（P0-3 回归）', () => {
  const dir = process.env.AEGIS_CHECKPOINT_DIR as string;
  const file = path.join(dir, 't-broken.json');
  fs.writeFileSync(file, '{"threadId":"t-broken","summary":"","messages":[{"role":"user","content":"排查', 'utf-8');

  const recovered = loadCheckpoint('t-broken');
  assert.deepEqual(recovered.messages, []);
  assert.equal(recovered.pendingToolCalls, null);
  assert.ok(fs.readdirSync(dir).some((name) => name.startsWith('t-broken.json.corrupt-')), '坏文件应被隔离');

  saveCheckpoint(recovered);
  assert.deepEqual(loadCheckpoint('t-broken').messages, []);
});

test('旧字段 pendingToolCall 迁移为整批 pendingToolCalls', () => {
  const dir = process.env.AEGIS_CHECKPOINT_DIR as string;
  const legacy = {
    threadId: 't-legacy',
    summary: '',
    messages: [user('重启 order-service'), assistantCalls(['call_1'])],
    pendingToolCall: {
      id: 'call_1',
      type: 'function',
      function: { name: 'restart_service', arguments: '{"service_name":"order-service","reason":"OOM"}' }
    }
  };
  fs.writeFileSync(path.join(dir, 't-legacy.json'), JSON.stringify(legacy), 'utf-8');

  const loaded = loadCheckpoint('t-legacy');
  assert.equal(loaded.pendingToolCalls?.length, 1);
  assert.equal(loaded.pendingToolCalls?.[0].id, 'call_1');
});

test('崩溃窗口：assistant 调用已落盘但没有审批状态时丢弃尾部调用', () => {
  const dir = process.env.AEGIS_CHECKPOINT_DIR as string;
  const crashed = { threadId: 't-crash', summary: '', messages: [user('hi'), assistantCalls(['call_9'])] };
  fs.writeFileSync(path.join(dir, 't-crash.json'), JSON.stringify(crashed), 'utf-8');

  const loaded = loadCheckpoint('t-crash');
  assert.deepEqual(shape(loaded.messages), ['user']);
  assert.equal(loaded.pendingToolCalls, null);
});

test('读盘时修复脏历史，保证下发序列合法', () => {
  const dir = process.env.AEGIS_CHECKPOINT_DIR as string;
  const dirty = {
    threadId: 't-dirty',
    summary: '',
    messages: [user('hi'), assistantCalls(['call_A', 'call_B']), toolReply('call_A')],
    pendingToolCalls: []
  };
  fs.writeFileSync(path.join(dir, 't-dirty.json'), JSON.stringify(dirty), 'utf-8');

  const loaded = loadCheckpoint('t-dirty');
  assert.equal(findSequenceProblem(loaded.messages), null);
  assert.deepEqual(shape(loaded.messages), ['user', 'assistant[call_A]', 'tool#call_A']);
});