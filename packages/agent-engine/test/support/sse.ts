/** SSE 文本 → 事件数组（忽略注释行，如心跳 `: ping`） */
export interface ParsedEvent {
  type: string;
  data: any;
  threadId?: string;
  timestamp?: number;
}

export function parseSSE(text: string): ParsedEvent[] {
  const events: ParsedEvent[] = [];
  for (const block of text.split('\n\n')) {
    const lines = block
      .split('\n')
      .map((line) => line.replace(/\r$/, ''))
      .filter((line) => line !== '' && !line.startsWith(':'));
    if (lines.length === 0) continue;

    const eventLine = lines.find((line) => line.startsWith('event:'));
    const dataLine = lines.find((line) => line.startsWith('data:'));
    if (!eventLine || !dataLine) continue;

    const envelope = JSON.parse(dataLine.slice('data:'.length).trim());
    events.push({
      type: eventLine.slice('event:'.length).trim(),
      data: envelope.data,
      threadId: envelope.threadId,
      timestamp: envelope.timestamp
    });
  }
  return events;
}

export function typesOf(events: ParsedEvent[]): string[] {
  return events.map((event) => event.type);
}

export function firstOf(events: ParsedEvent[], type: string): ParsedEvent | undefined {
  return events.find((event) => event.type === type);
}