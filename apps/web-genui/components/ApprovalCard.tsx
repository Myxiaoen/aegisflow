import type { ApprovalItem } from '../lib/reducer';

interface ApprovalCardProps {
  item: ApprovalItem;
  disabled: boolean;
  onDecide(approvalId: string, approved: boolean): void;
}

export function ApprovalCard({ item, disabled, onDecide }: ApprovalCardProps) {
  const settled = item.decision !== 'pending';
  const locked = disabled || settled;

  return (
    <section className={`card card--approval card--approval-${item.decision}`}>
      <span className="card__label">高危操作待确认 · 共 {item.calls.length} 项，一次审批对整批生效</span>
      <p className="card__warning">{item.warning}</p>
      <ul className="card__list">
        {item.calls.map((call) => (
          <li key={call.id}>
            <code>{call.name}</code>
            <pre>{JSON.stringify(call.args, null, 2)}</pre>
          </li>
        ))}
      </ul>
      <div className="card__actions">
        <button type="button" onClick={() => onDecide(item.id, true)} disabled={locked}>
          批准并执行
        </button>
        <button type="button" className="ghost" onClick={() => onDecide(item.id, false)} disabled={locked}>
          拒绝
        </button>
      </div>
      {settled ? (
        <p className="card__settled">已{item.decision === 'approved' ? '批准，正在执行' : '拒绝，操作已取消'}</p>
      ) : null}
    </section>
  );
}