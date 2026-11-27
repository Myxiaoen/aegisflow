'use client';

import { ChatPanel } from '../components/ChatPanel';

export default function Page() {
  return (
    <main className="page">
      <header className="page__header">
        <h1>AegisFlow 运维排障助手</h1>
        <p>结论必须来自真实日志；重启等写操作会挂起等待人工确认。</p>
      </header>
      <ChatPanel />
    </main>
  );
}