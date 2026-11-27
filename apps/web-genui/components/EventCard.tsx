import type { ApprovalItem, StreamItem } from '../lib/reducer';

type NonApprovalItem = Exclude<StreamItem, ApprovalItem>;

function shorten(text: string, limit = 800): string {
  return text.length > limit ? `${text.slice(0, limit)}\n…（已截断，共 ${text.length} 字符）` : text;
}

export function EventCard({ item }: { item: NonApprovalItem }) {
  switch (item.kind) {
    case 'thought':
      return (
        <article className="card card--thought">
          <span className="card__label">推理{item.step ? ` · 第 ${item.step} 步` : ''}</span>
          <p>{item.message}</p>
        </article>
      );

    case 'tool_call':
      return (
        <article className="card card--tool">
          <span className="card__label">
            工具调用 · {item.status === 'approved_executing' ? '审批通过后执行' : '执行中'} · 共 {item.calls.length} 项
          </span>
          <ul className="card__list">
            {item.calls.map((call) => (
              <li key={call.id}>
                <code>{call.name}</code>
                <pre>{JSON.stringify(call.args, null, 2)}</pre>
              </li>
            ))}
          </ul>
        </article>
      );

    case 'tool_result':
      return (
        <article className="card card--result">
          <span className="card__label">工具返回 · 共 {item.results.length} 项</span>
          <ul className="card__list">
            {item.results.map((result) => (
              <li key={result.id}>
                <code>{result.name}</code>
                <pre>{shorten(result.result)}</pre>
              </li>
            ))}
          </ul>
        </article>
      );

    case 'text':
      return (
        <article className="card card--text">
          <span className="card__label">助手结论</span>
          <p>{item.content}</p>
        </article>
      );

    case 'error':
      return (
        <article className="card card--error">
          <span className="card__label">异常 · {item.code}</span>
          <p>{item.message}</p>
        </article>
      );

    default:
      return null;
  }
}