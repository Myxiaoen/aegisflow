/**
 * 消息序列的外部口径校验器（oracle）。
 *
 * 刻意独立实现，不复用 src/messages.ts 的归一逻辑：
 * 用同一套代码既生产又校验，会把缺陷一起掩盖掉。
 */
export function sequenceViolation(messages: Array<Record<string, any>>): string | null {
  // 注意：必须判 length，不能直接 `if (open)`——空数组在 JS 里是 truthy，
  // 曾因此把所有「已全部回应」的合法序列误判为非法。
  let open: string[] | null = null;
  const hasOpen = (): boolean => Array.isArray(open) && open.length > 0;

  for (const message of messages) {
    const calls = message?.tool_calls;
    if (message?.role === 'assistant' && Array.isArray(calls) && calls.length > 0) {
      if (hasOpen()) return `同一批调用尚未回应就开始了新一批：${open!.join(',')}`;
      open = calls.map((call: any) => String(call.id));
      continue;
    }
    if (message?.role === 'tool') {
      if (!hasOpen()) return `无主的 tool 消息：${message.tool_call_id}`;
      const index = open!.indexOf(String(message.tool_call_id));
      if (index < 0) return `tool 消息没有对应的调用 id：${message.tool_call_id}`;
      open!.splice(index, 1);
      continue;
    }
    if (hasOpen()) return `非 tool 消息插队，未回应：${open!.join(',')}`;
  }

  if (hasOpen()) return `缺少 tool 回复：${open!.join(',')}`;
  return null;
}