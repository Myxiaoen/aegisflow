import { createApp } from './app.js';

const port = Number(process.env.PORT ?? 3001);

createApp().listen(port, () => {
  console.log(`🚀 AegisFlow Agent Engine 已启动: http://localhost:${port}`);
});