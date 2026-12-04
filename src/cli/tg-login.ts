// One-time Telegram login. Run inside the container: npm run tg-login
// Asks for phone number, code and (if set) the 2FA password, then writes the session to
// $DATA_DIR/telegram.session (mode 0600). The session is never printed.
import { chmodSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { loadConfig } from '../config.js';

const config = loadConfig();
if (!config.telegram) {
  console.error('Set RELAY_ENABLED=true, TG_API_ID and TG_API_HASH first (values from my.telegram.org).');
  process.exit(1);
}
const t = config.telegram;

function ask(question: string, hidden = false): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      const anyRl = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WritableStream };
      anyRl._writeToOutput = (s: string) => {
        if (s.startsWith(question)) anyRl.output.write(s);
        else if (s.includes('\n')) anyRl.output.write('\n');
      };
    }
    rl.question(question, (a) => {
      rl.close();
      resolve(a.trim());
    });
  });
}

const client = new TelegramClient(new StringSession(''), t.apiId, t.apiHash, { connectionRetries: 3 });
client.setLogLevel('error' as never);
await client.start({
  phoneNumber: () => ask('Phone number (+…): '),
  phoneCode: () => ask('Code from the Telegram app: '),
  password: () => ask('Telegram password (two-step verification): ', true),
  onError: (err) => console.error(`Error: ${err.message}`),
});
writeFileSync(t.sessionFile, String(client.session.save()), { mode: 0o600 });
// mode only applies when the file is created; enforce it on re-login too.
chmodSync(t.sessionFile, 0o600);
await client.getEntity(config.relay.channel);
console.log(`Logged in. Session saved to ${t.sessionFile} (readable by the service only). Channel ${config.relay.channel} found.`);
console.log('The service connects within a minute. Log out any time in Telegram → Settings → Devices.');
await client.disconnect();
process.exit(0);
