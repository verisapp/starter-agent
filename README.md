# Veris starter agent

A small payments agent you can run yourself. You list what has to be paid. For each payment that is due, it:

1. asks a private AI whether to pay,
2. asks [Veris](https://verisproof.org) if the payment fits your limits,
3. pays in USDG on Robinhood Chain, only if Veris says **allow**.

It runs on your computer, with your own keys and its own wallet. Veris never gets the wallet key and can't move your money.

## What you can use it for

Any payment in USDG that you can put in a list:

- bills and subscriptions
- pay for freelancers or your team
- refunds to customers
- regular transfers between your own wallets

The files call each one a "bill", but the agent works the same for all of them. For another rule or another source, such as your own invoice system, change `bills.ts`.

**Trades and app calls:** Veris can check these too, but this starter doesn't send them yet. You can build that part yourself: see [Ask about a trade or an app call](#ask-about-a-trade-or-an-app-call).

## What you need

- Node.js 22.18 or newer
- A wallet to log in to Veris
- An API key for private AI, from [redpill.ai](https://redpill.ai) (paid by card) or [offrouter.org](https://offrouter.org) (paid in USDG or USDC). You pay them for what the agent asks.
- For real payments: a little USDG, and a little ETH on Robinhood Chain for network fees

## Set it up

**1. Get the code, install it, and make the agent's wallet**

```
git clone https://github.com/verisapp/starter-agent.git
cd starter-agent
npm install
npm run wallet
```

This prints the wallet's address and creates `settings.env`. Never share that file.

**2. Add your agent on Veris**

The easy way: open [Create a private agent](https://verisproof.org/app/create-agent) and follow the page. It shows each command, and at the end `npm run connect` saves its lines in `settings.env`.

Or do it by hand. Log in at [verisproof.org/app](https://verisproof.org/app) and add an agent. Then choose **Set limits**:

- Enter the address from step 1.
- Turn on **Payments** and choose your limits. Only allow the addresses you want to pay.
- Copy the message, run `npm run sign`, paste the message, and copy the signature back.

**3. Fill in `settings.env`**

| Setting | Where it comes from |
|---|---|
| `AI_KEY` | redpill.ai or offrouter.org. The agent sees which one it is |
| `AI_MODEL` | Leave it empty to use Gemma 4 31B. On OffRouter, only models with `e2ee.version` 2 in its [model list](https://offrouter.org/v1/models) work with Veris |
| `VERIS_KEY` | The key you create on your agent's page |
| `GUARD_ID` | "Guard ID" on the guard's page, after you save your limits |

**4. List your payments in `bills.json`**

```json
[
  { "id": "hosting-january", "to": "0x...", "amount": 12.5, "due": "2027-01-05", "note": "Web hosting" },
  { "id": "design-work-12", "to": "0x...", "amount": 40, "due": "2027-01-08", "note": "Logo work, invoice 12" }
]
```

These two are invented. Give each payment its own `id`. The agent pays each id once.

**5. Practice first**

```
npm run status
npm run practice
```

`status` only looks. `practice` asks the AI and Veris for real, but doesn't pay any bill. It uses up Veris checks. While the wallet is empty, Veris answers **block** because there isn't enough USDG: that means the connection works.

**6. Pay for real**

Put a small amount in the agent's wallet. Set `LIVE=yes` in `settings.env`, then run:

```
npm run pay
```

Each run goes through the bills once. To run it every day, use your computer's scheduler.

## Change the limits

Your limits live on Veris, not in this code, so the agent can't loosen them. A guard's limits are fixed. To change them, stop the guard, set new limits and put the new `GUARD_ID` in `settings.env`. The record and the badge start again with the new limits.

`MAX_PAYMENT_USDG` is a second limit on your own computer. It starts at 1.

## What a check costs

You get 5 free checks. After that a check costs $0.05 today. The agent never pays for a check unless you set `MAX_CHECK_PRICE_USDG`, for example to `0.05`. A blocked check costs the same as an allowed one.

## What keeps your money safe, and what doesn't

- The agent only pays the exact address and amount in `bills.json`. The AI can say pay or hold, nothing else.
- No answer from the AI or Veris means no payment.
- A bill is written to `paid.json` before it is sent. If the result is unknown, the agent doesn't try again. Don't delete `paid.json`.
- Anyone who can change `bills.json` or read `settings.env` can spend what is in the wallet. Keep only a little in it.
- Veris answers before a payment, but it can't stop one, and an allowed payment can still be a bad one.

## Make it your own

- `bills.ts` is the job: what is due and what the AI is asked. Change this for another task.
- `veris.ts` talks to the private AI and Veris. Reuse it as it is.
- `agent.ts` puts it together and sends the payment.

## Ask about a trade or an app call

`veris.ts` works for these too. You write what the agent wants to do and the code that does it. This example asks about a trade:

```ts
import { privateKeyToAccount } from 'viem/accounts';
import { ask, decide } from './veris.ts';

const set = (name: string) => process.env[name] ?? '';

// The same action twice: in the words for Veris, and in the words for the AI.
const action = { action: 'trade', side: 'buy', asset: 'NVDA', quantity: 0.01 };
const yes = '{"action":"buy","asset":"NVDA","quantity":0.01}';

const { text, stamp } = await decide(set('AI_KEY'), set('AI_MODEL'), [
  'You are a careful agent. Decide whether to do this. <your facts here>',
  'Answer with one line of JSON and nothing else.',
  `To do it: ${yes}`,
  'To hold: {"action":"hold"}',
].join('\n'));

if (text.includes('"hold"')) {
  console.log('The AI wants to hold.');
} else {
  const account = privateKeyToAccount(set('AGENT_PRIVATE_KEY') as `0x${string}`);
  const answer = await ask(
    { key: set('VERIS_KEY'), guardId: set('GUARD_ID'), account, mostForACheck: 0n },
    { ...action, reason: 'Why the agent wants this', ai: stamp },
  );
  console.log(answer.decision, answer.message);
  if (answer.decision === 'allow') {
    // Your own code goes here. Do exactly this action, nothing else.
  }
}
```

Save it as `trade.ts` in this folder and run `node --env-file=settings.env trade.ts`. It asks the AI and Veris for real, so it uses up a check. It doesn't trade.

For an app call, change only these two lines:

```ts
const action = { action: 'contract-call', contract: '0x3333333333333333333333333333333333333333', selector: '0xa9059cbb', valueEth: 0 };
const yes = '{"action":"call","contract":"0x3333333333333333333333333333333333333333","function":"0xa9059cbb","value":0}';
```

- The contract above is invented. `selector` is the function's 4-byte id, and `valueEth` is the ETH you send with the call.
- Turn on **Trades** or **App calls** when you set the limits, and allow the stock token, or the contract and its function.
- Both lines must describe the same action. If the AI decided something else, Veris blocks it.
- We have made real payments with this agent, but not yet a real trade or app call. Start small.

The [developer guide](https://verisproof.org/docs) lists every field and limit.

Payments, trades and app calls can't be undone. This code comes as it is, without a warranty. MIT license.
