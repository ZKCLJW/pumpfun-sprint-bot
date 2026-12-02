// Pump.fun Sprint entry: a patient flow-rider for the agent-fun/replay/v2 harness.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the protocol
// in the vendored SDK shim (vendor/makefun-bot.ts, copied byte for byte from the kit).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
