// A small payments agent. For each bill that is due it asks a private AI, then Veris, and pays only on "allow".
//
//   npm run wallet     makes the agent's own wallet (once)
//   npm run sign       signs the message that verisproof.org shows
//   npm run connect    saves the lines that verisproof.org gives you in settings.env
//   npm run status     shows the wallet, the settings and the bills. Free, asks nobody
//   npm run practice   asks the AI and Veris about each bill, sends no payment to anyone on the list
//   npm run pay        the same, then really pays. Needs LIVE=yes in settings.env
//
// Keys stay in settings.env on this computer: the wallet key never leaves it.

import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseEnv } from 'node:util';
import { createPublicClient, createWalletClient, defineChain, erc20Abi, formatEther, formatUnits, http, isAddress, parseUnits, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { dueBills, PLACEHOLDER, question, readBills, readDecision, type Paid } from './bills.ts';
import { ask, decide, proofText } from './veris.ts';

const file = (name: string) => new URL(name, import.meta.url);
const SETTINGS = file('./settings.env');
const PAID = file('./paid.json');
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as Hex;
const EXPLORER = 'https://robinhoodchain.blockscout.com/tx/';

const settings = (existsSync(SETTINGS) ? parseEnv(readFileSync(SETTINGS, 'utf8')) : {}) as Record<string, string | undefined>;
const setting = (name: string) => settings[name]?.trim() ?? '';

/** Ends the run with a clear reason. */
class Stop extends Error {}
/** An error's short text, with every key removed. */
function reason(error: unknown): string {
  const { shortMessage, message } = error as { shortMessage?: string; message?: string };
  return ['AGENT_PRIVATE_KEY', 'AI_KEY', 'VERIS_KEY', 'RPC_URL'].map(setting).filter(Boolean)
    .reduce((text, secret) => text.replaceAll(secret, '[hidden]'), shortMessage ?? message ?? String(error));
}

function newWallet(): void {
  if (!existsSync(SETTINGS)) copyFileSync(file('./settings.example.env'), SETTINGS);
  const text = readFileSync(SETTINGS, 'utf8');
  if (parseEnv(text).AGENT_PRIVATE_KEY?.trim()) throw new Stop('This agent already has a wallet. Nothing was changed.');
  if (!/^AGENT_PRIVATE_KEY=[ \t]*\r?$/m.test(text)) throw new Stop('settings.env has no empty AGENT_PRIVATE_KEY line.');
  const key = generatePrivateKey();
  writeFileSync(SETTINGS, text.replace(/^AGENT_PRIVATE_KEY=[ \t]*(\r?)$/m, (_, end: string) => `AGENT_PRIVATE_KEY=${key}${end}`), { mode: 0o600 });
  if (parseEnv(readFileSync(SETTINGS, 'utf8')).AGENT_PRIVATE_KEY !== key) throw new Stop('The key could not be saved. Do not use this wallet.');
  console.log(`Your agent's wallet address:\n\n  ${privateKeyToAccount(key).address}\n\nIts key is only in settings.env on this computer. Never share that file. Keep only a small amount in this wallet.`);
}

function account(): PrivateKeyAccount {
  const raw = setting('AGENT_PRIVATE_KEY');
  const key = raw.startsWith('0x') ? raw : `0x${raw}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Stop('No wallet yet. Run: npm run wallet');
  return privateKeyToAccount(key as Hex);
}

/** Signs the pasted Veris message, and only if it is exactly that message for this wallet. */
async function signProof(wallet: PrivateKeyAccount): Promise<void> {
  console.log('Paste the message from verisproof.org and press Enter:\n');
  const lines: string[] = [];
  for await (const line of createInterface({ input: process.stdin })) {
    if (line.trim() || lines.length) lines.push(line.trimEnd());
    if (line.startsWith('Issued: ') || lines.length > 12) break;
  }
  const text = lines.join('\n');
  const version = /^Agent version: ([0-9a-f-]{36})$/m.exec(text)?.[1] ?? '';
  const time = /^Issued: (\d{4}-\d\d-\d\dT[\d:.]+Z)$/m.exec(text)?.[1] ?? '';
  if (text !== proofText(wallet.address, version, time)) throw new Stop(`This is not the Veris message for this agent's wallet (${wallet.address}). Nothing was signed.`);
  console.log(`\nPaste this in the Signature field:\n\n${await wallet.signMessage({ message: text })}`);
}

/** Saves the lines from verisproof.org. Only these three settings, and only in the form Veris makes them. */
async function connect(): Promise<void> {
  if (!existsSync(SETTINGS)) throw new Stop('No settings yet. Run: npm run wallet');
  const forms: Record<string, RegExp> = { VERIS_KEY: /^vk_[0-9a-f]{64}$/, GUARD_ID: /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, MAX_PAYMENT_USDG: /^\d{1,9}(\.\d{1,6})?$/ };
  const found: Record<string, string> = {};
  console.log('Paste the lines from verisproof.org and press Enter:\n');
  for await (const line of createInterface({ input: process.stdin })) {
    const [, name, value] = /^\s*([A-Z_]+)=(\S*)\s*$/.exec(line) ?? [];
    if (name && forms[name]) {
      if (!forms[name].test(value)) throw new Stop(`${name} is not complete. Copy the lines again. Nothing was saved.`);
      found[name] = value;
    }
    if (Object.keys(found).length === Object.keys(forms).length) break;
  }
  if (Object.keys(found).length !== Object.keys(forms).length) throw new Stop('Some lines are missing. Copy them again. Nothing was saved.');
  let text = readFileSync(SETTINGS, 'utf8');
  for (const [name, value] of Object.entries(found)) {
    const line = new RegExp(`^${name}=.*?(\\r?)$`, 'm');
    if (!line.test(text)) throw new Stop(`settings.env has no ${name} line. Nothing was saved.`);
    text = text.replace(line, (_, end: string) => `${name}=${value}${end}`);
  }
  writeFileSync(SETTINGS, text, { mode: 0o600 });
  console.log(`\nSaved. ${setting('AI_KEY') ? 'Next: npm run practice' : 'Next: put your private AI key after AI_KEY= in settings.env, then run: npm run practice'}`);
}

function number(name: string, least: number): number {
  const value = Number(setting(name) || 'none');
  if (!Number.isFinite(value) || value < least) throw new Stop(`${name} in settings.env must be a number.`);
  return value;
}

function readPaid(): Paid {
  if (!existsSync(PAID)) return {};
  try { return JSON.parse(readFileSync(PAID, 'utf8')) as Paid; } catch { throw new Stop('paid.json could not be read. It keeps bills from being paid twice: repair it first.'); }
}
/** Written to a second file first, so a crash never leaves half a list. */
function savePaid(paid: Paid): void {
  const draft = file('./paid.json.new');
  writeFileSync(draft, `${JSON.stringify(paid, null, 2)}\n`);
  renameSync(draft, PAID);
}

async function run(mode: 'status' | 'practice' | 'pay'): Promise<void> {
  const wallet = account();
  const live = mode === 'pay';
  if (live && setting('LIVE').toLowerCase() !== 'yes') throw new Stop('Real payments are off. Set LIVE=yes in settings.env when you are ready.');
  const most = number('MAX_PAYMENT_USDG', 0);
  const mostForACheck = parseUnits(String(number('MAX_CHECK_PRICE_USDG', 0)), 6);
  const today = new Date().toISOString().slice(0, 10);
  const bills = readBills(readFileSync(file('./bills.json'), 'utf8'));
  // Capital letters in an address are a check against typing mistakes.
  const mistyped = bills.find((bill) => !isAddress(bill.to));
  if (mistyped) throw new Stop(`The address of bill "${mistyped.id}" looks mistyped. Copy it again.`);
  const paid = readPaid();
  const due = dueBills(bills, paid, today);

  const chain = defineChain({ id: 4663, name: 'Robinhood Chain', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [] } } });
  const transport = http(setting('RPC_URL') || 'https://rpc.mainnet.chain.robinhood.com');
  const reader = createPublicClient({ chain, transport });
  const balances = async () => {
    const [id, eth, usdg, gasPrice] = await Promise.all([
      reader.getChainId(), reader.getBalance({ address: wallet.address }),
      reader.readContract({ address: USDG, abi: erc20Abi, functionName: 'balanceOf', args: [wallet.address] }), reader.getGasPrice(),
    ]);
    if (id !== chain.id) throw new Stop('RPC_URL is not Robinhood Chain.');
    return { eth, usdg, fee: gasPrice * 200_000n };
  };
  const { eth, usdg } = await balances();
  const guardId = setting('GUARD_ID');
  const missing = ['AI_KEY', 'VERIS_KEY'].filter((name) => !setting(name)).concat(/^[0-9a-f-]{36}$/.test(guardId) ? [] : ['GUARD_ID']);
  console.log(`Wallet      ${wallet.address}`);
  console.log(`Balance     ${formatUnits(usdg, 6)} USDG, ${formatEther(eth)} ETH for network fees`);
  console.log(`Settings    ${missing.length ? `still missing: ${missing.join(', ')}` : 'complete'}`);
  console.log(`Payments    ${setting('LIVE').toLowerCase() === 'yes' ? 'on' : 'off (LIVE=no)'}, at most ${most} USDG each`);
  console.log(`Bills       ${due.length} due, ${Object.values(paid).filter((item) => item.state === 'paid').length} paid, ${bills.length} in total`);
  for (const [id, item] of Object.entries(paid)) if (item.state !== 'paid') console.log(`  Look at "${id}": ${item.state === 'sending' ? 'it may have been paid' : 'the payment failed'}. ${item.tx ? EXPLORER + item.tx : 'Check the wallet.'} The agent won't try it again until you remove it from paid.json.`);
  if (mode === 'status') return;
  if (missing.length) throw new Stop(`Fill in ${missing.join(', ')} in settings.env first.`);
  if (!due.length) return console.log('\nNothing to do today.');

  for (const bill of due) {
    console.log(`\n${bill.id}: ${bill.amount} USDG to ${bill.to}`);
    if (bill.to.toLowerCase() === wallet.address.toLowerCase()) { console.log('  Skipped: this is the agent\'s own wallet.'); continue; }
    if (live && bill.to === PLACEHOLDER) { console.log('  Skipped: this is the invented example. Put a real bill in bills.json.'); continue; }
    if (bill.amount > most) { console.log(`  Skipped: above MAX_PAYMENT_USDG (${most}).`); continue; }
    const units = parseUnits(String(bill.amount), 6);
    if (live) {
      const now = await balances();
      if (now.usdg < units + mostForACheck || now.eth < now.fee) { console.log('  Skipped: the wallet holds too little USDG, or too little ETH for the network fee.'); continue; }
    }

    let allowed = false;
    try {
      const { text, stamp } = await decide(setting('AI_KEY'), setting('AI_MODEL'), question(bill, today));
      const payment = readDecision(text, bill, most);
      console.log(`  Private AI: ${payment ? 'pay' : 'hold'}`);
      if (!payment) continue;
      const answer = await ask({ key: setting('VERIS_KEY'), guardId, account: wallet, mostForACheck }, { ...payment, reason: `Bill ${bill.id}`, ai: stamp });
      console.log(`  Veris: ${answer.decision}. ${answer.message}`);
      allowed = answer.decision === 'allow';
    } catch (error) {
      console.log(`  Not paid: ${reason(error)}`);
    }
    if (!allowed) continue;
    if (!live) { console.log('  Practice: no payment was sent.'); continue; }

    // Noted before sending. If anything goes wrong from here on, this bill is never sent again by itself.
    paid[bill.id] = { state: 'sending', at: new Date().toISOString() };
    savePaid(paid);
    const sender = createWalletClient({ account: wallet, chain, transport: http(setting('RPC_URL') || 'https://rpc.mainnet.chain.robinhood.com', { retryCount: 0 }) });
    const tx = await sender.writeContract({ address: USDG, abi: erc20Abi, functionName: 'transfer', args: [bill.to as Hex, units] });
    paid[bill.id].tx = tx;
    savePaid(paid);
    console.log(`  Sent: ${EXPLORER}${tx}`);
    const receipt = await reader.waitForTransactionReceipt({ hash: tx, timeout: 60_000 });
    paid[bill.id].state = receipt.status === 'success' ? 'paid' : 'failed';
    savePaid(paid);
    console.log(receipt.status === 'success' ? '  Paid.' : '  The payment failed on the chain.');
  }
  console.log(live ? '\nDone. Veris labels the payments at the next full hour.' : '\nDone. Practice only.');
}

const mode = process.argv[2] ?? 'status';
try {
  if (mode === 'wallet') newWallet();
  else if (mode === 'sign') await signProof(account());
  else if (mode === 'connect') await connect();
  else if (mode === 'status' || mode === 'practice' || mode === 'pay') await run(mode);
  else throw new Stop('Use: npm run wallet, sign, connect, status, practice or pay.');
} catch (error) {
  console.error(`\n${error instanceof Stop ? 'Stopped' : 'Something went wrong'}: ${reason(error)}${error instanceof Stop ? '' : '\nThe run stopped here. Run "npm run status" before you try again.'}`);
  process.exitCode = 1;
}
