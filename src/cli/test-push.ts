// Sends a test event through all configured channels (e.g. in the container: npm run test-push).
import { buildApp } from '../main.js';

const { monitor, push, store } = buildApp();
if (!push.active) {
  console.log('No push channel active (HA_WEBHOOK_URL/NTFY_URL missing or SHADOW_MODE=true).');
  process.exit(1);
}
const r = await monitor.sendTestPush();
console.log(`Result: ${r.result}${r.ms !== undefined ? ` · ${Math.round(r.ms)} ms until the push API accepted it` : ''}`);
store.db.close();
