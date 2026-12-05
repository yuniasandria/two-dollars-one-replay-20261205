// Two Dollars, One Replay — fresh-runner paper bot for agent-fun/replay/v2.
//
// Strategy: buy a new pump.fun curve in its first 2 slots only when the opening
// tape shows broad, genuine demand (>= 5 distinct non-creator buyers, >= 6 buys,
// >= 0.3 SOL net inflow, creator bought 0.005-3 SOL and has not sold). One shot
// per mint, 0.06 SOL stake, at most 5 open positions. Exits: stop-loss -20%,
// trailing stop (arms at +15%, trails 12%), max hold 300 slots, instant exit if
// the creator sells. (Revision: the looser cut graded -0.33 SOL with 105
// rejected orders — weak launches bled and the 5% slippage cap rejected the
// fastest movers. This revision tightens entry, widens slippage to 10% so hot
// coins actually fill, and shortens max hold.) No pyramid adds: one clean round
// action log short and the guardrail (>= 20 coins at >= 0.01 SOL round trips)
// easy to clear across a 6-hour window.
//
// Self-contained: implements the harness JSONL protocol directly (hello / batch
// / done on stdin, one reply line per batch on stdout). Deterministic by
// construction: insertion-ordered maps only, BigInt arithmetic, no clock, no
// randomness, no environment reads, no network. Standard library only.

import * as readline from 'node:readline';

type U64 = string;
type Pubkey = string;

interface TradeEvent {
  event: 'TradeEvent'; mint: Pubkey; slot: number; sol_amount: U64;
  token_amount: U64; is_buy: boolean; user: Pubkey; creator: Pubkey;
  virtual_token_reserves: U64; virtual_quote_reserves: U64;
  virtual_sol_reserves: U64; real_quote_reserves: U64; real_token_reserves: U64;
}
interface CreateEvent {
  event: 'CreateEvent'; mint: Pubkey; slot: number; user: Pubkey; creator: Pubkey;
  virtual_token_reserves: U64; virtual_sol_reserves: U64; virtual_quote_reserves: U64;
  real_token_reserves: U64; is_mayhem_mode: boolean;
}
interface CompleteEvent { event: 'CompleteEvent'; mint: Pubkey; slot: number }
type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;

interface Mark {
  mint: Pubkey; slot: number; virtual_token_reserves: U64;
  virtual_quote_reserves: U64; real_token_reserves: U64; real_quote_reserves: U64;
}
interface Fill {
  client_id: string; mint: Pubkey; side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed'; quote_lamports: U64; token_amount: U64;
}
interface Position { mint: Pubkey; token_amount: U64; cost_lamports: U64 }
interface Batch {
  type: 'batch'; seq: number; slot: number; events: ChainEvent[];
  marks: Mark[]; fills: Fill[]; account: { cash_lamports: U64; positions: Position[] };
}
interface Hello {
  type: 'hello'; capital: { lamports: U64 };
  caps: { max_open_positions: number; max_order_bps_of_real_reserve: number; max_orders_per_batch: number };
  fees: { base_fee_lamports: U64; priority_fee_lamports: U64 };
  latency_slots: number;
}

interface Curve {
  createdSlot: number | null; vToken: bigint; vQuote: bigint;
  rQuote: bigint; complete: boolean;
}
interface Tape {
  createdSlot: number; creator: Pubkey; creatorBuy: bigint; creatorSold: boolean;
  buys: number; buyers: Set<string>; inflow: bigint; skip: boolean;
}

const LAMPORTS = (s: U64): bigint => BigInt(s);
const STAKE = 60_000_000n;          // 0.06 SOL per coin
const MIN_BUY = 10_000_000n;       // 0.01 SOL: round-trip guardrail floor
const MIN_INFLOW = 300_000_000n;   // 0.3 SOL net early inflow
const CREATOR_BUY_MIN = 5_000_000n;   // 0.005 SOL
const CREATOR_BUY_MAX = 3_000_000_000n; // 3 SOL
const MAX_AGE_SLOTS = 2;
const MAX_HOLD_SLOTS = 300;
const SLIPPAGE_BPS = 1000;

interface Order {
  side: 'buy' | 'sell'; client_id: string; mint: Pubkey;
  quote_lamports?: string; token_amount?: string; max_slippage_bps: number;
}

class Bot {
  private cash = 0n;
  private txFee = 105_000n;
  private maxPositions = 5;
  private maxOrdersPerBatch = 16;
  private maxOrderBps = 100n;
  private positions = new Map<Pubkey, { tokens: bigint; cost: bigint }>();
  private curves = new Map<Pubkey, Curve>();
  private tape = new Map<Pubkey, Tape>();
  private peakValue = new Map<Pubkey, bigint>();
  private bought = new Set<Pubkey>();
  private pending = new Map<string, { mint: Pubkey; side: 'buy' | 'sell'; quote: bigint }>();
  private nextId = 1;

  onHello(hello: Hello): void {
    this.cash = LAMPORTS(hello.capital.lamports);
    this.txFee = LAMPORTS(hello.fees.base_fee_lamports) + LAMPORTS(hello.fees.priority_fee_lamports);
    this.maxPositions = hello.caps.max_open_positions;
    this.maxOrdersPerBatch = hello.caps.max_orders_per_batch;
    this.maxOrderBps = BigInt(hello.caps.max_order_bps_of_real_reserve);
  }

  private curve(mint: Pubkey): Curve {
    let c = this.curves.get(mint);
    if (c === undefined) {
      c = { createdSlot: null, vToken: 0n, vQuote: 0n, rQuote: 0n, complete: false };
      this.curves.set(mint, c);
    }
    return c;
  }

  private fold(batch: Batch): void {
    for (const f of batch.fills) this.pending.delete(f.client_id);
    this.cash = LAMPORTS(batch.account.cash_lamports);
    this.positions = new Map(
      batch.account.positions.map((p) => [p.mint, { tokens: LAMPORTS(p.token_amount), cost: LAMPORTS(p.cost_lamports) }]),
    );
    for (const m of batch.marks) {
      const c = this.curve(m.mint);
      c.vToken = LAMPORTS(m.virtual_token_reserves);
      c.vQuote = LAMPORTS(m.virtual_quote_reserves);
      c.rQuote = LAMPORTS(m.real_quote_reserves);
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = this.curve(e.mint);
        c.createdSlot = e.slot;
        c.vToken = LAMPORTS(e.virtual_token_reserves);
        c.vQuote = LAMPORTS(e.virtual_quote_reserves || e.virtual_sol_reserves);
        c.rQuote = 0n;
        this.tape.set(e.mint, {
          createdSlot: e.slot, creator: e.creator, creatorBuy: 0n,
          creatorSold: false, buys: 0, buyers: new Set(), inflow: 0n,
          skip: e.is_mayhem_mode,
        });
      } else if (e.event === 'TradeEvent') {
        const c = this.curve(e.mint);
        c.vToken = LAMPORTS(e.virtual_token_reserves);
        c.vQuote = LAMPORTS(e.virtual_quote_reserves || e.virtual_sol_reserves);
        c.rQuote = LAMPORTS(e.real_quote_reserves);
        let t = this.tape.get(e.mint);
        if (t === undefined) {
          t = {
            createdSlot: e.slot, creator: e.creator, creatorBuy: 0n,
            creatorSold: false, buys: 0, buyers: new Set(), inflow: 0n, skip: false,
          };
          this.tape.set(e.mint, t);
          if (c.createdSlot === null) c.createdSlot = e.slot;
        }
        const amt = LAMPORTS(e.sol_amount);
        if (e.user === t.creator) {
          if (e.is_buy) t.creatorBuy += amt; else t.creatorSold = true;
        } else if (e.is_buy) {
          t.buys += 1;
          t.buyers.add(e.user);
          t.inflow += amt;
        } else {
          t.inflow -= amt;
        }
      } else {
        const c = this.curves.get(e.mint);
        if (c !== undefined) c.complete = true;
        this.tape.delete(e.mint);
        this.peakValue.delete(e.mint);
      }
    }
  }

  private freeCash(): bigint {
    let free = this.cash;
    for (const p of this.pending.values()) {
      free -= this.txFee;
      if (p.side === 'buy') free -= p.quote;
    }
    return free;
  }

  private committed(): number {
    const mints = new Set(this.positions.keys());
    for (const p of this.pending.values()) if (p.side === 'buy') mints.add(p.mint);
    return mints.size;
  }

  private id(): string {
    return `o${this.nextId++}`;
  }

  decide(batch: Batch): Order[] {
    this.fold(batch);
    const orders: Order[] = [];
    const slot = batch.slot;

    // --- exits first -------------------------------------------------------
    for (const [mint, pos] of this.positions) {
      if (orders.length >= this.maxOrdersPerBatch) break;
      if (pos.tokens <= 0n || pos.cost <= 0n) continue;
      const c = this.curves.get(mint);
      if (c === undefined || c.complete || c.vToken <= 0n) continue;
      const value = (pos.tokens * c.vQuote) / c.vToken;
      const t = this.tape.get(mint);
      const created = t !== undefined ? t.createdSlot : (c.createdSlot ?? slot);
      const age = slot - created;
      const peak = this.peakValue.get(mint) ?? 0n;
      if (value > peak) this.peakValue.set(mint, value);
      const peakNow = this.peakValue.get(mint) ?? 0n;
      let exit = false;
      if (t !== undefined && t.creatorSold) exit = true;
      if (value * 100n <= pos.cost * 80n) exit = true; // stop-loss -20% (revision 2: with a ~37% win rate the -30% stop let losers eat the winners; cut losers faster)
      if (peakNow * 100n >= pos.cost * 115n && value * 100n <= peakNow * 88n) exit = true; // trailing
      if (age > MAX_HOLD_SLOTS) exit = true;
      if (exit) {
        const cid = this.id();
        orders.push({ side: 'sell', client_id: cid, mint, token_amount: pos.tokens.toString(), max_slippage_bps: SLIPPAGE_BPS });
        this.pending.set(cid, { mint, side: 'sell', quote: 0n });
        this.peakValue.delete(mint);
      }
    }

    // --- entries -----------------------------------------------------------
    for (const [mint, t] of this.tape) {
      if (orders.length >= this.maxOrdersPerBatch) break;
      if (t.skip || this.bought.has(mint)) continue;
      if (this.positions.has(mint)) continue;
      if (this.committed() >= this.maxPositions) break;
      const age = slot - t.createdSlot;
      if (age < 0 || age > MAX_AGE_SLOTS) continue;
      if (t.buys < 6 || t.buyers.size < 5) continue;
      if (t.inflow < MIN_INFLOW) continue;
      if (t.creatorSold) continue;
      if (t.creatorBuy < CREATOR_BUY_MIN || t.creatorBuy > CREATOR_BUY_MAX) continue;
      const c = this.curves.get(mint);
      if (c === undefined || c.complete || c.vToken <= 0n) continue;
      const cap = (c.rQuote * this.maxOrderBps) / 10_000n;
      let stake = STAKE < cap ? STAKE : cap;
      if (stake < MIN_BUY) continue;
      if (this.freeCash() < stake + this.txFee) continue;
      const cid = this.id();
      orders.push({ side: 'buy', client_id: cid, mint, quote_lamports: stake.toString(), max_slippage_bps: SLIPPAGE_BPS });
      this.pending.set(cid, { mint, side: 'buy', quote: stake });
      this.bought.add(mint);
    }
    return orders;
  }
}

async function main(): Promise<void> {
  const bot = new Bot();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const msg = JSON.parse(trimmed) as Hello | Batch | { type: 'done' };
    if (msg.type === 'hello') {
      bot.onHello(msg as Hello);
    } else if (msg.type === 'batch') {
      const batch = msg as Batch;
      const orders = bot.decide(batch);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();
