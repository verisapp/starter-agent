// Talks to the private AI and to Veris. Reuse this file in your own agent: decide(), then ask(), then act only
// on "allow". No answer means no action.

import type { PrivateKeyAccount } from 'viem/accounts';

const local = (url: string) => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(url);
/** Keys only go to the real services, or to this computer in a test. */
function service(name: string, real: string): string {
  const url = process.env[name] || real;
  if (url !== real && !local(url)) throw new Error(`${name} may only point to this computer.`);
  return url;
}
/** Two ways to the same kind of private AI. The key says which one: OffRouter's keys start with off_sk_. */
const REDPILL = { provider: 'phala', url: service('TEST_AI_URL', 'https://api.redpill.ai'), model: 'google/gemma-4-31b-it', receiptHeader: 'x-receipt-id', receipts: '/v1/aci/receipts/' } as const;
const OFFROUTER = { provider: 'offrouter', url: service('TEST_OFFROUTER_URL', 'https://offrouter.org'), model: 'gemma-4-31b', receiptHeader: 'x-offrouter-receipt', receipts: '/v1/private/receipts/' } as const;
const VERIS_URL = service('TEST_VERIS_URL', 'https://verisproof.org');

const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const NETWORK = 'eip155:4663';

/** The AI's signed receipt and its exact reply. Good for one check, for 10 minutes. */
export type Stamp = { provider: 'phala' | 'offrouter'; receipt: unknown; reply: string };
export type Answer = { checkId: string; decision: 'allow' | 'block'; message: string; rules: string[]; ai: { status: string; step?: string } };

/** One question to the private AI. Returns its words and the stamp that proves them. An empty model means the usual one. */
export async function decide(key: string, model: string, prompt: string): Promise<{ text: string; stamp: Stamp }> {
  const ai = key.startsWith('off_sk_') ? OFFROUTER : REDPILL;
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const response = await fetch(`${ai.url}/v1/chat/completions`, {
    method: 'POST', headers, signal: AbortSignal.timeout(60_000),
    body: JSON.stringify({ model: model || ai.model, max_tokens: 600, temperature: 0, stream: false, messages: [{ role: 'user', content: prompt }] }),
  });
  const id = response.headers.get(ai.receiptHeader);
  if (!response.ok) throw new Error(`The AI did not answer (HTTP ${response.status}).${response.status === 401 ? ' Check AI_KEY.' : response.status === 404 ? ' Check AI_MODEL.' : ''}`);
  if (!id) throw new Error('The AI gave no receipt. Use a private model: see AI_MODEL in the guide.');
  // Keep the exact bytes: the receipt is signed over them.
  const raw = Buffer.from(await response.arrayBuffer());
  const receipt = await fetch(`${ai.url}${ai.receipts}${encodeURIComponent(id)}`, { headers, signal: AbortSignal.timeout(30_000) });
  if (!receipt.ok) throw new Error(`The AI's receipt could not be read (HTTP ${receipt.status}).`);
  const reply = JSON.parse(raw.toString('utf8')) as { choices?: { message?: { content?: string } }[] };
  return { text: reply.choices?.[0]?.message?.content ?? '', stamp: { provider: ai.provider, receipt: await receipt.json(), reply: raw.toString('base64') } };
}

type Settings = { key: string; guardId: string; account: PrivateKeyAccount; mostForACheck: bigint };

/** Asks Veris about one action. Throws when there is no answer: then don't act. */
export async function ask(settings: Settings, action: object): Promise<Answer> {
  const body = JSON.stringify(action);
  const send = (payment?: string) => fetch(`${VERIS_URL}/api/v1/guards/${settings.guardId}/check`, {
    method: 'POST', body, signal: AbortSignal.timeout(60_000),
    headers: { authorization: `Bearer ${settings.key}`, 'content-type': 'application/json', ...(payment ? { 'x-payment': payment } : {}) },
  });
  let response = await send();
  if (response.status === 402) {
    const payment = await signCheckPayment(settings.account, readTerms(await response.json(), settings.mostForACheck));
    // The same signed payment every time, so one check is never paid twice.
    let last: Response | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      last = await send(payment).catch(() => null);
      if (last && last.status !== 503) break;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
    if (!last) throw new Error('Veris did not answer after the check was paid. Look at the wallet before you run again.');
    response = last;
  }
  const answer = await response.json() as Answer & { error?: { code: string; message: string } };
  if (!response.ok || answer.error) throw new Error(answer.error ? `${answer.error.code}: ${answer.error.message}` : `Veris answered HTTP ${response.status}.`);
  if (answer.decision !== 'allow' && answer.decision !== 'block') throw new Error('Veris gave an answer this agent does not know.');
  return answer;
}

export type Terms = { price: bigint; payTo: string };

/** Reads what a check costs (x402). Throws unless it is USDG on Robinhood Chain and within your own limit. */
export function readTerms(body: unknown, most: bigint): Terms {
  const terms = (body as { accepts?: Record<string, unknown>[] })?.accepts?.[0] ?? {};
  if (terms.scheme !== 'exact' || terms.network !== NETWORK || String(terms.asset).toLowerCase() !== USDG) throw new Error('Veris asked for a payment this agent does not make.');
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(terms.payTo)) || !/^[0-9]{1,12}$/.test(String(terms.maxAmountRequired))) throw new Error('The price of the check could not be read.');
  const price = BigInt(String(terms.maxAmountRequired));
  if (price <= 0n || price > most) throw new Error(`Your free checks are used. A check costs ${Number(price) / 1e6} USDG; set MAX_CHECK_PRICE_USDG in settings.env to let the agent pay it.`);
  return { price, payTo: String(terms.payTo) };
}

/** Signs one USDG payment for one check, good for 10 minutes. */
export async function signCheckPayment(account: PrivateKeyAccount, terms: Terms, now = Date.now()): Promise<string> {
  const seconds = Math.floor(now / 1000);
  const message = {
    from: account.address, to: terms.payTo as `0x${string}`, value: terms.price,
    validAfter: BigInt(seconds - 60), validBefore: BigInt(seconds + 600),
    nonce: `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}` as `0x${string}`,
  };
  const signature = await account.signTypedData({
    domain: { name: 'Global Dollar', version: '1', chainId: 4663, verifyingContract: USDG },
    types: {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'TransferWithAuthorization', message,
  });
  const authorization = Object.fromEntries(Object.entries(message).map(([name, value]) => [name, String(value)]));
  return Buffer.from(JSON.stringify({ x402Version: 1, scheme: 'exact', network: NETWORK, payload: { signature, authorization } })).toString('base64');
}

/** The exact message Veris asks you to sign in "Set limits". Nothing else is ever signed by "npm run sign". */
export function proofText(wallet: string, versionId: string, issuedAt: string): string {
  return ['Veris guard', `Wallet: ${wallet.toLowerCase()}`, `Agent version: ${versionId}`,
    "I control this wallet. Veris may read its trades and show them to this version's owner.", `Issued: ${issuedAt}`].join('\n');
}
